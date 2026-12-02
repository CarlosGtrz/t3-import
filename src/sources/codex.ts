import { homedir } from "node:os";
import { extname, join, sep } from "node:path";
import { createReadStream, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import type {
  CanonicalActivity,
  CanonicalConversation,
  CanonicalMessage,
  CanonicalNotification,
  CanonicalNotificationEntry,
  CanonicalOrderedItem,
  CanonicalPlan,
  CanonicalThread,
  CanonicalTurn,
  CanonicalTurnStatus,
  CanonicalUsageSnapshot,
  DiscoveryOptions,
  SourceAdapter,
  SourceAttachment,
  SourceSummary,
} from "../core/types.js";
import { streamStableJsonl } from "../core/jsonl.js";
import {
  canonicalPath,
  deriveTitle,
  isObject,
  isoTimestamp,
  stringValue,
  truncate,
  type JsonObject,
} from "../core/util.js";
import { sourceError } from "../core/errors.js";
import { walkFiles } from "./files.js";
import { CodexAppServerSession, type CodexThreadMetadata } from "./codexAppServer.js";

const SYNTHETIC_PREFIXES = [
  "<recommended_plugins>",
  "<environment_context>",
  "<app-context>",
  "<permissions instructions>",
  "<codex_internal_context",
  "<external_goal_objective>",
  "<INSTRUCTIONS>",
  "<user_instructions>",
  "<turn_aborted>",
];

const MAX_COMPACT_SUMMARY_CHARS = 8_000;
const MAX_NOTIFICATION_DETAIL_CHARS = 16_000;

const LOCAL_IMAGE_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

interface PendingTurn {
  id: string;
  startedAt: string;
  completedAt?: string;
  status: CanonicalTurnStatus;
  terminalReason?: string;
  terminalError?: string;
  model?: string;
  usage?: CanonicalUsageSnapshot;
  notification?: CanonicalNotification;
  notificationText?: string;
  additionalNotifications: CanonicalNotificationEntry[];
  users: CanonicalMessage[];
  assistant: CanonicalMessage[];
  activities: CanonicalActivity[];
  plans: CanonicalPlan[];
  orderedItems: CanonicalOrderedItem[];
  toolCalls: Map<string, { name: string; input: unknown; timestamp: string; structuredCountAtStart: number }>;
  seenItemIds: Set<string>;
  structuredItemCount: number;
}

function codexRoot(): string {
  return process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
}

function capText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n\n... [truncated ${text.length - limit} chars]`;
}

function textParts(content: unknown, role: "user" | "assistant"): { text: string; attachments: SourceAttachment[] } {
  if (!Array.isArray(content)) return { text: "", attachments: [] };
  const text: string[] = [];
  const attachments: SourceAttachment[] = [];
  for (const [index, raw] of content.entries()) {
    if (!isObject(raw)) continue;
    const value = stringValue(raw.text) ?? stringValue(raw[role === "user" ? "input_text" : "output_text"]);
    if (value) text.push(value);
    if (role !== "user") continue;

    if (raw.type === "local_image" && typeof raw.path === "string" && raw.path.trim()) {
      const imgPath = raw.path.trim();
      const mimeType = LOCAL_IMAGE_MIMES[extname(imgPath).toLowerCase()] ?? "image/unknown";
      let sizeBytes = 0;
      try {
        sizeBytes = statSync(imgPath).size;
      } catch {
        continue;
      }
      attachments.push({
        sourceId: `local-image:${index}`,
        name: `image-${index + 1}`,
        mimeType,
        sizeBytes,
        path: imgPath,
      });
      continue;
    }

    const url = stringValue(raw.image_url) ?? stringValue(raw.url);
    if (!url) continue;
    if (url.startsWith("data:image/")) {
      const match = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/iu.exec(url);
      if (!match) continue;
      const data = Buffer.from(match[2]!, "base64");
      attachments.push({
        sourceId: `image:${index}`,
        name: `image-${index + 1}`,
        mimeType: match[1]!,
        sizeBytes: data.length,
        data,
      });
    } else {
      attachments.push({
        sourceId: `image:${index}`,
        name: `image-${index + 1}`,
        mimeType: "image/unknown",
        sizeBytes: 0,
        remoteUrl: url,
      });
    }
  }
  return { text: text.join("\n\n").trim(), attachments };
}

function newPending(id: string, timestamp: string, model?: string): PendingTurn {
  return {
    id,
    startedAt: timestamp,
    status: "inProgress",
    ...(model && model !== "default" ? { model } : {}),
    additionalNotifications: [],
    users: [],
    assistant: [],
    activities: [],
    plans: [],
    orderedItems: [],
    toolCalls: new Map(),
    seenItemIds: new Set(),
    structuredItemCount: 0,
  };
}

function errorMessage(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!isObject(value)) return undefined;
  return stringValue(value.message) ?? stringValue(value.error) ?? stringValue(value.type);
}

function statusAffectingCodexError(payload: JsonObject): boolean {
  const info = isObject(payload.codex_error_info) ? payload.codex_error_info : isObject(payload.error_info) ? payload.error_info : undefined;
  const kind = stringValue(info?.type) ?? stringValue(info?.kind) ?? stringValue(payload.error_type);
  return kind !== "thread_rollback_failed" && kind !== "active_turn_not_steerable";
}

function terminalActivity(turn: PendingTurn, sourceId: string, timestamp: string, status: "interrupted" | "failed", detail: string): void {
  turn.activities.push({
    sourceId,
    timestamp,
    tone: status === "failed" ? "error" : "info",
    kind: status === "failed" ? "turn.failed" : "turn.interrupted",
    summary: status === "failed" ? "Turn failed" : "Turn interrupted",
    payload: { status, detail },
  });
}

function contentString(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.flatMap((part) => {
      if (typeof part === "string") return [part];
      if (!isObject(part)) return [];
      return typeof part.text === "string" ? [part.text] : [];
    }).join("\n").trim();
  }
  return value === undefined ? "" : JSON.stringify(value);
}

function parseToolInput(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return value; }
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function codexUsageSnapshot(info: unknown, timestamp: string): CanonicalUsageSnapshot | undefined {
  if (!isObject(info) || !isObject(info.last_token_usage)) return undefined;
  const last = info.last_token_usage;
  const usedTokens = nonNegativeInt(last.total_tokens);
  if (!usedTokens || usedTokens <= 0) return undefined;
  const inputTokens = nonNegativeInt(last.input_tokens);
  const cachedInputTokens = nonNegativeInt(last.cached_input_tokens);
  const outputTokens = nonNegativeInt(last.output_tokens);
  const reasoningOutputTokens = nonNegativeInt(last.reasoning_output_tokens);
  const maxTokens = nonNegativeInt(info.model_context_window);
  return {
    usedTokens,
    ...(maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    updatedAt: timestamp,
  };
}

function codexUsageActivity(info: unknown, snapshot: CanonicalUsageSnapshot, sourceId: string): CanonicalActivity {
  const total = isObject(info) && isObject(info.total_token_usage) ? info.total_token_usage : undefined;
  const totalProcessedTokens = total ? nonNegativeInt(total.total_tokens) : undefined;
  return {
    sourceId,
    timestamp: snapshot.updatedAt,
    tone: "info",
    kind: "context-window.updated",
    summary: "Context window updated",
    payload: {
      usedTokens: snapshot.usedTokens,
      lastUsedTokens: snapshot.usedTokens,
      ...(totalProcessedTokens !== undefined && totalProcessedTokens > snapshot.usedTokens ? { totalProcessedTokens } : {}),
      ...(snapshot.maxTokens ? { maxTokens: snapshot.maxTokens } : {}),
      ...(snapshot.inputTokens !== undefined ? { inputTokens: snapshot.inputTokens, lastInputTokens: snapshot.inputTokens } : {}),
      ...(snapshot.cachedInputTokens !== undefined ? { cachedInputTokens: snapshot.cachedInputTokens, lastCachedInputTokens: snapshot.cachedInputTokens } : {}),
      ...(snapshot.outputTokens !== undefined ? { outputTokens: snapshot.outputTokens, lastOutputTokens: snapshot.outputTokens } : {}),
      ...(snapshot.reasoningOutputTokens !== undefined ? { reasoningOutputTokens: snapshot.reasoningOutputTokens, lastReasoningOutputTokens: snapshot.reasoningOutputTokens } : {}),
      compactsAutomatically: true,
    },
  };
}

function classifyTool(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes("mcp")) return "mcp_tool_call";
  if (lower.includes("web") || lower.includes("search")) return "web_search";
  if (lower.includes("image") || lower.includes("view")) return "image_view";
  if (lower.includes("patch") || lower.includes("edit") || lower.includes("write") || lower === "file_change") return "file_change";
  if (lower.includes("shell") || lower.includes("exec") || lower.includes("command")) return "command_execution";
  if (lower.includes("agent") || lower.includes("collab")) return "collab_agent_tool_call";
  return "dynamic_tool_call";
}

function toolActivity(
  sourceId: string,
  timestamp: string,
  name: string,
  input: unknown,
  output: unknown,
  explicitFailed?: boolean,
): CanonicalActivity {
  const itemType = classifyTool(name);
  const outputText = contentString(output);
  const failed = explicitFailed ?? (isObject(output) && (output.is_error === true || output.success === false));
  return {
    sourceId,
    timestamp,
    tone: failed ? "error" : "tool",
    kind: "tool.completed",
    summary: truncate(name || "Tool", 120),
    payload: {
      itemType,
      status: failed ? "failed" : "completed",
      title: name || "Tool",
      ...(outputText ? { detail: truncate(outputText) } : {}),
      ...(itemType === "collab_agent_tool_call" ? { agentId: sourceId } : {}),
      data: { toolCallId: sourceId, item: { name, input, output } },
    },
  };
}

function reasoningText(payload: JsonObject): string {
  const direct = stringValue(payload.text) ?? stringValue(payload.message) ?? stringValue(payload.reasoning);
  if (direct) return direct;
  const summaryText = payload.summary_text;
  if (Array.isArray(summaryText)) {
    const joined = summaryText.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim())).join("\n\n").trim();
    if (joined) return joined;
  }
  const summary = payload.summary;
  if (Array.isArray(summary)) {
    return summary.flatMap((entry) => isObject(entry) && typeof entry.text === "string" ? [entry.text] : []).join("\n").trim();
  }
  return "";
}

function extractCommandDisplay(item: JsonObject): string {
  if (Array.isArray(item.parsed_cmd)) {
    const firstParsed = item.parsed_cmd.find((entry) => isObject(entry) && typeof entry.cmd === "string" && entry.cmd.trim());
    if (isObject(firstParsed) && typeof firstParsed.cmd === "string") return firstParsed.cmd.trim();
  }
  if (typeof item.command === "string" && item.command.trim()) return item.command.trim();
  if (Array.isArray(item.command)) {
    const parts = item.command.filter((part): part is string => typeof part === "string");
    // Unwrap common shell wrappers like ["pwsh.exe", "-Command", "..."] or ["bash", "-lc", "..."]
    if (parts.length >= 3 && (parts[1] === "-Command" || parts[1] === "-lc" || parts[1] === "-c")) {
      return parts.slice(2).join(" ").trim();
    }
    if (parts.length > 0) return parts.join(" ").trim();
  }
  return "command";
}

function extractMcpOutput(result: unknown): unknown {
  if (isObject(result) && Array.isArray(result.content)) {
    const texts = result.content.flatMap((entry) => isObject(entry) && typeof entry.text === "string" ? [entry.text] : []);
    if (texts.length > 0) return texts.join("\n");
  }
  return result;
}

function cleanCompactionSummary(raw: string): string {
  const trimmed = raw.trim();
  const marker = "Here is the summary";
  const idx = trimmed.indexOf(marker);
  const body = idx >= 0 && idx < 400 ? trimmed.slice(idx) : trimmed;
  return capText(body, MAX_COMPACT_SUMMARY_CHARS);
}

function normalizeCodexPlanSteps(rawPlan: unknown, idPrefix: string): Array<{ id: string; text: string; status: "pending" | "running" | "completed" }> {
  if (!Array.isArray(rawPlan)) return [];
  return rawPlan.flatMap((entry, index) => {
    if (!isObject(entry)) return [];
    const text = stringValue(entry.step) ?? stringValue(entry.content) ?? stringValue(entry.text);
    if (!text) return [];
    const rawStatus = stringValue(entry.status);
    const status: "pending" | "running" | "completed" =
      rawStatus === "completed" ? "completed"
      : rawStatus === "in_progress" || rawStatus === "inProgress" || rawStatus === "running" ? "running"
      : "pending";
    return [{ id: `${idPrefix}:step:${index}`, text, status }];
  });
}

function shouldSkipNoisyRolloutLine(line: string): boolean {
  const head = line.slice(0, 120);
  return head.includes('"type":"token_usage_record"')
    || head.includes('"type":"world_state"')
    || head.includes('"type":"inter_agent_communication_metadata"');
}

function isTurnTriggerable(turn: PendingTurn): boolean {
  return turn.users.length > 0
    || Boolean(turn.notification)
    || turn.assistant.length > 0
    || turn.orderedItems.length > 0;
}

async function parseStream(
  filePath: string,
  fallbackTime: string,
  includeIncomplete: boolean,
  appThread?: Record<string, unknown> | null,
): Promise<{ thread: CanonicalThread; fingerprint: string }> {
  let sessionId: string | undefined;
  let workspace: string | undefined;
  let startedAt = fallbackTime;
  let model = "default";
  let effort: string | undefined;
  let gitBranch: string | undefined;
  let active: PendingTurn | undefined;
  const turns: PendingTurn[] = [];
  let recordIndex = 0;
  let lastUsageSignature: string | undefined;
  let pendingCompaction: Extract<CanonicalOrderedItem, { kind: "compaction" }> | undefined;

  const reset = () => {
    sessionId = undefined;
    workspace = undefined;
    startedAt = fallbackTime;
    model = "default";
    effort = undefined;
    gitBranch = undefined;
    active = undefined;
    turns.length = 0;
    recordIndex = 0;
    lastUsageSignature = undefined;
    pendingCompaction = undefined;
  };

  const ensureTurn = (timestamp: string, id?: string): PendingTurn => {
    if (!active) active = newPending(id ?? `turn-${recordIndex}`, timestamp, model);
    return active;
  };
  const findTurn = (id: string | undefined): PendingTurn | undefined => {
    if (!id || active?.id === id) return active;
    return turns.findLast((turn) => turn.id === id);
  };
  const settleActive = (turn: PendingTurn): void => {
    if (turn === active) {
      turns.push(turn);
      active = undefined;
    }
  };

  const handleCompletedItem = (turn: PendingTurn, item: JsonObject, timestamp: string): void => {
    const itemType = stringValue(item.type);
    const id = stringValue(item.id) ?? `item:${recordIndex}`;
    if (!itemType) return;

    if (itemType === "CommandExecution") {
      turn.structuredItemCount += 1;
      const command = extractCommandDisplay(item);
      const output = typeof item.aggregated_output === "string" ? item.aggregated_output : contentString(item.output);
      const exitCode = typeof item.exit_code === "number" && Number.isInteger(item.exit_code) ? item.exit_code : undefined;
      const failed = item.status === "failed" || (exitCode !== undefined && exitCode !== 0);
      turn.activities.push(toolActivity(id, timestamp, "exec_command", { command }, output, failed));
      turn.orderedItems.push({
        kind: "tool_call",
        sourceId: id,
        startedAt: timestamp,
        completedAt: timestamp,
        toolName: "exec_command",
        input: { command },
        ...(output ? { output } : {}),
        ...(exitCode !== undefined ? { toolUseResult: { exitCode } } : {}),
        failed,
      });
      return;
    }

    if (itemType === "FileChange") {
      turn.structuredItemCount += 1;
      const failed = item.status === "failed";
      const changes = isObject(item.changes) ? item.changes : undefined;
      const entries = changes ? Object.entries(changes) : [];
      if (entries.length > 0) {
        entries.forEach(([filePath, rawChange], index) => {
          const change = isObject(rawChange) ? rawChange : {};
          const sourceId = entries.length === 1 ? id : `${id}:${index}`;
          const output = stringValue(item.stdout) ?? stringValue(item.stderr) ?? "";
          turn.activities.push(toolActivity(sourceId, timestamp, "file_change", { file_path: filePath }, output, failed));
          turn.orderedItems.push({
            kind: "tool_call",
            sourceId,
            startedAt: timestamp,
            completedAt: timestamp,
            toolName: "file_change",
            input: { file_path: filePath },
            ...(output ? { output } : {}),
            toolUseResult: { filePath, ...change },
            failed,
          });
        });
      } else {
        const output = stringValue(item.stdout) ?? stringValue(item.stderr) ?? "";
        turn.activities.push(toolActivity(id, timestamp, "file_change", {}, output, failed));
        turn.orderedItems.push({
          kind: "tool_call",
          sourceId: id,
          startedAt: timestamp,
          completedAt: timestamp,
          toolName: "file_change",
          input: {},
          ...(output ? { output } : {}),
          failed,
        });
      }
      return;
    }

    if (itemType === "ImageView") {
      turn.structuredItemCount += 1;
      const imagePath = stringValue(item.path);
      if (imagePath) {
        turn.activities.push(toolActivity(id, timestamp, "view_image", { path: imagePath }, undefined, false));
        turn.orderedItems.push({
          kind: "tool_call",
          sourceId: id,
          startedAt: timestamp,
          completedAt: timestamp,
          toolName: "view_image",
          input: { path: imagePath },
          failed: false,
        });
      }
      return;
    }

    if (itemType === "McpToolCall") {
      turn.structuredItemCount += 1;
      const server = stringValue(item.server) ?? "mcp";
      const tool = stringValue(item.tool) ?? "tool";
      const toolName = `mcp:${server}.${tool}`;
      const input = parseToolInput(item.arguments ?? item.input ?? {});
      const output = extractMcpOutput(item.result ?? item.output);
      const failed = item.status === "failed" || Boolean(item.error);
      turn.activities.push(toolActivity(id, timestamp, toolName, input, output, failed));
      turn.orderedItems.push({
        kind: "tool_call",
        sourceId: id,
        startedAt: timestamp,
        completedAt: timestamp,
        toolName,
        input: input ?? {},
        ...(output !== undefined ? { output } : {}),
        failed,
      });
      return;
    }

    if (itemType === "WebSearch") {
      turn.structuredItemCount += 1;
      const query = stringValue(item.query);
      const input = query ? { query } : (isObject(item.input) ? item.input : {});
      const output = item.results ?? item.output;
      turn.activities.push(toolActivity(id, timestamp, "web_search", input, output, false));
      turn.orderedItems.push({
        kind: "tool_call",
        sourceId: id,
        startedAt: timestamp,
        completedAt: timestamp,
        toolName: "web_search",
        input,
        ...(output !== undefined ? { output } : {}),
        ...(isObject(item) ? { toolUseResult: item } : {}),
        failed: false,
      });
      return;
    }

    if (itemType === "Reasoning") {
      if (turn.seenItemIds.has(id)) return;
      const detail = reasoningText(item);
      if (detail) {
        turn.seenItemIds.add(id);
        turn.activities.push({ sourceId: id, timestamp, tone: "info", kind: "reasoning.summary", summary: "Reasoning", payload: { detail } });
        turn.orderedItems.push({ kind: "reasoning", sourceId: id, timestamp, text: detail });
      }
      return;
    }

    if (itemType === "AgentMessage") {
      if (turn.seenItemIds.has(id)) return;
      const text = Array.isArray(item.content)
        ? item.content.flatMap((entry) => isObject(entry) && typeof entry.text === "string" ? [entry.text] : []).join("\n\n").trim()
        : (stringValue(item.text) ?? "");
      if (text) {
        turn.seenItemIds.add(id);
        turn.assistant.push({ sourceId: id, role: "assistant", text, timestamp, attachments: [] });
        turn.orderedItems.push({ kind: "assistant_message", sourceId: id, timestamp, text });
      }
      return;
    }

    if (itemType === "ContextCompaction") {
      if (turn.seenItemIds.has(id)) return;
      turn.seenItemIds.add(id);
      turn.activities.push({ sourceId: id, timestamp, tone: "info", kind: "context-compaction", summary: "Context compacted", payload: { state: "compacted" } });
      const compactionItem: Extract<CanonicalOrderedItem, { kind: "compaction" }> = {
        kind: "compaction",
        sourceId: id,
        timestamp,
      };
      turn.orderedItems.push(compactionItem);
      pendingCompaction = compactionItem;
    }
  };

  const streamResult = await streamStableJsonl(
    filePath,
    (line) => {
      recordIndex += 1;
      if (shouldSkipNoisyRolloutLine(line)) return;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch (error) {
        throw new Error(`Invalid JSONL in ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!isObject(raw) || !isObject(raw.payload)) return;
      const payload = raw.payload;
      const timestamp = isoTimestamp(raw.timestamp, fallbackTime);
      const type = stringValue(raw.type);

      if (type === "session_meta") {
        sessionId = stringValue(payload.id) ?? stringValue(payload.session_id) ?? sessionId;
        workspace = stringValue(payload.cwd) ?? workspace;
        startedAt = isoTimestamp(payload.timestamp, timestamp);
        const gitObj = isObject(payload.git) ? payload.git : undefined;
        gitBranch = stringValue(payload.git_branch) ?? stringValue(payload.gitBranch) ?? (gitObj ? stringValue(gitObj.branch) : undefined) ?? gitBranch;
        return;
      }

      if (type === "turn_context") {
        const collabSettings = isObject(payload.collaboration_mode) && isObject(payload.collaboration_mode.settings)
          ? payload.collaboration_mode.settings
          : undefined;
        const turnModel = stringValue(payload.model) ?? (collabSettings ? stringValue(collabSettings.model) : undefined);
        const turnEffort = stringValue(payload.effort) ?? (collabSettings ? stringValue(collabSettings.reasoning_effort) : undefined);
        if (turnModel) {
          model = turnModel;
          if (active) active.model = turnModel;
        }
        effort = turnEffort ?? effort;
        workspace = stringValue(payload.cwd) ?? workspace;
        return;
      }

      if (type === "compacted") {
        const rawMsg = stringValue(payload.message);
        const summary = rawMsg ? cleanCompactionSummary(rawMsg) : undefined;
        if (pendingCompaction) {
          if (summary) pendingCompaction.summary = summary;
          pendingCompaction = undefined;
        } else if (active) {
          active.activities.push({ sourceId: `compacted:${recordIndex}`, timestamp, tone: "info", kind: "context-compaction", summary: "Context compacted", payload: { state: "compacted" } });
          active.orderedItems.push({
            kind: "compaction",
            sourceId: `compacted:${recordIndex}`,
            timestamp,
            ...(summary ? { summary } : {}),
          });
        }
        return;
      }

      if (type === "event_msg") {
        const eventType = stringValue(payload.type) ?? "";
        const turnId = stringValue(payload.turn_id);
        if (eventType === "task_started") {
          if (active && isTurnTriggerable(active)) turns.push(active);
          active = newPending(turnId ?? `turn-${recordIndex}`, isoTimestamp(payload.started_at, timestamp), model);
        } else if (eventType === "task_complete") {
          const turn = findTurn(turnId);
          if (turn) {
            const embeddedError = errorMessage(payload.error);
            if (embeddedError) {
              turn.status = "failed";
              turn.terminalError = embeddedError;
              terminalActivity(turn, `task-complete-error:${recordIndex}`, timestamp, "failed", embeddedError);
              turn.orderedItems.push({
                kind: "error",
                sourceId: `task-complete-error:${recordIndex}`,
                timestamp,
                message: embeddedError,
                errorClass: "provider_error",
                status: "failed",
              });
            } else if (turn.status === "inProgress" || turn.status === "completed") {
              turn.status = "completed";
            }
            turn.completedAt = timestamp;
            settleActive(turn);
          }
        } else if (eventType === "turn_aborted") {
          const turn = findTurn(turnId);
          if (turn) {
            const reason = stringValue(payload.reason) ?? "interrupted";
            turn.status = "interrupted";
            turn.terminalReason = reason;
            turn.completedAt = timestamp;
            terminalActivity(turn, `turn-aborted:${recordIndex}`, timestamp, "interrupted", reason);
            settleActive(turn);
          }
        } else if (eventType === "error") {
          const turn = findTurn(turnId);
          if (turn) {
            const detail = errorMessage(payload) ?? "Codex reported an error";
            const affectsStatus = statusAffectingCodexError(payload);
            turn.activities.push({ sourceId: `error:${recordIndex}`, timestamp, tone: "error", kind: "provider.error", summary: "Provider error", payload: { detail, historical: true } });
            turn.orderedItems.push({
              kind: "error",
              sourceId: `error:${recordIndex}`,
              timestamp,
              message: detail,
              errorClass: "provider_error",
              status: affectsStatus ? "failed" : "completed",
            });
            if (affectsStatus) {
              turn.status = "failed";
              turn.terminalError = detail;
              turn.completedAt = timestamp;
            }
          }
        } else if (eventType === "item_completed" && isObject(payload.item)) {
          const turn = findTurn(turnId) ?? ensureTurn(timestamp, turnId);
          handleCompletedItem(turn, payload.item, timestamp);
        } else if (eventType === "agent_reasoning" && active) {
          const detail = reasoningText(payload);
          if (detail) {
            const id = `event:${recordIndex}`;
            active.activities.push({ sourceId: id, timestamp, tone: "info", kind: "reasoning.summary", summary: "Reasoning", payload: { detail } });
            active.orderedItems.push({ kind: "reasoning", sourceId: id, timestamp, text: detail });
          }
        } else if ((eventType === "context_compacted" || eventType === "context_compaction") && active) {
          const id = `event:${recordIndex}`;
          active.activities.push({ sourceId: id, timestamp, tone: "info", kind: "context-compaction", summary: "Context compacted", payload: { state: "compacted" } });
          const compactionItem: Extract<CanonicalOrderedItem, { kind: "compaction" }> = {
            kind: "compaction",
            sourceId: id,
            timestamp,
          };
          active.orderedItems.push(compactionItem);
          pendingCompaction = compactionItem;
        } else if (eventType === "token_count" && active && isObject(payload.info) && isObject(payload.info.last_token_usage)) {
          const signature = JSON.stringify(payload.info.last_token_usage);
          if (signature !== lastUsageSignature) {
            lastUsageSignature = signature;
            const snapshot = codexUsageSnapshot(payload.info, timestamp);
            if (snapshot) {
              active.usage = snapshot;
              active.activities.push(codexUsageActivity(payload.info, snapshot, `usage:${recordIndex}`));
            }
          }
        } else if ((eventType.endsWith("_end") || eventType.endsWith("_completed")) && active && !["agent_message", "item_completed"].includes(eventType)) {
          const itemType = eventType.includes("patch") ? "file_change" : eventType.includes("web_search") ? "web_search" : eventType.includes("mcp") ? "mcp_tool_call" : undefined;
          if (itemType) {
            const id = `event:${recordIndex}`;
            const failed = payload.success === false;
            active.activities.push({
              sourceId: id,
              timestamp,
              tone: failed ? "error" : "tool",
              kind: "tool.completed",
              summary: truncate(eventType.replaceAll("_", " "), 120),
              payload: { itemType, status: failed ? "failed" : "completed", data: { item: payload } },
            });
            active.orderedItems.push({
              kind: "tool_call",
              sourceId: id,
              startedAt: timestamp,
              completedAt: timestamp,
              toolName: itemType,
              input: payload,
              toolUseResult: payload,
              failed,
            });
          }
        }
        return;
      }

      if (type !== "response_item") return;
      const itemType = stringValue(payload.type) ?? "";

      if (itemType === "agent_message") {
        const turn = ensureTurn(timestamp, stringValue(payload.turn_id));
        const author = stringValue(payload.author) ?? "subagent";
        const body = Array.isArray(payload.content)
          ? payload.content.flatMap((entry) => isObject(entry) && entry.type === "input_text" && typeof entry.text === "string" ? [entry.text] : []).join("\n\n").trim()
          : "";
        const summary = `Agent message from ${author}`;
        const detail = body ? capText(body, MAX_NOTIFICATION_DETAIL_CHARS) : undefined;
        const notif: CanonicalNotification = {
          source: { kind: "subagent" },
          outcome: "updated",
          summary,
          ...(detail ? { detail } : {}),
        };
        if (turn.users.length === 0 && !turn.notification) {
          turn.notification = notif;
          turn.notificationText = body || summary;
        } else {
          turn.additionalNotifications.push({
            sourceId: stringValue(payload.id) ?? `agent-msg:${recordIndex}`,
            timestamp,
            text: body || summary,
            notification: notif,
          });
        }
        return;
      }

      if (itemType === "message") {
        const role = payload.role;
        if (role !== "user" && role !== "assistant") return;
        const parsed = textParts(payload.content, role);
        if (!parsed.text && parsed.attachments.length === 0) return;
        if (role === "user" && SYNTHETIC_PREFIXES.some((prefix) => parsed.text.startsWith(prefix))) return;
        const turn = ensureTurn(timestamp, stringValue(payload.turn_id));
        const msgId = stringValue(payload.id) ?? `message:${recordIndex}`;

        if (role === "user" && parsed.text.startsWith("<subagent_notification>") && parsed.attachments.length === 0) {
          const notif: CanonicalNotification = {
            source: { kind: "subagent" },
            outcome: "updated",
            summary: "Subagent notification",
            detail: capText(parsed.text, MAX_NOTIFICATION_DETAIL_CHARS),
          };
          if (turn.users.length === 0 && !turn.notification) {
            turn.notification = notif;
            turn.notificationText = parsed.text;
          } else {
            turn.additionalNotifications.push({ sourceId: msgId, timestamp, text: parsed.text, notification: notif });
          }
          return;
        }

        const message: CanonicalMessage = {
          sourceId: msgId,
          role,
          text: parsed.text || "[Image attachment]",
          timestamp,
          attachments: parsed.attachments.map((attachment) => ({ ...attachment, sourceId: `${recordIndex}:${attachment.sourceId}` })),
        };
        if (role === "user") {
          turn.users.push(message);
        } else {
          if (turn.seenItemIds.has(msgId)) return;
          turn.seenItemIds.add(msgId);
          turn.assistant.push(message);
          turn.orderedItems.push({ kind: "assistant_message", sourceId: msgId, timestamp, text: message.text });
        }
      } else if (itemType === "reasoning" && active) {
        const id = stringValue(payload.id) ?? `reasoning:${recordIndex}`;
        if (active.seenItemIds.has(id)) return;
        const detail = reasoningText(payload);
        if (detail) {
          active.seenItemIds.add(id);
          active.activities.push({ sourceId: id, timestamp, tone: "info", kind: "reasoning.summary", summary: "Reasoning", payload: { detail } });
          active.orderedItems.push({ kind: "reasoning", sourceId: id, timestamp, text: detail });
        }
      } else if (["custom_tool_call", "function_call", "local_shell_call"].includes(itemType)) {
        const turn = ensureTurn(timestamp);
        const callId = stringValue(payload.call_id) ?? stringValue(payload.id) ?? `call:${recordIndex}`;
        const name = stringValue(payload.name) ?? (itemType === "local_shell_call" ? "Command" : "Tool");
        const input = parseToolInput(payload.input ?? payload.arguments ?? payload.command);
        turn.toolCalls.set(callId, { name, input, timestamp, structuredCountAtStart: turn.structuredItemCount });
        if (classifyTool(name) === "collab_agent_tool_call" && name.toLowerCase().includes("spawn")) {
          const record = isObject(input) ? input : {};
          const title = stringValue(record.task_name) ?? stringValue(record.message) ?? stringValue(record.prompt) ?? "Subagent task";
          turn.activities.push({ sourceId: `${callId}:task-started`, timestamp, tone: "info", kind: "task.started", summary: "Task started", payload: { taskId: callId, title: truncate(title, 120), detail: truncate(title), role: stringValue(record.role) ?? "agent", agentKind: "agent", toolUseId: callId } });
        }
        if (name === "update_plan" && isObject(input) && Array.isArray(input.plan)) {
          const explanation = typeof input.explanation === "string" ? input.explanation : undefined;
          turn.activities.push({ sourceId: `plan-update:${callId}`, timestamp, tone: "info", kind: "turn.plan.updated", summary: "Plan updated", payload: { plan: input.plan, ...(explanation ? { explanation } : {}) } });
          const steps = normalizeCodexPlanSteps(input.plan, `plan-update:${callId}`);
          if (steps.length > 0) {
            turn.orderedItems.push({
              kind: "todo_list",
              sourceId: `plan-update:${callId}`,
              timestamp,
              ...(explanation ? { explanation } : {}),
              steps,
            });
          }
        }
      } else if (["custom_tool_call_output", "function_call_output", "local_shell_call_output"].includes(itemType)) {
        const turn = ensureTurn(timestamp);
        const callId = stringValue(payload.call_id) ?? stringValue(payload.id) ?? `call:${recordIndex}`;
        const call = turn.toolCalls.get(callId) ?? { name: "Tool", input: undefined, timestamp, structuredCountAtStart: turn.structuredItemCount };
        const rawOutput = payload.output ?? payload.content ?? payload;
        const failed = isObject(rawOutput) && (rawOutput.is_error === true || rawOutput.success === false);
        turn.activities.push(toolActivity(callId, timestamp, call.name, call.input, rawOutput, failed));

        const lowerName = call.name.toLowerCase();
        // Skip duplicating raw JS `exec` wrapper when Codex already emitted native
        // structured item_completed events (CommandExecution/FileChange/ImageView/McpToolCall)
        // inside it, and skip polling wait/sleep or already-rendered async user messages.
        const coveredByStructured = lowerName === "exec" && turn.structuredItemCount > call.structuredCountAtStart && !failed;
        const isPollingNoise = lowerName === "sleep" || (lowerName === "wait" && isObject(call.input) && "cell_id" in call.input);
        const isAlreadyRenderedAsyncMsg = lowerName === "send_message_to_user_async" && turn.seenItemIds.has(callId);
        if (!coveredByStructured && !isPollingNoise && !isAlreadyRenderedAsyncMsg) {
          turn.orderedItems.push({
            kind: "tool_call",
            sourceId: callId,
            startedAt: call.timestamp,
            completedAt: timestamp,
            toolName: call.name,
            input: call.input ?? {},
            ...(rawOutput !== undefined ? { output: rawOutput } : {}),
            failed,
          });
        }

        if (classifyTool(call.name) === "collab_agent_tool_call" && call.name.toLowerCase().includes("spawn")) {
          turn.activities.push({ sourceId: `${callId}:task-finished`, timestamp, tone: failed ? "error" : "info", kind: "task.updated", summary: failed ? "Task failed" : "Task completed", payload: { taskId: callId, status: failed ? "failed" : "completed", agentKind: "agent", toolUseId: callId } });
        }
      }
    },
    reset,
    true,
  );

  if (active && isTurnTriggerable(active)) turns.push(active);
  if (!sessionId) throw sourceError(`Codex rollout has no session id: ${filePath}`);
  workspace = workspace ?? (appThread ? stringValue(appThread.cwd) : undefined);
  if (!workspace) throw sourceError(`Codex rollout has no workspace: ${filePath}`);

  if (appThread && Array.isArray(appThread.turns)) {
    for (const rawTurn of appThread.turns) {
      if (!isObject(rawTurn)) continue;
      const id = stringValue(rawTurn.id);
      const turn = id ? turns.find((candidate) => candidate.id === id) : undefined;
      if (!turn) continue;
      const status = stringValue(rawTurn.status);
      if (["completed", "interrupted", "failed", "inProgress"].includes(status ?? "")) turn.status = status as CanonicalTurnStatus;
      const appError = errorMessage(rawTurn.error);
      if (appError) turn.terminalError = appError;
      const reason = stringValue(rawTurn.reason) ?? stringValue(rawTurn.abortReason);
      if (reason) turn.terminalReason = reason;
      if (turn.status !== "inProgress" && !turn.completedAt) turn.completedAt = isoTimestamp(rawTurn.completedAt, fallbackTime);
    }
  }

  const triggerableTurns = turns.filter(isTurnTriggerable);
  if (triggerableTurns.length === 0) throw sourceError(`No importable Codex turns in ${filePath}`);
  const ignoredInProgressTurns = triggerableTurns.filter((turn) => turn.status === "inProgress").length;

  const canonicalTurns: CanonicalTurn[] = triggerableTurns.flatMap<CanonicalTurn>((turn) => {
    if (turn.status === "inProgress" && !includeIncomplete) return [];
    if (turn.users.length > 0) {
      const [first, ...rest] = turn.users;
      const user: CanonicalMessage = {
        ...first!,
        text: [first!.text, ...rest.map((entry) => entry.text)].filter(Boolean).join("\n\n"),
        attachments: turn.users.flatMap((entry) => entry.attachments),
      };
      return [{
        id: turn.id,
        startedAt: turn.startedAt,
        ...(turn.completedAt ? { completedAt: turn.completedAt } : {}),
        status: turn.status,
        ...(turn.terminalReason ? { terminalReason: turn.terminalReason } : {}),
        ...(turn.terminalError ? { terminalError: turn.terminalError } : {}),
        triggerKind: "user",
        ...(turn.additionalNotifications.length > 0 ? { additionalNotifications: turn.additionalNotifications } : {}),
        ...(turn.model ? { model: turn.model } : {}),
        ...(turn.usage ? { usage: turn.usage } : {}),
        user,
        assistant: turn.assistant,
        activities: turn.activities,
        plans: turn.plans,
        orderedItems: turn.orderedItems,
      }];
    }

    const notification: CanonicalNotification = turn.notification ?? {
      source: { kind: "system" },
      outcome: "updated",
      summary: "Autonomous Codex turn",
    };
    const text = turn.notificationText || notification.summary;
    const user: CanonicalMessage = {
      sourceId: turn.id,
      role: "user",
      text,
      timestamp: turn.startedAt,
      attachments: [],
    };
    return [{
      id: turn.id,
      startedAt: turn.startedAt,
      ...(turn.completedAt ? { completedAt: turn.completedAt } : {}),
      status: turn.status,
      ...(turn.terminalReason ? { terminalReason: turn.terminalReason } : {}),
      ...(turn.terminalError ? { terminalError: turn.terminalError } : {}),
      triggerKind: "notification",
      notification,
      ...(turn.additionalNotifications.length > 0 ? { additionalNotifications: turn.additionalNotifications } : {}),
      ...(turn.model ? { model: turn.model } : {}),
      ...(turn.usage ? { usage: turn.usage } : {}),
      user,
      assistant: turn.assistant,
      activities: turn.activities,
      plans: turn.plans,
      orderedItems: turn.orderedItems,
    }];
  });

  const firstHumanCanonical = canonicalTurns.find((turn) => turn.triggerKind !== "notification");
  const firstHumanPending = triggerableTurns.find((turn) => turn.users.length > 0);
  const lastCanonical = canonicalTurns.at(-1);
  const lastPending = triggerableTurns.at(-1)!;
  const firstUserText = firstHumanCanonical?.user.text
    ?? firstHumanPending?.users[0]?.text
    ?? canonicalTurns[0]?.user.text
    ?? "Codex conversation";
  const lastUpdatedAt = lastCanonical
    ? lastCanonical.completedAt ?? lastCanonical.assistant.at(-1)?.timestamp ?? lastCanonical.user.timestamp
    : lastPending.completedAt ?? lastPending.assistant.at(-1)?.timestamp ?? lastPending.users.at(-1)?.timestamp ?? lastPending.startedAt;
  const name = appThread && stringValue(appThread.name);
  const preview = appThread && stringValue(appThread.preview);

  return {
    fingerprint: streamResult.fingerprint,
    thread: {
      source: "codex",
      sourceSessionId: sessionId,
      sourceKey: `codex:${sessionId}`,
      currentBranch: true,
      title: name ?? (preview ? deriveTitle(preview) : deriveTitle(firstUserText)),
      workspace,
      ...(gitBranch ? { gitBranch } : {}),
      model: appThread && stringValue(appThread.model) || model,
      ...(effort ? { effort } : {}),
      createdAt: startedAt,
      updatedAt: lastUpdatedAt,
      turns: canonicalTurns,
      ignoredInProgressTurns,
      resumeCursor: { threadId: sessionId },
      warnings: [],
    },
  };
}

interface RolloutHeader {
  id: string;
  workspace: string;
  createdAt: string;
  child: boolean;
}

async function readRolloutHeader(path: string, fallbackTime: string): Promise<RolloutHeader | undefined> {
  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    let inspected = 0;
    for await (const line of lines) {
      if (!line.trim()) continue;
      inspected += 1;
      try {
        const row = JSON.parse(line) as unknown;
        if (isObject(row) && row.type === "session_meta" && isObject(row.payload)) {
          const id = stringValue(row.payload.id) ?? stringValue(row.payload.session_id);
          const workspace = stringValue(row.payload.cwd);
          if (id && workspace) {
            const threadSource = stringValue(row.payload.thread_source);
            const hasParent = Boolean(stringValue(row.payload.parent_thread_id));
            const subagentSource = isObject(row.payload.source) && "subagent" in row.payload.source;
            return {
              id,
              workspace,
              createdAt: isoTimestamp(row.payload.timestamp, isoTimestamp(row.timestamp, fallbackTime)),
              child: Boolean((threadSource && threadSource !== "user") || hasParent || subagentSource),
            };
          }
        }
      } catch { /* selected loads report malformed JSONL precisely */ }
      if (inspected >= 32) return undefined;
    }
    return undefined;
  } finally {
    lines.close();
    stream.destroy();
  }
}

function appTimestamp(value: number | undefined, fallback: string): string {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return new Date(value < 1_000_000_000_000 ? value * 1_000 : value).toISOString();
}

async function fastSummaries(options: DiscoveryOptions): Promise<SourceSummary[]> {
  const indexedTitles = new Map<string, string>();
  const indexedUpdates = new Map<string, string>();
  try {
    await streamStableJsonl(
      join(codexRoot(), "session_index.jsonl"),
      (line) => {
        try {
          const row = JSON.parse(line) as unknown;
          if (!isObject(row)) return;
          const id = stringValue(row.id);
          const title = stringValue(row.thread_name);
          if (id && title) indexedTitles.set(id, title);
          if (id && row.updated_at !== undefined) indexedUpdates.set(id, isoTimestamp(row.updated_at, new Date(0).toISOString()));
        } catch { /* ignore malformed index line */ }
      },
      () => {
        indexedTitles.clear();
        indexedUpdates.clear();
      },
      false,
    );
  } catch {
    // Older Codex installations may not have a session index.
  }
  const files = await walkFiles(join(codexRoot(), "sessions"), ".jsonl");
  const values = await Promise.all(files.map(async (path): Promise<SourceSummary | undefined> => {
    try {
      const fileStat = await stat(path);
      const fallback = fileStat.mtime.toISOString();
      const header = await readRolloutHeader(path, fallback);
      if (!header || header.child) return undefined;
      if (options.workspace && canonicalPath(header.workspace) !== canonicalPath(options.workspace)) return undefined;
      const updatedAt = indexedUpdates.get(header.id) ?? fallback;
      if (options.since && new Date(updatedAt) < options.since) return undefined;
      return {
        source: "codex",
        id: header.id,
        title: indexedTitles.get(header.id) ?? `Codex conversation ${header.id.slice(0, 8)}`,
        workspace: header.workspace,
        path,
        createdAt: header.createdAt,
        updatedAt,
        status: "complete",
        branches: 1,
      };
    } catch {
      return undefined;
    }
  }));
  return values.filter((value): value is SourceSummary => Boolean(value));
}

export class CodexSource implements SourceAdapter {
  readonly name = "codex" as const;
  private appMetadata = new Map<string, CodexThreadMetadata>();
  private appSession: Promise<CodexAppServerSession> | undefined;
  private metadataWarmup: Promise<void> | undefined;

  private async session(): Promise<CodexAppServerSession> {
    const pending = this.appSession ??= CodexAppServerSession.connect();
    try { return await pending; }
    catch (error) { if (this.appSession === pending) this.appSession = undefined; throw error; }
  }

  async dispose(): Promise<void> {
    const pending = this.appSession;
    this.appSession = undefined;
    if (pending) {
      try { await (await pending).close(); } catch { /* unavailable app-server */ }
    }
    await this.metadataWarmup?.catch(() => {});
    this.metadataWarmup = undefined;
  }

  async discover(options: DiscoveryOptions): Promise<SourceSummary[]> {
    const summaries = await fastSummaries(options);
    this.metadataWarmup ??= this.session()
      .then((session) => session.list(options.workspace))
      .then((app) => { this.appMetadata = new Map(app.map((entry) => [entry.id, entry])); })
      .catch(() => { this.appMetadata.clear(); })
      .finally(() => { this.metadataWarmup = undefined; });
    for (const summary of summaries) {
      const metadata = this.appMetadata.get(summary.id);
      if (metadata?.name) summary.title = metadata.name;
      else if (metadata?.preview) summary.title = deriveTitle(metadata.preview);
      if (metadata?.parentThreadId) summary.parentId = metadata.parentThreadId;
      if (metadata?.updatedAt !== undefined) summary.updatedAt = appTimestamp(metadata.updatedAt, summary.updatedAt);
    }
    return summaries
      .filter((summary) => !summary.parentId)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async load(summary: SourceSummary, options: DiscoveryOptions): Promise<CanonicalConversation> {
    try {
      const fileStat = await stat(summary.path);
      let appThread: Record<string, unknown> | null = this.appMetadata.get(summary.id)?.raw ?? null;
      try { appThread = await (await this.session()).read(summary.id) ?? appThread; } catch { /* raw fallback */ }
      const { thread, fingerprint } = await parseStream(
        summary.path,
        fileStat.mtime.toISOString(),
        options.includeIncomplete ?? false,
        appThread,
      );
      if (!stringValue(appThread?.name)) thread.title = summary.title;
      return {
        summary: { ...summary, title: thread.title, status: thread.ignoredInProgressTurns ? "incomplete" : "complete" },
        threads: [thread],
        fingerprint,
      };
    } catch (error) {
      if (error instanceof Error && error.name === "ImporterError") throw error;
      throw sourceError(`Unable to load Codex conversation ${summary.id}`, error);
    }
  }
}

export function inferCurrentWorkspace(summaries: SourceSummary[], cwd = process.cwd()): string | undefined {
  const canonicalCwd = canonicalPath(cwd);
  const canonicalByWorkspace = new Map<string, string>();
  const uniqueWorkspaces = new Map<string, { workspace: string; canonical: string }>();
  for (const summary of summaries) {
    let canonical = canonicalByWorkspace.get(summary.workspace);
    if (canonical === undefined) {
      canonical = canonicalPath(summary.workspace);
      canonicalByWorkspace.set(summary.workspace, canonical);
    }
    if (!uniqueWorkspaces.has(canonical)) uniqueWorkspaces.set(canonical, { workspace: summary.workspace, canonical });
  }

  let selected: { workspace: string; canonical: string } | undefined;
  for (const candidate of uniqueWorkspaces.values()) {
    const containsCwd = candidate.canonical === canonicalCwd || canonicalCwd.startsWith(`${candidate.canonical}${sep}`);
    if (containsCwd && (!selected || candidate.canonical.length > selected.canonical.length)) selected = candidate;
  }
  return selected?.workspace;
}
