import { createReadStream } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { stat } from "node:fs/promises";
import type {
  CanonicalActivity,
  CanonicalConversation,
  CanonicalNotification,
  CanonicalOrderedItem,
  CanonicalThread,
  CanonicalTurn,
  CanonicalUsageSnapshot,
  DiscoveryOptions,
  SourceAdapter,
  SourceAttachment,
  SourceSummary,
} from "../core/types.js";
import { isTerminalTurn } from "../core/types.js";
import { streamStableJsonl } from "../core/jsonl.js";
import { canonicalPath, deriveTitle, isObject, isoTimestamp, stringValue, truncate, type JsonObject } from "../core/util.js";
import { sourceError } from "../core/errors.js";
import { walkFiles } from "./files.js";

const KEPT_ROW_TYPES = new Set(["user", "assistant", "system", "result"]);
const FAST_SKIP_PREFIXES = [
  '{"type":"queue-operation"',
  '{"type":"api-request-blob"',
  '{"type":"api-request"',
  '{"type":"api-request-shape"',
  '{"type":"file-history-snapshot"',
  '{"type":"data-flow-records"',
  '{"type":"data-flow-incomplete"',
  '{"type":"atis-latch"',
  '{"type":"agent-name"',
  '{"type":"mode"',
  '{"type":"session-owner"',
  '{"type":"file-history-delta"',
  '{"type":"cost-state"',
  '{"type":"tools-used"',
];
const MAX_NOTIFICATION_DETAIL_CHARS = 16_000;
const MAX_COMPACT_SUMMARY_CHARS = 8_000;
const MAX_FAILURE_MSG_CHARS = 4_000;
const COMPACT_SUMMARY_PREFIX = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.";

interface ClaudeNode {
  uuid: string;
  parentUuid?: string;
  type: string;
  timestamp: string;
  row: JsonObject;
  sidechain: boolean;
}

interface ClaudeMetadata {
  sessionId: string;
  workspace: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  nodes: Map<string, ClaudeNode>;
  leaves: ClaudeNode[];
  currentLeaf: ClaudeNode;
  model: string;
  effort?: string;
  gitBranch?: string;
  fingerprint: string;
}

function claudeRoot(): string {
  return process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
}

function readBlocks(content: unknown): JsonObject[] {
  return Array.isArray(content) ? content.filter(isObject) : [];
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  return readBlocks(content)
    .flatMap((block) => block.type === "text" && typeof block.text === "string" ? [block.text] : [])
    .join("\n\n")
    .trim();
}

function hasImageBlock(content: unknown): boolean {
  return readBlocks(content).some((block) => block.type === "image" && isObject(block.source));
}

function attachmentsFromContent(content: unknown, nodeId: string): SourceAttachment[] {
  const output: SourceAttachment[] = [];
  for (const [index, block] of readBlocks(content).entries()) {
    if (block.type !== "image" || !isObject(block.source)) continue;
    const mimeType = stringValue(block.source.media_type) ?? "image/unknown";
    const dataValue = stringValue(block.source.data);
    if (block.source.type === "base64" && dataValue) {
      const data = Buffer.from(dataValue, "base64");
      output.push({ sourceId: `${nodeId}:image:${index}`, name: `image-${index + 1}`, mimeType, sizeBytes: data.length, data });
    } else {
      const url = stringValue(block.source.url);
      if (url) output.push({ sourceId: `${nodeId}:image:${index}`, name: `image-${index + 1}`, mimeType, sizeBytes: 0, remoteUrl: url });
    }
  }
  return output;
}

function messageContent(row: JsonObject): unknown {
  return isObject(row.message) ? row.message.content : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

function capText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n\n... [truncated ${text.length - limit} chars]`;
}

function parseXmlTag(text: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "u").exec(text);
  return match?.[1]?.trim() || undefined;
}

function parseTaskNotification(rawText: string): { notification: CanonicalNotification; text: string } {
  const taskId = parseXmlTag(rawText, "task-id") ?? "";
  const status = (parseXmlTag(rawText, "status") ?? "updated").toLowerCase();
  const summary = parseXmlTag(rawText, "summary")
    ?? (taskId ? `Background task ${taskId} finished` : "Background task notification");
  const result = parseXmlTag(rawText, "result");
  const outputFile = parseXmlTag(rawText, "output-file");

  const outcome: CanonicalNotification["outcome"] =
    status === "completed" ? "completed"
    : status === "failed" || status === "error" ? "failed"
    : status === "cancelled" || status === "stopped" || status === "killed" ? "cancelled"
    : "updated";

  let detail = result ?? (rawText.length <= 8_000 ? rawText : `${rawText.slice(0, 8_000)}...`);
  if (outputFile && !result) detail = `Output: ${outputFile}\n\n${detail}`;

  const kind: CanonicalNotification["source"]["kind"] = summary.startsWith("Agent ") ? "subagent" : "background_task";
  const cleanSummary = summary.trim().slice(0, 400).trim() || "Background task notification";
  const cappedDetail = detail ? capText(detail, MAX_NOTIFICATION_DETAIL_CHARS) : undefined;
  return {
    notification: {
      source: { kind },
      outcome,
      summary: cleanSummary,
      ...(cappedDetail ? { detail: cappedDetail } : {}),
    },
    text: detail || cleanSummary,
  };
}

function parseAgentMessage(rawText: string): { notification: CanonicalNotification; text: string } {
  const match = /<agent-message\s+from="([^"]+)">([\s\S]*?)<\/agent-message>/u.exec(rawText);
  const sender = match?.[1]?.trim() || "peer";
  const body = match?.[2]?.trim() || rawText.trim();
  const firstLine = body.split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? "Message received";
  const cappedDetail = body ? capText(body, MAX_NOTIFICATION_DETAIL_CHARS) : undefined;
  return {
    notification: {
      source: { kind: "subagent" },
      outcome: "updated",
      summary: `Agent message from ${sender}: ${firstLine.slice(0, 160)}`,
      ...(cappedDetail ? { detail: cappedDetail } : {}),
    },
    text: body || `Message from ${sender}`,
  };
}

function parseLocalCommand(rawText: string): { kind: "cmd" | "stdout"; value: string } | undefined {
  if (rawText.includes("<command-name>")) {
    const cmd = parseXmlTag(rawText, "command-name") ?? "";
    const args = parseXmlTag(rawText, "command-args") ?? "";
    return { kind: "cmd", value: `${cmd} ${args}`.trim() };
  }
  if (rawText.includes("<local-command-stdout>")) {
    const out = parseXmlTag(rawText, "local-command-stdout") ?? "";
    return { kind: "stdout", value: out };
  }
  return undefined;
}

function isWrapperUserText(text: string): boolean {
  return text.includes("<task-notification>")
    || text.includes("<command-name>")
    || text.includes("<local-command-stdout>");
}

function extractApiErrorMessage(err: unknown): string {
  if (typeof err === "string" && err.trim()) return err.trim().slice(0, MAX_FAILURE_MSG_CHARS);
  if (isObject(err)) {
    const formatted = stringValue(err.formatted) ?? stringValue(err.message);
    if (formatted) return formatted.slice(0, MAX_FAILURE_MSG_CHARS);
    try {
      return JSON.stringify(err).slice(0, MAX_FAILURE_MSG_CHARS);
    } catch { /* fall through */ }
  }
  return "Claude API request failed and was retried.";
}

function claudeUsageSnapshot(row: JsonObject, timestamp: string): CanonicalUsageSnapshot | undefined {
  if (!isObject(row.message) || !isObject(row.message.usage)) return undefined;
  const usage = row.message.usage;
  const iterations = Array.isArray(usage.iterations) ? usage.iterations.filter(isObject) : [];
  const active = iterations.at(-1) ?? usage;
  const inputTokens = (nonNegativeInt(active.input_tokens) ?? 0)
    + (nonNegativeInt(active.cache_creation_input_tokens) ?? 0)
    + (nonNegativeInt(active.cache_read_input_tokens) ?? 0);
  const outputTokens = nonNegativeInt(active.output_tokens) ?? 0;
  const usedTokens = nonNegativeInt(active.total_tokens) ?? inputTokens + outputTokens;
  if (usedTokens <= 0) return undefined;
  const cachedInputTokens = nonNegativeInt(active.cache_read_input_tokens);
  return {
    usedTokens,
    ...(inputTokens > 0 ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(outputTokens > 0 ? { outputTokens } : {}),
    updatedAt: timestamp,
  };
}

function claudeUsageActivity(snapshot: CanonicalUsageSnapshot, nodeId: string): CanonicalActivity {
  return {
    sourceId: `${nodeId}:usage`,
    timestamp: snapshot.updatedAt,
    tone: "info",
    kind: "context-window.updated",
    summary: "Context window updated",
    payload: {
      usedTokens: snapshot.usedTokens,
      lastUsedTokens: snapshot.usedTokens,
      ...(snapshot.inputTokens ? { inputTokens: snapshot.inputTokens, lastInputTokens: snapshot.inputTokens } : {}),
      ...(snapshot.cachedInputTokens !== undefined ? { cachedInputTokens: snapshot.cachedInputTokens, lastCachedInputTokens: snapshot.cachedInputTokens } : {}),
      ...(snapshot.outputTokens ? { outputTokens: snapshot.outputTokens, lastOutputTokens: snapshot.outputTokens } : {}),
    },
  };
}

function sanitizeRowForLoad(raw: JsonObject): JsonObject {
  if (raw.type === "user" && isObject(raw.toolUseResult) && "originalFile" in raw.toolUseResult) {
    const trimmedResult = { ...raw.toolUseResult };
    delete trimmedResult.originalFile;
    return { ...raw, toolUseResult: trimmedResult };
  }
  return raw;
}

function sanitizeRowForDiscover(raw: JsonObject): JsonObject {
  const type = raw.type;
  const slim: JsonObject = { type };
  if (raw.isSidechain === true) slim.isSidechain = true;
  if (raw.isCompactSummary === true) slim.isCompactSummary = true;
  if (raw.isMeta === true) slim.isMeta = true;
  if (raw.isApiErrorMessage === true) slim.isApiErrorMessage = true;
  if (typeof raw.subtype === "string") slim.subtype = raw.subtype;
  if (typeof raw.logicalParentUuid === "string") slim.logicalParentUuid = raw.logicalParentUuid;
  if (typeof raw.retryAttempt === "number") slim.retryAttempt = raw.retryAttempt;
  if (typeof raw.maxRetries === "number") slim.maxRetries = raw.maxRetries;
  if (isObject(raw.message)) {
    const content = raw.message.content;
    const text = textFromContent(content);
    const hasImg = hasImageBlock(content);
    const slimMessage: JsonObject = {};
    if (typeof raw.message.stop_reason === "string") slimMessage.stop_reason = raw.message.stop_reason;
    if (typeof raw.message.model === "string") slimMessage.model = raw.message.model;
    if (text) slimMessage.content = text.slice(0, 600);
    else if (hasImg) slimMessage.content = [{ type: "image", source: { type: "url", url: "placeholder" } }];
    slim.message = slimMessage;
  }
  return slim;
}

function isConversationEndpoint(node: ClaudeNode): boolean {
  if (node.sidechain || (node.type !== "user" && node.type !== "assistant")) return false;
  if (node.type === "user") {
    if (node.row.isCompactSummary === true || node.row.isMeta === true) return false;
    const content = messageContent(node.row);
    if (hasImageBlock(content)) return true;
    const text = textFromContent(content);
    if (!text || isWrapperUserText(text)) return false;
    return true;
  }
  const content = messageContent(node.row);
  return Boolean(textFromContent(content));
}

function nearestConversationEndpoint(
  nodes: Map<string, ClaudeNode>,
  start: ClaudeNode,
): ClaudeNode | undefined {
  const visited = new Set<string>();
  let node: ClaudeNode | undefined = start;
  while (node && !visited.has(node.uuid)) {
    visited.add(node.uuid);
    if (isConversationEndpoint(node)) return node;
    node = node.parentUuid ? nodes.get(node.parentUuid) : undefined;
  }
  return undefined;
}

function isAncestor(nodes: Map<string, ClaudeNode>, ancestorId: string, node: ClaudeNode): boolean {
  const visited = new Set<string>();
  let current: ClaudeNode | undefined = node;
  while (current && !visited.has(current.uuid)) {
    if (current.uuid === ancestorId) return true;
    visited.add(current.uuid);
    current = current.parentUuid ? nodes.get(current.parentUuid) : undefined;
  }
  return false;
}

function childIndex(nodes: Map<string, ClaudeNode>): Map<string, ClaudeNode[]> {
  const children = new Map<string, ClaudeNode[]>();
  for (const node of nodes.values()) {
    if (!node.parentUuid || node.sidechain) continue;
    const siblings = children.get(node.parentUuid) ?? [];
    siblings.push(node);
    children.set(node.parentUuid, siblings);
  }
  return children;
}

function reconnectCompactBoundaries(
  nodes: Map<string, ClaudeNode>,
  resolveParent: (id: string | undefined) => string | undefined,
): void {
  for (const node of nodes.values()) {
    if (node.sidechain || node.type !== "system" || node.row.subtype !== "compact_boundary" || node.parentUuid) continue;
    const logicalParentUuid = resolveParent(stringValue(node.row.logicalParentUuid));
    const logicalParent = logicalParentUuid ? nodes.get(logicalParentUuid) : undefined;
    if (!logicalParent || logicalParent.sidechain) continue;
    // A compact boundary is emitted as a new physical root, with Claude recording
    // the exact prior graph node in logicalParentUuid. Allow slight clock skew
    // between boundary and logical parent while strictly preventing cycles.
    if (isAncestor(nodes, node.uuid, logicalParent)) continue;
    node.parentUuid = logicalParent.uuid;
  }
}

function completedRetryEndpoint(
  nodes: Map<string, ClaudeNode>,
  root: ClaudeNode,
  children: Map<string, ClaudeNode[]>,
): ClaudeNode | undefined {
  const branch: ClaudeNode[] = [];
  const pending = [root];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (visited.has(node.uuid)) continue;
    // Bail out immediately if this sibling subtree continues into a subsequent
    // user prompt — it cannot be an isolated single-turn retry branch.
    if (node.type === "user" && isConversationEndpoint(node)) return undefined;
    visited.add(node.uuid);
    branch.push(node);
    pending.push(...(children.get(node.uuid) ?? []));
  }
  const physicalLeaves = branch.filter((node) => !(children.get(node.uuid) ?? []).some((child) => visited.has(child.uuid)));
  const endpoints = new Map<string, ClaudeNode>();
  for (const physicalLeaf of physicalLeaves) {
    const endpoint = nearestConversationEndpoint(nodes, physicalLeaf);
    if (endpoint && visited.has(endpoint.uuid)) endpoints.set(endpoint.uuid, endpoint);
  }
  if (endpoints.size !== 1) return undefined;
  const endpoint = [...endpoints.values()][0]!;
  if (endpoint.type !== "assistant" || !isObject(endpoint.row.message)) return undefined;
  const stop = endpoint.row.message.stop_reason;
  return stop === "end_turn" || stop === "stop_sequence" || stop === "refusal" || stop === "max_tokens"
    ? endpoint
    : undefined;
}

function reconnectSuccessfulRetries(nodes: Map<string, ClaudeNode>): void {
  const children = childIndex(nodes);
  for (const retry of nodes.values()) {
    if (retry.sidechain || retry.type !== "system" || retry.row.subtype !== "api_error" || !retry.parentUuid) continue;
    const attempt = nonNegativeInt(retry.row.retryAttempt);
    const maximum = nonNegativeInt(retry.row.maxRetries);
    if (attempt === undefined || maximum === undefined || attempt >= maximum) continue;
    const parentSiblings = children.get(retry.parentUuid) ?? [];
    const siblings = parentSiblings.filter(
      (node) => node.uuid !== retry.uuid && node.type === "assistant" && node.timestamp >= retry.timestamp,
    );
    const candidates = siblings.flatMap((root) => {
      const endpoint = completedRetryEndpoint(nodes, root, children);
      return endpoint ? [{ root, endpoint }] : [];
    });
    if (candidates.length !== 1) continue;
    const continuation = children.get(retry.uuid) ?? [];
    const { root, endpoint } = candidates[0]!;
    if (continuation.length > 1 || continuation.some((node) => node.timestamp < endpoint.timestamp)) continue;

    // Claude can attach the successful retry response beside api_error while
    // attaching the next prompt to the error/control path. Rewire both parent
    // pointers and our incremental child index.
    const oldRootParent = root.parentUuid;
    if (oldRootParent) {
      const list = children.get(oldRootParent);
      if (list) children.set(oldRootParent, list.filter((n) => n.uuid !== root.uuid));
    }
    root.parentUuid = retry.uuid;
    const retryChildren = (children.get(retry.uuid) ?? []).filter((n) => n.uuid !== continuation[0]?.uuid);
    retryChildren.push(root);
    children.set(retry.uuid, retryChildren);

    if (continuation[0]) {
      continuation[0].parentUuid = endpoint.uuid;
      const endpointChildren = children.get(endpoint.uuid) ?? [];
      endpointChildren.push(continuation[0]);
      children.set(endpoint.uuid, endpointChildren);
    }
  }
}

async function analyzeStream(path: string, fallbackTime: string, mode: "discover" | "load"): Promise<ClaudeMetadata> {
  const nodes = new Map<string, ClaudeNode>();
  const parentBridge = new Map<string, string | undefined>();
  let sessionId: string | undefined;
  let workspace: string | undefined;
  let title: string | undefined;
  let model = "default";
  let effort: string | undefined;
  let gitBranch: string | undefined;
  let currentLeafId: string | undefined;
  let createdAt = fallbackTime;
  let updatedAt = fallbackTime;

  const reset = () => {
    nodes.clear();
    parentBridge.clear();
    sessionId = undefined;
    workspace = undefined;
    title = undefined;
    model = "default";
    effort = undefined;
    gitBranch = undefined;
    currentLeafId = undefined;
    createdAt = fallbackTime;
    updatedAt = fallbackTime;
  };

  const result = await streamStableJsonl(
    path,
    (line) => {
      if (FAST_SKIP_PREFIXES.some((prefix) => line.startsWith(prefix))) return;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch (error) {
        throw new Error(`Invalid JSONL in ${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!isObject(raw)) return;
      sessionId = stringValue(raw.sessionId) ?? sessionId;
      // Claude can change cwd while executing tools. The first cwd is the session's
      // workspace; later values are often inspected subdirectories.
      workspace = workspace ?? stringValue(raw.cwd);
      effort = stringValue(raw.effort) ?? effort;
      gitBranch = stringValue(raw.gitBranch) ?? gitBranch;
      if (raw.type === "custom-title") title = stringValue(raw.customTitle) ?? title;
      else if (raw.type === "ai-title" && !title) title = stringValue(raw.aiTitle) ?? title;
      else if (raw.type === "last-prompt") currentLeafId = stringValue(raw.leafUuid) ?? currentLeafId;

      const uuid = stringValue(raw.uuid);
      const type = raw.type;
      if (!uuid || typeof type !== "string") return;
      const parentUuid = stringValue(raw.parentUuid);

      if (!KEPT_ROW_TYPES.has(type)) {
        // Bridge parentUuid links through skipped intermediate records (such as
        // `attachment` and `progress`) so the conversation graph stays connected
        // without retaining hundreds of megabytes of non-conversation payloads.
        if (!nodes.has(uuid) && !parentBridge.has(uuid)) {
          parentBridge.set(uuid, parentUuid);
        }
        return;
      }

      // First-seen UUID wins: compaction/preservedSegment rewrites can append
      // duplicate UUIDs later in the JSONL.
      if (nodes.has(uuid)) return;

      const timestamp = isoTimestamp(raw.timestamp, fallbackTime);
      const row = mode === "discover" ? sanitizeRowForDiscover(raw) : sanitizeRowForLoad(raw);
      nodes.set(uuid, {
        uuid,
        ...(parentUuid ? { parentUuid } : {}),
        type,
        timestamp,
        row,
        sidechain: raw.isSidechain === true,
      });
      if (timestamp < createdAt) createdAt = timestamp;
      if (timestamp > updatedAt) updatedAt = timestamp;
      if (type === "assistant" && isObject(raw.message) && raw.isApiErrorMessage !== true) {
        const rawModel = stringValue(raw.message.model);
        if (rawModel && rawModel !== "<synthetic>") model = rawModel;
      }
    },
    reset,
    mode === "load",
  );

  if (!sessionId) throw sourceError("Claude transcript has no sessionId");
  if (!workspace) throw sourceError(`Claude transcript ${sessionId} has no cwd`);

  const resolveParent = (id: string | undefined): string | undefined => {
    let cur = id;
    const seen = new Set<string>();
    while (cur && !nodes.has(cur) && parentBridge.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = parentBridge.get(cur);
    }
    return cur && nodes.has(cur) ? cur : undefined;
  };

  for (const node of nodes.values()) {
    const resolved = resolveParent(node.parentUuid);
    if (resolved) node.parentUuid = resolved;
    else delete node.parentUuid;
  }

  reconnectCompactBoundaries(nodes, resolveParent);
  reconnectSuccessfulRetries(nodes);

  const mainNodes = [...nodes.values()].filter((node) => !node.sidechain);
  const referenced = new Set<string>();
  for (const node of mainNodes) {
    if (node.parentUuid) referenced.add(node.parentUuid);
  }
  const physicalLeaves = mainNodes.filter((node) => !referenced.has(node.uuid));
  const endpointById = new Map<string, ClaudeNode>();
  for (const leaf of physicalLeaves) {
    const endpoint = nearestConversationEndpoint(nodes, leaf);
    if (endpoint) endpointById.set(endpoint.uuid, endpoint);
  }
  const endpoints = [...endpointById.values()];
  // O(N) maximal-leaf filter: mark every strict ancestor of every endpoint once.
  const strictAncestors = new Set<string>();
  for (const endpoint of endpoints) {
    let cur = endpoint.parentUuid ? nodes.get(endpoint.parentUuid) : undefined;
    while (cur && !strictAncestors.has(cur.uuid)) {
      strictAncestors.add(cur.uuid);
      cur = cur.parentUuid ? nodes.get(cur.parentUuid) : undefined;
    }
  }
  const leaves = endpoints.filter((candidate) => !strictAncestors.has(candidate.uuid));
  if (leaves.length === 0) throw sourceError(`Claude transcript ${sessionId} has no conversation leaf`);

  const resolvedCurrentLeafId = resolveParent(currentLeafId);
  let currentLeaf = resolvedCurrentLeafId
    ? leaves
        .filter((leaf) => isAncestor(nodes, resolvedCurrentLeafId, leaf))
        .toSorted((a, b) => b.timestamp.localeCompare(a.timestamp))[0]
    : undefined;
  currentLeaf ??= leaves.toSorted((a, b) => b.timestamp.localeCompare(a.timestamp))[0]!;
  const firstUser = mainNodes.find((node) => node.type === "user" && isConversationEndpoint(node));
  title = title ?? deriveTitle(firstUser ? textFromContent(messageContent(firstUser.row)) : "Claude conversation");
  return {
    sessionId,
    workspace,
    title,
    createdAt,
    updatedAt,
    nodes,
    leaves,
    currentLeaf,
    model,
    ...(effort ? { effort } : {}),
    ...(gitBranch ? { gitBranch } : {}),
    fingerprint: result.fingerprint,
  };
}

function lineage(metadata: ClaudeMetadata, leaf: ClaudeNode): ClaudeNode[] {
  const result: ClaudeNode[] = [];
  const visited = new Set<string>();
  let node: ClaudeNode | undefined = leaf;
  while (node && !visited.has(node.uuid)) {
    visited.add(node.uuid);
    if (!node.sidechain) result.push(node);
    node = node.parentUuid ? metadata.nodes.get(node.parentUuid) : undefined;
  }
  return result.reverse();
}

function classifyClaudeTool(name: string): string {
  const lower = name.toLowerCase();
  if (lower === "bash" || lower === "powershell" || lower.includes("shell") || lower.includes("command")) return "command_execution";
  if (["edit", "write", "multiedit", "notebookedit"].some((part) => lower.includes(part))) return "file_change";
  if (lower.includes("web") || lower.includes("search")) return "web_search";
  if (lower.includes("mcp")) return "mcp_tool_call";
  if (lower === "task" || lower.includes("agent")) return "collab_agent_tool_call";
  if (lower.includes("image") || lower === "read") return "image_view";
  return "dynamic_tool_call";
}

function normalizePlan(input: JsonObject): Array<{ step: string; status: "pending" | "inProgress" | "completed" }> {
  const raw = Array.isArray(input.todos) ? input.todos : Array.isArray(input.plan) ? input.plan : [];
  return raw.flatMap((value) => {
    if (!isObject(value)) return [];
    const step = stringValue(value.content) ?? stringValue(value.step) ?? stringValue(value.subject);
    if (!step) return [];
    const statusValue = stringValue(value.status);
    const status = statusValue === "completed" ? "completed" : statusValue === "in_progress" || statusValue === "inProgress" ? "inProgress" : "pending";
    return [{ step, status }];
  });
}

function buildThread(metadata: ClaudeMetadata, leaf: ClaudeNode, branchIndex: number): CanonicalThread {
  const chain = lineage(metadata, leaf);
  const turns: CanonicalTurn[] = [];
  let active: CanonicalTurn | undefined;
  let activeHasNonErrorOutput = false;
  let activeHasTerminalError = false;
  let sawAssistantSinceTrigger = false;
  let pendingCompaction: Extract<CanonicalOrderedItem, { kind: "compaction" }> | undefined;

  const toolResults = new Map<string, { output: unknown; toolUseResult?: unknown; failed: boolean; timestamp: string }>();
  for (const node of metadata.nodes.values()) {
    if (node.type !== "user") continue;
    const tur = node.row.toolUseResult;
    for (const block of readBlocks(messageContent(node.row))) {
      if (block.type !== "tool_result") continue;
      const callId = stringValue(block.tool_use_id);
      if (callId) {
        toolResults.set(callId, {
          output: block.content,
          ...(tur !== undefined ? { toolUseResult: tur } : {}),
          failed: block.is_error === true,
          timestamp: node.timestamp,
        });
      }
    }
  }
  let lastAssistantUuid: string | undefined;
  let lastUsageSignature: string | undefined;

  const pushOrdered = (item: CanonicalOrderedItem) => {
    if (!active) return;
    active.orderedItems ??= [];
    active.orderedItems.push(item);
  };

  const appendActivity = (activity: CanonicalActivity) => {
    if (active) active.activities.push(activity);
  };

  const closeActive = (nextTimestamp: string, nextTriggerKind: "user" | "notification" | "eof") => {
    if (!active) return;
    if (active.status === "inProgress") {
      if (activeHasTerminalError && !activeHasNonErrorOutput) {
        active.status = "failed";
        active.terminalReason = active.terminalReason ?? "api_error";
        active.completedAt = active.completedAt ?? nextTimestamp;
      } else if (nextTriggerKind === "user") {
        active.status = "interrupted";
        active.terminalReason = "next_user_message";
        active.completedAt = nextTimestamp;
        active.activities.push({
          sourceId: `${active.id}:previous-turn-interrupted`,
          timestamp: nextTimestamp,
          tone: "info",
          kind: "turn.interrupted",
          summary: "Turn interrupted",
          payload: {
            status: "interrupted",
            detail: "A later user message proves this historical Claude turn was no longer active.",
          },
        });
      } else if (nextTriggerKind === "notification") {
        active.status = activeHasNonErrorOutput ? "completed" : "interrupted";
        active.completedAt = active.completedAt
          ?? active.assistant.at(-1)?.timestamp
          ?? active.activities.at(-1)?.timestamp
          ?? nextTimestamp;
      }
    }
    turns.push(active);
    active = undefined;
    activeHasNonErrorOutput = false;
    activeHasTerminalError = false;
  };

  const startTurn = (
    node: ClaudeNode,
    triggerKind: "user" | "notification",
    text: string,
    attachments: SourceAttachment[],
    notification?: CanonicalNotification,
  ) => {
    closeActive(node.timestamp, triggerKind);
    active = {
      id: node.uuid,
      startedAt: node.timestamp,
      status: "inProgress",
      triggerKind,
      ...(notification ? { notification } : {}),
      user: { sourceId: node.uuid, role: "user", text, timestamp: node.timestamp, attachments },
      assistant: [],
      activities: [],
      plans: [],
      orderedItems: [],
    };
    activeHasNonErrorOutput = false;
    activeHasTerminalError = false;
    sawAssistantSinceTrigger = false;
  };

  const applyControlNode = (node: ClaudeNode): void => {
    if (!active) return;
    const subtype = stringValue(node.row.subtype) ?? node.type;
    if (subtype === "stop_hook_summary") return;

    if (subtype === "api_error") {
      const detail = extractApiErrorMessage(node.row.error ?? node.row.message);
      const attempt = nonNegativeInt(node.row.retryAttempt);
      const maxRetries = nonNegativeInt(node.row.maxRetries);
      const retryInMs = nonNegativeInt(node.row.retryInMs);
      const retry = attempt !== undefined && attempt >= 1
        ? {
            attempt,
            maxAttempts: maxRetries !== undefined && maxRetries >= 1 ? maxRetries : null,
            retryDelayMs: retryInMs !== undefined ? retryInMs : null,
          }
        : undefined;
      active.activities.push({
        sourceId: node.uuid,
        timestamp: node.timestamp,
        tone: "error",
        kind: "provider.error",
        summary: "Claude API retry",
        payload: { detail, historical: true, retrying: true },
      });
      pushOrdered({
        kind: "error",
        sourceId: node.uuid,
        timestamp: node.timestamp,
        message: `Claude API error: ${detail}`,
        errorClass: "transport_error",
        code: "api_retry",
        status: "completed",
        ...(retry ? { retry } : {}),
      });
      return;
    }

    if (subtype === "compact_boundary") {
      const meta = isObject(node.row.compactMetadata) ? node.row.compactMetadata : undefined;
      const beforeTokenCount = meta ? nonNegativeInt(meta.preTokens) : undefined;
      const afterTokenCount = meta ? nonNegativeInt(meta.postTokens) : undefined;
      active.activities.push({
        sourceId: node.uuid,
        timestamp: node.timestamp,
        tone: "info",
        kind: "context-compaction",
        summary: "Context compacted",
        payload: { state: "compacted" },
      });
      const compactionItem: Extract<CanonicalOrderedItem, { kind: "compaction" }> = {
        kind: "compaction",
        sourceId: node.uuid,
        timestamp: node.timestamp,
        ...(beforeTokenCount !== undefined ? { beforeTokenCount } : {}),
        ...(afterTokenCount !== undefined ? { afterTokenCount } : {}),
      };
      pushOrdered(compactionItem);
      pendingCompaction = compactionItem;
      return;
    }

    if (subtype === "informational") {
      const text = stringValue(node.row.content);
      if (text) {
        const level = node.row.level === "notice" ? "warning" : "info";
        pushOrdered({ kind: "system_notice", sourceId: node.uuid, timestamp: node.timestamp, message: text, level });
      }
      return;
    }

    if (subtype === "local_command") {
      const rawContent = stringValue(node.row.content);
      const out = rawContent ? (parseXmlTag(rawContent, "local-command-stdout") ?? rawContent) : undefined;
      if (out) {
        pushOrdered({ kind: "system_notice", sourceId: node.uuid, timestamp: node.timestamp, message: out, level: "info" });
      }
    }

    const explicitStatus = stringValue(node.row.status);
    const executionResult = node.type === "result" || subtype === "execution_result" || subtype === "result" || subtype === "local_command";
    const failed = node.row.is_error === true || subtype.startsWith("error_") || Boolean(explicitStatus && ["error", "failed", "failure"].includes(explicitStatus));
    if (executionResult && failed) {
      const detail = stringValue(node.row.error) ?? stringValue(node.row.message) ?? stringValue(node.row.result) ?? "Claude execution failed.";
      active.status = "failed";
      active.terminalReason = subtype;
      active.terminalError = detail;
      active.completedAt = node.timestamp;
      activeHasTerminalError = true;
      active.activities.push({
        sourceId: `${node.uuid}:failed`,
        timestamp: node.timestamp,
        tone: "error",
        kind: "turn.failed",
        summary: "Turn failed",
        payload: { status: "failed", detail },
      });
      pushOrdered({
        kind: "error",
        sourceId: `${node.uuid}:failed`,
        timestamp: node.timestamp,
        message: detail,
        errorClass: "provider_error",
        status: "failed",
      });
    } else if (executionResult && (subtype === "success" || explicitStatus === "success" || explicitStatus === "completed")) {
      active.status = "completed";
      active.completedAt = node.timestamp;
    }
  };

  for (const node of chain) {
    const content = messageContent(node.row);
    const blocks = readBlocks(content);
    if (node.type === "user") {
      if (node.row.isCompactSummary === true) {
        if (pendingCompaction) {
          let summaryText = textFromContent(content);
          if (summaryText.startsWith(COMPACT_SUMMARY_PREFIX)) {
            summaryText = summaryText.slice(COMPACT_SUMMARY_PREFIX.length).trim();
          }
          if (summaryText) pendingCompaction.summary = capText(summaryText, MAX_COMPACT_SUMMARY_CHARS);
          pendingCompaction = undefined;
        }
        continue;
      }

      const isMeta = node.row.isMeta === true;
      if (typeof content === "string") {
        const trimmed = content.trim();
        if (!trimmed) continue;

        if (trimmed.includes("<task-notification>")) {
          const parsed = parseTaskNotification(trimmed);
          if (active && !sawAssistantSinceTrigger) {
            active.additionalNotifications ??= [];
            active.additionalNotifications.push({
              sourceId: node.uuid,
              timestamp: node.timestamp,
              text: parsed.text,
              notification: parsed.notification,
            });
          } else {
            startTurn(node, "notification", parsed.text, [], parsed.notification);
          }
          continue;
        }

        if (isMeta) {
          if (trimmed.startsWith("Another Claude session sent a message:")) {
            const parsed = parseAgentMessage(trimmed);
            startTurn(node, "notification", parsed.text, [], parsed.notification);
          }
          continue;
        }

        if (trimmed.includes("<command-name>") || trimmed.includes("<local-command-stdout>")) {
          const parsed = parseLocalCommand(trimmed);
          if (parsed?.kind === "stdout" && parsed.value && parsed.value !== "Compacted") {
            pushOrdered({
              kind: "system_notice",
              sourceId: node.uuid,
              timestamp: node.timestamp,
              message: parsed.value,
              level: "info",
            });
          }
          continue;
        }

        startTurn(node, "user", trimmed, []);
        continue;
      }

      if (Array.isArray(content)) {
        const hasToolResults = blocks.some((block) => block.type === "tool_result");
        const attachments = attachmentsFromContent(content, node.uuid);
        let textParts = blocks.flatMap((block) => block.type === "text" && typeof block.text === "string" ? [block.text] : []);
        if (hasToolResults) {
          textParts = textParts.filter((part) => {
            const t = part.trim();
            return Boolean(t) && !t.startsWith("[Image:") && !t.startsWith("<system-reminder>");
          });
          if (attachments.length === 0 && textParts.length === 0) continue;
        }
        if (attachments.length > 0) {
          textParts = textParts.filter((part) => !/^\s*\[Image:\s*(?:source:|original\s+)/u.test(part));
        }
        const text = textParts.join("\n\n").trim();

        if (text.includes("<task-notification>") && attachments.length === 0) {
          const parsed = parseTaskNotification(text);
          if (active && !sawAssistantSinceTrigger) {
            active.additionalNotifications ??= [];
            active.additionalNotifications.push({
              sourceId: node.uuid,
              timestamp: node.timestamp,
              text: parsed.text,
              notification: parsed.notification,
            });
          } else {
            startTurn(node, "notification", parsed.text, [], parsed.notification);
          }
          continue;
        }

        if (isMeta) {
          if (text.startsWith("Another Claude session sent a message:")) {
            const parsed = parseAgentMessage(text);
            startTurn(node, "notification", parsed.text, [], parsed.notification);
          }
          continue;
        }

        if (text || attachments.length > 0) {
          startTurn(node, "user", text || "[Image attachment]", attachments);
        }
      }
    } else if (node.type === "assistant") {
      if (!active) {
        startTurn(node, "notification", "Continued session turn", [], {
          source: { kind: "system" },
          outcome: "updated",
          summary: "Continued session turn",
        });
      }
      const turn = active!;
      sawAssistantSinceTrigger = true;
      lastAssistantUuid = node.uuid;
      turn.lastNativeAssistantId = node.uuid;

      const msgObj = isObject(node.row.message) ? node.row.message : undefined;
      const rawModel = msgObj ? stringValue(msgObj.model) : undefined;
      const isSynthetic = rawModel === "<synthetic>" || node.row.isApiErrorMessage === true;
      if (rawModel && !isSynthetic) {
        turn.model = rawModel;
      }

      if (!isSynthetic) {
        const snapshot = claudeUsageSnapshot(node.row, node.timestamp);
        if (snapshot) {
          turn.usage = snapshot;
          const usageActivity = claudeUsageActivity(snapshot, node.uuid);
          const signature = JSON.stringify(usageActivity.payload);
          if (signature !== lastUsageSignature) {
            lastUsageSignature = signature;
            turn.activities.push(usageActivity);
          }
        }
      }

      for (const [blockIndex, block] of blocks.entries()) {
        const nativeItemId = blocks.length === 1 && blockIndex === 0 ? node.uuid : `${node.uuid}:${blockIndex}`;
        if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          const text = block.text.trim();
          if (isSynthetic) {
            const lower = text.toLowerCase();
            const errorClass = lower.includes("limit") || lower.includes("subscription") ? "usage_limit" : "provider_error";
            activeHasTerminalError = true;
            turn.terminalError = turn.terminalError ?? text;
            turn.activities.push({
              sourceId: `${node.uuid}:error:${blockIndex}`,
              timestamp: node.timestamp,
              tone: "error",
              kind: "provider.error",
              summary: "Claude API error",
              payload: { detail: text, historical: true },
            });
            pushOrdered({
              kind: "error",
              sourceId: nativeItemId,
              timestamp: node.timestamp,
              message: text,
              errorClass,
              status: "failed",
            });
          } else {
            activeHasNonErrorOutput = true;
            turn.assistant.push({ sourceId: `${node.uuid}:text:${blockIndex}`, role: "assistant", text, timestamp: node.timestamp, attachments: [] });
            pushOrdered({ kind: "assistant_message", sourceId: nativeItemId, timestamp: node.timestamp, text });
          }
        } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
          const text = block.thinking.trim();
          activeHasNonErrorOutput = true;
          turn.activities.push({ sourceId: `${node.uuid}:thinking:${blockIndex}`, timestamp: node.timestamp, tone: "info", kind: "reasoning.summary", summary: "Reasoning", payload: { detail: text } });
          pushOrdered({ kind: "reasoning", sourceId: `${node.uuid}:thinking:${blockIndex}`, timestamp: node.timestamp, text });
        } else if (block.type === "tool_use") {
          activeHasNonErrorOutput = true;
          const callId = stringValue(block.id) ?? `${node.uuid}:tool:${blockIndex}`;
          const name = stringValue(block.name) ?? "Tool";
          const input = block.input;
          const isAgent = classifyClaudeTool(name) === "collab_agent_tool_call";
          if (isAgent) {
            const inputRecord = isObject(input) ? input : {};
            const description = stringValue(inputRecord.description) ?? stringValue(inputRecord.prompt) ?? "Subagent task";
            turn.activities.push({ sourceId: `${callId}:started`, timestamp: node.timestamp, tone: "info", kind: "task.started", summary: "Task started", payload: { taskId: callId, title: truncate(description, 120), detail: truncate(description), role: stringValue(inputRecord.subagent_type) ?? "general-purpose", agentKind: "agent", toolUseId: callId } });
          }
          if (name === "TodoWrite" && isObject(input)) {
            const plan = normalizePlan(input);
            if (plan.length) {
              turn.activities.push({ sourceId: `${callId}:plan`, timestamp: node.timestamp, tone: "info", kind: "turn.plan.updated", summary: "Plan updated", payload: { explanation: "Claude Tasks", plan } });
              pushOrdered({
                kind: "todo_list",
                sourceId: `${callId}:plan`,
                timestamp: node.timestamp,
                explanation: "Claude Tasks",
                steps: plan.map((step, stepIndex) => ({
                  id: `${callId}:step:${stepIndex}`,
                  text: step.step,
                  status: step.status === "inProgress" ? "running" : step.status,
                })),
              });
            }
          }
          if (name === "ExitPlanMode" && isObject(input)) {
            const markdown = stringValue(input.plan);
            if (markdown) {
              turn.plans.push({ sourceId: callId, markdown, timestamp: node.timestamp });
              pushOrdered({ kind: "proposed_plan", sourceId: `${callId}:proposed-plan`, timestamp: node.timestamp, markdown });
            }
          }
          const result = toolResults.get(callId);
          const output = result?.output;
          const detail = typeof output === "string" ? output : textFromContent(output);
          turn.activities.push({
            sourceId: callId,
            timestamp: result?.timestamp ?? node.timestamp,
            tone: result?.failed ? "error" : "tool",
            kind: "tool.completed",
            summary: truncate(name, 120),
            payload: {
              itemType: classifyClaudeTool(name),
              status: result?.failed ? "failed" : "completed",
              title: name,
              ...(detail ? { detail: truncate(detail) } : !result ? { detail: "Historical tool call has no recorded result." } : {}),
              ...(isAgent ? { agentId: callId } : {}),
              data: { toolCallId: callId, item: { name, input, output } },
            },
          });
          pushOrdered({
            kind: "tool_call",
            sourceId: callId,
            startedAt: node.timestamp,
            completedAt: result?.timestamp ?? node.timestamp,
            toolName: name,
            input: input ?? {},
            ...(output !== undefined ? { output } : {}),
            ...(result?.toolUseResult !== undefined ? { toolUseResult: result.toolUseResult } : {}),
            failed: Boolean(result?.failed),
          });
          if (isAgent) {
            turn.activities.push({
              sourceId: `${callId}:finished`,
              timestamp: result?.timestamp ?? node.timestamp,
              tone: result?.failed ? "error" : "info",
              kind: "task.updated",
              summary: result?.failed ? "Task failed" : result ? "Task completed" : "Task interrupted",
              payload: { taskId: callId, status: result?.failed ? "failed" : result ? "completed" : "interrupted", agentKind: "agent", toolUseId: callId },
            });
          }
        }
      }

      const stop = msgObj ? msgObj.stop_reason : undefined;
      if (isSynthetic && !activeHasNonErrorOutput) {
        turn.status = "failed";
        turn.terminalReason = turn.terminalReason ?? "api_error";
        turn.completedAt = node.timestamp;
      } else if (stop === "end_turn" || stop === "stop_sequence") {
        turn.status = "completed";
        turn.completedAt = node.timestamp;
      } else if (stop === "max_tokens") {
        turn.status = "interrupted";
        turn.terminalReason = "max_tokens";
        turn.completedAt = node.timestamp;
        appendActivity({ sourceId: `${node.uuid}:max-tokens`, timestamp: node.timestamp, tone: "info", kind: "turn.interrupted", summary: "Turn truncated", payload: { status: "interrupted", detail: "Claude stopped after reaching the maximum token limit." } });
      } else if (stop === "refusal") {
        turn.status = "completed";
        turn.terminalReason = "refusal";
        turn.completedAt = node.timestamp;
        appendActivity({ sourceId: `${node.uuid}:refusal`, timestamp: node.timestamp, tone: "info", kind: "provider.refusal", summary: "Claude refused the request", payload: { historical: true } });
      } else if (stop === "model_context_window_exceeded" || stop === "context_window_exceeded") {
        turn.status = "failed";
        turn.terminalReason = String(stop);
        turn.terminalError = "Claude exceeded the model context window.";
        turn.completedAt = node.timestamp;
        activeHasTerminalError = true;
        appendActivity({ sourceId: `${node.uuid}:context-window-error`, timestamp: node.timestamp, tone: "error", kind: "turn.failed", summary: "Turn failed", payload: { status: "failed", detail: turn.terminalError } });
        pushOrdered({ kind: "error", sourceId: `${node.uuid}:context-window-error`, timestamp: node.timestamp, message: turn.terminalError, errorClass: "provider_error", status: "failed" });
      }
    } else if ((node.type === "system" || node.type === "result") && active) {
      applyControlNode(node);
    }
  }

  const chainIds = new Set(chain.map((node) => node.uuid));
  const trailingControlNodes = [...metadata.nodes.values()]
    .filter((node) => !chainIds.has(node.uuid) && (node.type === "system" || node.type === "result") && isAncestor(metadata.nodes, leaf.uuid, node))
    .sort((left, right) => left.timestamp.localeCompare(right.timestamp));
  for (const node of trailingControlNodes) applyControlNode(node);
  if (active) closeActive(active.completedAt ?? active.assistant.at(-1)?.timestamp ?? active.user.timestamp, "eof");

  const currentBranch = leaf.uuid === metadata.currentLeaf.uuid;
  const branchSuffix = currentBranch || metadata.leaves.length === 1 ? "" : ` · historical ${branchIndex + 1}`;
  const warnings = currentBranch ? [] : ["Historical Claude branch: new prompts will not resume this branch's provider context."];
  if (!turns.length) throw sourceError(`Claude branch ${leaf.uuid} contains no user turns`);
  return {
    source: "claude",
    sourceSessionId: metadata.sessionId,
    sourceKey: `claude:${metadata.sessionId}:${leaf.uuid}`,
    leafId: leaf.uuid,
    currentBranch,
    title: `${metadata.title}${branchSuffix}`,
    workspace: metadata.workspace,
    ...(metadata.gitBranch ? { gitBranch: metadata.gitBranch } : {}),
    model: metadata.model,
    ...(metadata.effort ? { effort: metadata.effort } : {}),
    createdAt: turns[0]!.startedAt,
    updatedAt: turns.at(-1)!.completedAt ?? turns.at(-1)!.assistant.at(-1)?.timestamp ?? turns.at(-1)!.user.timestamp,
    turns,
    ...(currentBranch ? { resumeCursor: { resume: metadata.sessionId, ...(lastAssistantUuid ? { resumeSessionAt: lastAssistantUuid } : {}), turnCount: turns.length } } : {}),
    warnings,
  };
}

async function probeClaudeWorkspace(path: string): Promise<string | undefined> {
  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let scanned = 0;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      scanned += 1;
      try {
        const raw = JSON.parse(line) as unknown;
        if (isObject(raw)) {
          const cwd = stringValue(raw.cwd);
          if (cwd) return cwd;
        }
      } catch {
        return undefined;
      }
      if (scanned >= 100) break;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return undefined;
}

export class ClaudeSource implements SourceAdapter {
  readonly name = "claude" as const;

  async discover(options: DiscoveryOptions): Promise<SourceSummary[]> {
    const files = await walkFiles(join(claudeRoot(), "projects"), ".jsonl", new Set(["subagents"]));
    const targetWorkspace = options.workspace ? canonicalPath(options.workspace) : undefined;
    const bySessionId = new Map<string, { summary: SourceSummary; size: number }>();
    for (const path of files) {
      try {
        const fileStat = await stat(path);
        if (targetWorkspace) {
          const probed = await probeClaudeWorkspace(path);
          if (!probed || canonicalPath(probed) !== targetWorkspace) continue;
        }
        const metadata = await analyzeStream(path, fileStat.mtime.toISOString(), "discover");
        if (targetWorkspace && canonicalPath(metadata.workspace) !== targetWorkspace) continue;
        if (options.since && new Date(metadata.updatedAt) < options.since) continue;
        const summary: SourceSummary = {
          source: "claude",
          id: metadata.sessionId,
          title: metadata.title,
          workspace: metadata.workspace,
          path,
          createdAt: metadata.createdAt,
          updatedAt: metadata.updatedAt,
          status: metadata.currentLeaf.type === "assistant" ? "complete" : "incomplete",
          branches: metadata.leaves.length,
        };
        const existing = bySessionId.get(summary.id);
        if (
          !existing
          || summary.updatedAt > existing.summary.updatedAt
          || (summary.updatedAt === existing.summary.updatedAt && fileStat.size > existing.size)
        ) {
          bySessionId.set(summary.id, { summary, size: fileStat.size });
        }
      } catch {
        // Ignore malformed/unrelated history during discovery.
      }
    }
    return [...bySessionId.values()]
      .map((entry) => entry.summary)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async load(summary: SourceSummary, options: DiscoveryOptions): Promise<CanonicalConversation> {
    try {
      const fileStat = await stat(summary.path);
      const metadata = await analyzeStream(summary.path, fileStat.mtime.toISOString(), "load");
      const threads = metadata.leaves.map((leaf, index) => buildThread(metadata, leaf, index));
      if (!options.includeIncomplete) {
        for (const thread of threads) {
          thread.ignoredInProgressTurns = thread.turns.filter((turn) => !isTerminalTurn(turn)).length;
          thread.turns = thread.turns.filter(isTerminalTurn);
        }
      }
      return {
        summary: {
          ...summary,
          branches: metadata.leaves.length,
          status: threads.some((thread) => thread.ignoredInProgressTurns) ? "incomplete" : "complete",
        },
        threads,
        fingerprint: metadata.fingerprint,
      };
    } catch (error) {
      if (error instanceof Error && error.name === "ImporterError") throw error;
      throw sourceError(`Unable to load Claude conversation ${summary.id}`, error);
    }
  }
}
