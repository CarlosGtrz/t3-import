import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { basename, extname, join } from "node:path";
import type {
  CanonicalActivity,
  CanonicalMessage,
  CanonicalNotification,
  CanonicalOrderedItem,
  CanonicalThread,
  CanonicalTurn,
  CanonicalTerminalTurnStatus,
  CanonicalUsageSnapshot,
  SourceAttachment,
  TargetPaths,
} from "../core/types.js";
import type { ImportCheckpoint, ImportCheckpointV2 } from "../core/checkpoint.js";
import { turnSemanticHash } from "../core/checkpoint.js";
import { canonicalPath, deterministicUuid, isObject, sha256, stringValue, truncate } from "../core/util.js";
import type { ProviderSelection } from "./config.js";
import type { StoredLedgerRecord } from "./ledger.js";
import type { PlannedAsset } from "./importer.js";
import { targetMigration } from "./schema.js";

const MAX_TOOL_OUTPUT_CHARS = 120_000;
const MAX_WEB_FETCH_SNIPPET = 8_000;
const MAX_FAILURE_MSG_CHARS = 4_000;
const MAX_V2_ATTACHMENTS_PER_MESSAGE = 100;
const MAX_V2_MESSAGE_BYTES = 80 * 1024 * 1024;
const MAX_DIFF_LINES_FOR_LCS = 1_500;

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpeg",
  "image/jpg": ".jpeg",
  "image/gif": ".gif",
  "image/webp": ".webp",
};

const IMAGE_FILE_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg", ".ico", ".avif",
]);

export interface PlannedV2Event {
  eventId: string;
  aggregateKind: "project" | "thread";
  streamId: string;
  eventType: string;
  occurredAt: string;
  actorKind: "client" | "server" | "provider" | "user";
  payload: Record<string, unknown>;
  metadata: Record<string, unknown>;
}

export interface PlannedV2Project {
  projectId: string;
  title: string;
  workspaceRoot: string;
  defaultModelSelection: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface PlannedV2Thread {
  mode: "create" | "append";
  thread: CanonicalThread;
  threadId: string;
  projectId: string;
  provider: ProviderSelection;
  events: PlannedV2Event[];
  assets: PlannedAsset[];
  resumable: boolean;
  warnings: string[];
  alreadyImported: boolean;
  fingerprint: string;
  projectProjection?: PlannedV2Project;
  appThread: Record<string, unknown>;
  providerThread: Record<string, unknown>;
  runs: Record<string, unknown>[];
  runAttempts: Record<string, unknown>[];
  nodes: Record<string, unknown>[];
  providerTurns: Record<string, unknown>[];
  messages: Record<string, unknown>[];
  turnItems: Record<string, unknown>[];
  plans: Record<string, unknown>[];
  positions: Array<{ threadId: string; turnItemId: string; ordinal: number }>;
  existingAppThread?: Record<string, unknown>;
}

export interface PlannedV2Deletion {
  record: StoredLedgerRecord;
  event: PlannedV2Event;
  appThread: Record<string, unknown>;
  deletedAt: string;
}

function enc(part: string): string {
  return encodeURIComponent(part);
}

function makeProviderThreadId(driver: string, instanceId: string, nativeThreadId: string): string {
  return `provider-thread:provider:${enc(driver)}:provider-instance:${enc(instanceId)}:native-thread:${enc(nativeThreadId)}`;
}

function makeRunId(threadId: string, ordinal: number): string {
  return `run:thread:${threadId}:ordinal:${ordinal}`;
}

function makeRunAttemptId(runId: string, attempt = 1): string {
  return `run-attempt:run:${enc(runId)}:attempt:${attempt}`;
}

function makeRootNodeId(runId: string): string {
  return `node:run:${enc(runId)}:root`;
}

function makeProviderTurnId(driver: string, nativeTurnId: string): string {
  return `provider-turn:provider:${enc(driver)}:native-turn:${enc(nativeTurnId)}`;
}

function makeNodeFromNative(driver: string, nativeItemId: string): string {
  return `node:provider:${enc(driver)}:native-item:${enc(nativeItemId)}`;
}

function makeMsgFromNative(driver: string, nativeItemId: string): string {
  return `message:provider:${enc(driver)}:native-item:${enc(nativeItemId)}`;
}

function makeTurnItemFromNative(driver: string, nativeItemId: string): string {
  return `turn-item:provider:${enc(driver)}:native-item:${enc(nativeItemId)}`;
}

function makeUserTurnItemId(messageId: string): string {
  return `turn-item:message:${enc(messageId)}`;
}

function makePlanId(threadId: string, driver: string, runId: string, key: string): string {
  return `plan:thread:${threadId}:provider:${enc(driver)}:run:${enc(runId)}:${deterministicUuid(key)}`;
}

export function toSafeThreadAttachmentSegmentV2(threadId: string): string {
  const seg = threadId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^[-_]+|[-_]+$/gu, "")
    .slice(0, 80)
    .replace(/[-_]+$/gu, "");
  return seg === "pending" ? "_pending" : (seg || "thread");
}

export function createDeterministicAttachmentIdV2(threadId: string, stableKey: string): string {
  const seg = toSafeThreadAttachmentSegmentV2(threadId);
  const digest = createHash("sha256").update(JSON.stringify([threadId, stableKey])).digest("hex").slice(0, 32);
  return `${seg}-${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20)}`;
}

class MonoClock {
  private lastMs: number;

  constructor(startIso?: string) {
    this.lastMs = startIso ? MonoClock.parseMs(startIso) : 0;
  }

  private static parseMs(iso: string | undefined): number {
    if (!iso) return 0;
    const ms = Date.parse(iso);
    return Number.isNaN(ms) ? 0 : ms;
  }

  tick(iso?: string): string {
    let ms = MonoClock.parseMs(iso);
    if (ms < this.lastMs) ms = this.lastMs;
    else this.lastMs = ms;
    return new Date(ms).toISOString();
  }

  currentIso(): string {
    return new Date(this.lastMs).toISOString();
  }
}

function capText(text: string, limit = MAX_TOOL_OUTPUT_CHARS): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n\n... [truncated ${text.length - limit} chars]`;
}

function capJsonValue(value: unknown, limit = MAX_TOOL_OUTPUT_CHARS): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") return capText(value, limit);
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    serialized = String(value);
  }
  if (serialized.length <= limit) return value;
  return capText(serialized, limit);
}

function firstStringInput(input: unknown, keys: string[]): string | undefined {
  if (!isObject(input)) return undefined;
  for (const key of keys) {
    const value = stringValue(input[key]);
    if (value) return value;
  }
  return undefined;
}

function isImagePath(value: string | undefined): boolean {
  if (!value || value.length > 4096 || value.includes("\n") || value.includes("\r")) return false;
  return IMAGE_FILE_EXTS.has(extname(value.trim().toLowerCase()));
}

function formatSearchLabel(input: unknown): string | undefined {
  if (!isObject(input)) return undefined;
  const query = firstStringInput(input, ["pattern", "query"]);
  const glob = firstStringInput(input, ["glob"]);
  const target = firstStringInput(input, ["path", "target"]);
  if (query && target) return `Searched ${query} in ${target}`;
  if (glob && target) return `Searched files ${glob} in ${target}`;
  if (glob) return `Searched files ${glob}`;
  if (query) return `Searched ${query}`;
  if (target) return `Searched in ${target}`;
  return undefined;
}

function stripFileUrlPrefix(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.toLowerCase().startsWith("file://")) return trimmed;
  let rest = trimmed.slice(7);
  if (rest.startsWith("/") && /^\/[a-zA-Z]:/u.test(rest)) rest = rest.slice(1);
  try {
    return decodeURIComponent(rest);
  } catch {
    return rest;
  }
}

function formatDynamicToolTitle(toolName: string, input: unknown): string | null {
  const lower = toolName.toLowerCase();
  if (lower === "read" || lower === "view_image" || lower === "image_view") {
    const rawPath = firstStringInput(input, ["file_path", "path"]);
    return rawPath ? `Read ${stripFileUrlPrefix(rawPath)}` : null;
  }
  if (lower === "grep" || lower === "glob" || lower === "ls") {
    return formatSearchLabel(input) ?? null;
  }
  if (lower === "skill" && isObject(input)) {
    const skill = firstStringInput(input, ["skill"]);
    if (skill) return `Skill: ${skill}`;
  }
  if ((lower === "agent" || lower === "task" || lower === "spawn_agent") && isObject(input)) {
    const desc = firstStringInput(input, ["description", "task_name", "message", "prompt"]);
    if (desc) return `Subagent: ${desc.slice(0, 120)}`;
  }
  if ((lower === "sendmessage" || lower === "send_message") && isObject(input)) {
    const to = firstStringInput(input, ["to", "target"]);
    const summary = firstStringInput(input, ["summary"]);
    if (to && summary) return `Message to ${to}: ${summary.slice(0, 100)}`;
    if (to) return `Message to ${to}`;
  }
  if (lower === "askuserquestion" && isObject(input)) {
    const questions = input.questions;
    if (Array.isArray(questions) && questions.length > 0 && isObject(questions[0])) {
      const header = stringValue(questions[0].header) ?? stringValue(questions[0].question);
      if (header) return `Question: ${header.slice(0, 120)}`;
    }
  }
  if (lower === "monitor" && isObject(input)) {
    const desc = firstStringInput(input, ["description"]);
    if (desc) return `Monitor: ${desc.slice(0, 120)}`;
  }
  if (lower.startsWith("mcp:")) {
    return `MCP: ${toolName.slice(4)}`;
  }
  return null;
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/gu, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines.at(-1) === "") lines.pop();
  return lines;
}

function buildUnifiedDiff(oldText: string, newText: string, fromFile: string, toFile: string): { diffStr?: string; additions: number; deletions: number } {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  if (oldLines.length === 0 && newLines.length === 0) return { additions: 0, deletions: 0 };

  if (oldLines.length === 0) {
    const out = [`--- ${fromFile}`, `+++ ${toFile}`, `@@ -0,0 +1,${newLines.length} @@`, ...newLines.map((line) => `+${line}`)];
    return { diffStr: capText(out.join("\n")), additions: newLines.length, deletions: 0 };
  }
  if (newLines.length === 0) {
    const out = [`--- ${fromFile}`, `+++ ${toFile}`, `@@ -1,${oldLines.length} +0,0 @@`, ...oldLines.map((line) => `-${line}`)];
    return { diffStr: capText(out.join("\n")), additions: 0, deletions: oldLines.length };
  }

  // Fast prefix/suffix trim before diffing.
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix
    && suffix < newLines.length - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);
  if (midOld.length === 0 && midNew.length === 0) return { additions: 0, deletions: 0 };

  // Build edit operations for the differing middle region.
  const ops: Array<{ op: " " | "-" | "+"; line: string }> = [];
  const contextStart = Math.max(0, prefix - 3);
  for (let i = contextStart; i < prefix; i++) ops.push({ op: " ", line: oldLines[i]! });

  if (midOld.length * midNew.length <= MAX_DIFF_LINES_FOR_LCS * MAX_DIFF_LINES_FOR_LCS && midOld.length + midNew.length <= MAX_DIFF_LINES_FOR_LCS) {
    const m = midOld.length;
    const n = midNew.length;
    const width = n + 1;
    const dp = new Int32Array((m + 1) * width);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i * width + j] = midOld[i] === midNew[j]
          ? dp[(i + 1) * width + (j + 1)]! + 1
          : Math.max(dp[(i + 1) * width + j]!, dp[i * width + (j + 1)]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        ops.push({ op: " ", line: midOld[i]! });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
        ops.push({ op: "-", line: midOld[i]! });
        i += 1;
      } else {
        ops.push({ op: "+", line: midNew[j]! });
        j += 1;
      }
    }
    while (i < m) { ops.push({ op: "-", line: midOld[i]! }); i += 1; }
    while (j < n) { ops.push({ op: "+", line: midNew[j]! }); j += 1; }
  } else {
    for (const line of midOld) ops.push({ op: "-", line });
    for (const line of midNew) ops.push({ op: "+", line });
  }

  const suffixContext = Math.min(3, suffix);
  for (let i = 0; i < suffixContext; i++) {
    ops.push({ op: " ", line: oldLines[oldLines.length - suffix + i]! });
  }

  let additions = 0;
  let deletions = 0;
  let oldCount = 0;
  let newCount = 0;
  const body: string[] = [];
  for (const item of ops) {
    body.push(`${item.op}${item.line}`);
    if (item.op === "+") { additions += 1; newCount += 1; }
    else if (item.op === "-") { deletions += 1; oldCount += 1; }
    else { oldCount += 1; newCount += 1; }
  }
  const startLine = contextStart + 1;
  const linesOut = [
    `--- ${fromFile}`,
    `+++ ${toFile}`,
    `@@ -${startLine},${oldCount} +${startLine},${newCount} @@`,
    ...body,
  ];
  return { diffStr: capText(linesOut.join("\n")), additions, deletions };
}

function extractToolResultText(output: unknown, toolUseResult: unknown): string {
  let raw = "";
  if (typeof output === "string") {
    raw = output;
  } else if (Array.isArray(output)) {
    const parts: string[] = [];
    for (const entry of output) {
      if (isObject(entry) && entry.type === "text" && typeof entry.text === "string") {
        parts.push(entry.text);
      } else {
        try { parts.push(JSON.stringify(entry)); } catch { parts.push(String(entry)); }
      }
    }
    raw = parts.join("\n");
  } else if (output !== null && output !== undefined) {
    try { raw = JSON.stringify(output); } catch { raw = String(output); }
  }

  if (isObject(toolUseResult)) {
    const stdout = typeof toolUseResult.stdout === "string" ? toolUseResult.stdout : undefined;
    const stderr = typeof toolUseResult.stderr === "string" ? toolUseResult.stderr : undefined;
    if (stdout !== undefined || stderr !== undefined) {
      const out = stdout && stdout.trim() ? stdout : "";
      const err = stderr && stderr.trim() ? stderr : "";
      const combined = out && err && !out.endsWith("\n") ? `${out}\n${err}` : `${out}${err}`;
      if (combined) return capText(combined);
    }
  }
  return capText(raw);
}

function formatFileChange(toolName: string, input: unknown, output: unknown, toolUseResult: unknown): Record<string, unknown> {
  const fileName = firstStringInput(input, ["file_path", "notebook_path", "path", "filename", "fileName"])
    ?? (isObject(toolUseResult) ? stringValue(toolUseResult.filePath) : undefined)
    ?? `${toolName} result`;
  let diffStr: string | undefined;
  let additions = 0;
  let deletions = 0;

  if (isObject(toolUseResult)) {
    const fp = stringValue(toolUseResult.filePath) ?? fileName;
    const sp = toolUseResult.structuredPatch;
    if (Array.isArray(sp) && sp.length > 0) {
      const linesOut = [`--- ${fp}`, `+++ ${fp}`];
      for (const hunk of sp) {
        if (!isObject(hunk)) continue;
        const oldStart = typeof hunk.oldStart === "number" ? hunk.oldStart : 1;
        const oldLines = typeof hunk.oldLines === "number" ? hunk.oldLines : 0;
        const newStart = typeof hunk.newStart === "number" ? hunk.newStart : 1;
        const newLines = typeof hunk.newLines === "number" ? hunk.newLines : 0;
        linesOut.push(`@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`);
        if (Array.isArray(hunk.lines)) {
          for (const line of hunk.lines) {
            if (typeof line !== "string") continue;
            linesOut.push(line);
            if (line.startsWith("+")) additions += 1;
            else if (line.startsWith("-")) deletions += 1;
          }
        }
      }
      diffStr = capText(linesOut.join("\n"));
    } else if (toolUseResult.type === "create" && typeof toolUseResult.content === "string") {
      const computed = buildUnifiedDiff("", toolUseResult.content, "/dev/null", fp);
      diffStr = computed.diffStr;
      additions = computed.additions;
      deletions = computed.deletions;
    } else if (typeof toolUseResult.unified_diff === "string" && toolUseResult.unified_diff.trim()) {
      const rawDiff = toolUseResult.unified_diff;
      const lines = splitLines(rawDiff);
      const hasHeaders = lines[0]?.startsWith("--- ");
      diffStr = capText(hasHeaders ? rawDiff : `--- ${fp}\n+++ ${fp}\n${rawDiff}`);
      for (const line of lines) {
        if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
        else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
      }
    } else if (toolUseResult.type === "add" && typeof toolUseResult.content === "string") {
      const computed = buildUnifiedDiff("", toolUseResult.content, "/dev/null", fp);
      diffStr = computed.diffStr;
      additions = computed.additions;
      deletions = computed.deletions;
    } else if (toolUseResult.type === "delete" && typeof toolUseResult.content === "string") {
      const computed = buildUnifiedDiff(toolUseResult.content, "", fp, "/dev/null");
      diffStr = computed.diffStr;
      additions = computed.additions;
      deletions = computed.deletions;
    }
  }

  if (!diffStr && typeof input === "string" && input.trim()) {
    diffStr = capText(input.trim());
    for (const line of splitLines(input)) {
      if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
      else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
    }
  }

  if (!diffStr && isObject(input)) {
    const oldStr = typeof input.old_string === "string" ? input.old_string : undefined;
    const newStr = typeof input.new_string === "string" ? input.new_string : undefined;
    const contentStr = typeof input.content === "string" ? input.content : undefined;
    const patchStr = typeof input.patch === "string" ? input.patch : undefined;
    if (oldStr !== undefined && newStr !== undefined) {
      const computed = buildUnifiedDiff(oldStr, newStr, fileName, fileName);
      diffStr = computed.diffStr;
      additions = computed.additions;
      deletions = computed.deletions;
    } else if (contentStr !== undefined) {
      const computed = buildUnifiedDiff("", contentStr, "/dev/null", fileName);
      diffStr = computed.diffStr;
      additions = computed.additions;
      deletions = computed.deletions;
    } else if (patchStr) {
      diffStr = capText(patchStr);
      for (const line of splitLines(patchStr)) {
        if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
        else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
      }
    }
  }

  if (!diffStr) {
    const fallback = extractToolResultText(output, toolUseResult);
    if (fallback) diffStr = fallback;
  }

  return {
    type: "file_change",
    fileName,
    ...(diffStr ? { diffStr } : {}),
    ...(additions || deletions || diffStr ? { additions, deletions } : {}),
  };
}

function formatCommandExecution(toolName: string, input: unknown, output: unknown, toolUseResult: unknown, failed: boolean): Record<string, unknown> {
  let command: string | undefined;
  if (typeof input === "string" && input.trim()) {
    command = capText(input.trim(), 16_000);
  } else if (isObject(input)) {
    command = firstStringInput(input, ["command", "cmd", "script"]);
    if (!command && Array.isArray(input.command)) {
      command = input.command.filter((part): part is string => typeof part === "string").join(" ").trim() || undefined;
    }
  }
  command ??= `${toolName}: ${capText(JSON.stringify(input ?? {}), 4_000)}`;
  const outText = extractToolResultText(output, toolUseResult);
  const res: Record<string, unknown> = {
    type: "command_execution",
    input: command,
  };
  if (outText) res.output = outText;
  const explicitExitCode = isObject(toolUseResult) && typeof toolUseResult.exitCode === "number" && Number.isInteger(toolUseResult.exitCode)
    ? toolUseResult.exitCode
    : undefined;
  if (explicitExitCode !== undefined) {
    res.exitCode = explicitExitCode;
    if (explicitExitCode !== 0) res.outputIndicatesFailure = true;
  } else if (failed) {
    const match = /^Exit code\s+(\d+)/u.exec(outText.trim());
    if (match?.[1]) res.exitCode = Number(match[1]);
    res.outputIndicatesFailure = true;
  }
  return res;
}

function formatWebSearch(toolName: string, input: unknown, output: unknown, toolUseResult: unknown): Record<string, unknown> {
  const patterns: string[] = [];
  const primary = firstStringInput(input, ["query", "url", "pattern"]);
  if (primary) patterns.push(primary);
  else if (isObject(toolUseResult)) {
    const q = stringValue(toolUseResult.query);
    if (q) patterns.push(q);
  }

  const results: Array<Record<string, unknown>> = [];
  if (isObject(toolUseResult) && Array.isArray(toolUseResult.results)) {
    for (const entry of toolUseResult.results) {
      if (isObject(entry) && Array.isArray(entry.content)) {
        for (const item of entry.content) {
          if (!isObject(item)) continue;
          const record: Record<string, unknown> = {};
          if (typeof item.title === "string") record.title = item.title;
          const url = stringValue(item.url);
          if (url) record.url = url;
          if (Object.keys(record).length > 0) results.push(record);
        }
      } else if (isObject(entry)) {
        const record: Record<string, unknown> = {};
        if (typeof entry.title === "string") record.title = entry.title;
        const url = stringValue(entry.url);
        if (url) record.url = url;
        if (Object.keys(record).length > 0) results.push(record);
      }
    }
  }

  if (results.length === 0 && toolName.toLowerCase() === "webfetch") {
    const outText = extractToolResultText(output, toolUseResult).trim();
    if (outText) {
      const record: Record<string, unknown> = { snippet: outText.slice(0, MAX_WEB_FETCH_SNIPPET) };
      const url = firstStringInput(input, ["url"]);
      if (url) record.url = url;
      results.push(record);
    }
  }

  return {
    type: "web_search",
    ...(patterns.length > 0 ? { patterns } : {}),
    ...(results.length > 0 ? { results } : {}),
  };
}

function formatDynamicTool(toolName: string, input: unknown, output: unknown, toolUseResult: unknown): Record<string, unknown> {
  let outVal: unknown;
  if (toolUseResult !== undefined && !(isObject(toolUseResult) && "originalFile" in toolUseResult)) {
    if (isObject(toolUseResult) && isObject(toolUseResult.file)) {
      const content = typeof toolUseResult.file.content === "string"
        ? toolUseResult.file.content
        : extractToolResultText(output, undefined);
      outVal = capText(content);
    } else {
      outVal = capJsonValue(toolUseResult);
    }
  } else if (output !== undefined) {
    outVal = capJsonValue(output);
  }

  const res: Record<string, unknown> = {
    type: "dynamic_tool",
    toolName: toolName || "tool",
    input: input ?? {},
  };
  const lowerTool = toolName.toLowerCase();
  if (lowerTool === "read" || lowerTool === "view_image" || lowerTool === "image_view") {
    const readPath = firstStringInput(input, ["file_path", "path"]);
    const cleaned = readPath ? stripFileUrlPrefix(readPath) : undefined;
    if (isImagePath(cleaned)) res.viewedImagePath = cleaned!;
  }
  if (outVal !== undefined) res.output = outVal;
  return res;
}

function formatSpecificTool(toolName: string, input: unknown, output: unknown, toolUseResult: unknown, failed: boolean): Record<string, unknown> {
  const lower = toolName.toLowerCase();
  if (
    lower === "bash"
    || lower === "powershell"
    || lower === "shell_command"
    || lower === "exec_command"
    || lower === "exec"
    || lower === "shell"
    || lower === "command"
    || lower === "local_shell_call"
  ) {
    return formatCommandExecution(toolName, input, output, toolUseResult, failed);
  }
  if (
    lower === "edit"
    || lower === "multiedit"
    || lower === "write"
    || lower === "notebookedit"
    || lower === "apply_patch"
    || lower === "file_change"
  ) {
    return formatFileChange(toolName, input, output, toolUseResult);
  }
  if (lower === "websearch" || lower === "webfetch" || lower === "web_search") {
    return formatWebSearch(toolName, input, output, toolUseResult);
  }
  return formatDynamicTool(toolName, input, output, toolUseResult);
}

function v2ModelSelection(provider: ProviderSelection, modelOverride?: string): Record<string, unknown> {
  return {
    instanceId: provider.instanceId,
    model: modelOverride ?? provider.model,
    ...(provider.options.length > 0 ? { options: provider.options } : {}),
  };
}

function attachmentFileName(name: string, ext: string): string {
  const clean = basename(name).replace(/[\u0000-\u001f]/gu, "").slice(0, 240) || "image";
  return extname(clean) ? clean : `${clean}${ext}`;
}

function planMessageAttachmentsV2(
  message: CanonicalMessage,
  threadId: string,
  paths: TargetPaths,
  warnings: string[],
  imageCounter: { value: number },
): { descriptors: PlannedAsset["descriptor"][]; assets: PlannedAsset[]; text: string } {
  const descriptors: PlannedAsset["descriptor"][] = [];
  const assets: PlannedAsset[] = [];
  const notes: string[] = [];
  let totalBytes = 0;

  for (const attachment of message.attachments.slice(0, MAX_V2_ATTACHMENTS_PER_MESSAGE)) {
    const normalizedMime = attachment.mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
    const extension = IMAGE_EXTENSIONS[normalizedMime];
    if (!extension || attachment.remoteUrl) {
      const reason = attachment.remoteUrl ? "remote images are not downloaded" : `unsupported MIME type ${attachment.mimeType}`;
      warnings.push(`Skipped ${attachment.name}: ${reason}.`);
      notes.push(`[Attachment not imported: ${attachment.remoteUrl ?? attachment.name}]`);
      continue;
    }
    if (totalBytes + attachment.sizeBytes > MAX_V2_MESSAGE_BYTES) {
      warnings.push(`Skipped ${attachment.name}: message attachments exceed 80 MiB total limit.`);
      notes.push(`[Attachment not imported: ${attachment.name}]`);
      continue;
    }
    totalBytes += attachment.sizeBytes;
    const stableKey = attachment.data
      ? `${attachment.sourceId}:${createHash("sha256").update(attachment.data).digest("hex")}`
      : attachment.sourceId;
    const id = createDeterministicAttachmentIdV2(threadId, stableKey);
    imageCounter.value += 1;
    const name = attachment.name.startsWith("image-")
      ? `image-${imageCounter.value}${extension}`
      : attachmentFileName(attachment.name, extension);
    const descriptor = {
      type: "image" as const,
      id,
      name,
      mimeType: normalizedMime === "image/jpg" ? "image/jpeg" : normalizedMime,
      sizeBytes: attachment.sizeBytes,
    };
    descriptors.push(descriptor);
    assets.push({
      descriptor,
      ...(attachment.data ? { data: attachment.data } : {}),
      ...(attachment.path ? { sourcePath: attachment.path } : {}),
      finalPath: join(paths.attachmentsDir, `${id}${extension}`),
    });
  }
  if (message.attachments.length > MAX_V2_ATTACHMENTS_PER_MESSAGE) {
    warnings.push(`Message ${message.sourceId} has more than ${MAX_V2_ATTACHMENTS_PER_MESSAGE} images; extras were skipped.`);
  }
  return { descriptors, assets, text: [message.text, ...notes].filter(Boolean).join("\n\n") };
}

function synthesizeOrderedItems(turn: CanonicalTurn): CanonicalOrderedItem[] {
  if (turn.orderedItems && turn.orderedItems.length > 0) return turn.orderedItems;
  const entries: Array<{ timestamp: string; sourceId: string; item: CanonicalOrderedItem }> = [];
  for (const msg of turn.assistant) {
    entries.push({
      timestamp: msg.timestamp,
      sourceId: msg.sourceId,
      item: { kind: "assistant_message", sourceId: msg.sourceId, timestamp: msg.timestamp, text: msg.text },
    });
  }
  for (const plan of turn.plans) {
    entries.push({
      timestamp: plan.timestamp,
      sourceId: plan.sourceId,
      item: { kind: "proposed_plan", sourceId: plan.sourceId, timestamp: plan.timestamp, markdown: plan.markdown },
    });
  }
  for (const act of turn.activities) {
    if (act.kind === "context-window.updated" || act.kind === "task.started" || act.kind === "task.updated" || act.kind === "turn.interrupted") {
      continue;
    }
    if (act.kind === "reasoning.summary") {
      const detail = stringValue(act.payload.detail);
      if (detail) {
        entries.push({ timestamp: act.timestamp, sourceId: act.sourceId, item: { kind: "reasoning", sourceId: act.sourceId, timestamp: act.timestamp, text: detail } });
      }
    } else if (act.kind === "turn.plan.updated") {
      const rawPlan = Array.isArray(act.payload.plan) ? act.payload.plan : [];
      const steps = rawPlan.flatMap((entry, idx) => {
        if (!isObject(entry)) return [];
        const text = stringValue(entry.step);
        if (!text) return [];
        const rawStatus = stringValue(entry.status);
        const status: "pending" | "running" | "completed" = rawStatus === "completed" ? "completed" : rawStatus === "inProgress" ? "running" : "pending";
        return [{ id: `${act.sourceId}:step:${idx}`, text, status }];
      });
      if (steps.length > 0) {
        const explanation = stringValue(act.payload.explanation);
        entries.push({
          timestamp: act.timestamp,
          sourceId: act.sourceId,
          item: { kind: "todo_list", sourceId: act.sourceId, timestamp: act.timestamp, ...(explanation ? { explanation } : {}), steps },
        });
      }
    } else if (act.kind === "context-compaction") {
      entries.push({ timestamp: act.timestamp, sourceId: act.sourceId, item: { kind: "compaction", sourceId: act.sourceId, timestamp: act.timestamp } });
    } else if (act.kind === "tool.completed") {
      const data = isObject(act.payload.data) && isObject(act.payload.data.item) ? act.payload.data.item : {};
      const toolName = stringValue(data.name) ?? stringValue(act.payload.title) ?? act.summary ?? "tool";
      const input = data.input ?? {};
      const output = data.output ?? act.payload.detail;
      const failed = act.payload.status === "failed" || act.tone === "error";
      entries.push({
        timestamp: act.timestamp,
        sourceId: act.sourceId,
        item: {
          kind: "tool_call",
          sourceId: act.sourceId,
          startedAt: act.timestamp,
          completedAt: act.timestamp,
          toolName,
          input,
          ...(output !== undefined ? { output } : {}),
          failed,
        },
      });
    } else if (act.kind === "provider.error" || act.kind === "turn.failed") {
      const detail = stringValue(act.payload.detail) ?? act.summary ?? "Provider error";
      entries.push({
        timestamp: act.timestamp,
        sourceId: act.sourceId,
        item: {
          kind: "error",
          sourceId: act.sourceId,
          timestamp: act.timestamp,
          message: detail,
          errorClass: "provider_error",
          status: act.kind === "turn.failed" ? "failed" : "completed",
        },
      });
    }
  }
  entries.sort((a, b) => a.timestamp.localeCompare(b.timestamp) || a.sourceId.localeCompare(b.sourceId));
  return entries.map((entry) => entry.item);
}

function usageSnapshotFromTurn(turn: CanonicalTurn, fallbackAt: string): CanonicalUsageSnapshot | undefined {
  if (turn.usage) return turn.usage;
  for (const act of [...turn.activities].reverse()) {
    if (act.kind !== "context-window.updated") continue;
    const usedTokens = typeof act.payload.usedTokens === "number" ? Math.floor(act.payload.usedTokens) : 0;
    if (usedTokens <= 0) continue;
    const maxTokens = typeof act.payload.maxTokens === "number" ? Math.floor(act.payload.maxTokens) : undefined;
    const inputTokens = typeof act.payload.inputTokens === "number" ? Math.floor(act.payload.inputTokens) : undefined;
    const cachedInputTokens = typeof act.payload.cachedInputTokens === "number" ? Math.floor(act.payload.cachedInputTokens) : undefined;
    const outputTokens = typeof act.payload.outputTokens === "number" ? Math.floor(act.payload.outputTokens) : undefined;
    const reasoningOutputTokens = typeof act.payload.reasoningOutputTokens === "number" ? Math.floor(act.payload.reasoningOutputTokens) : undefined;
    return {
      usedTokens,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
      updatedAt: act.timestamp || fallbackAt,
    };
  }
  return undefined;
}

function toV2TokenUsage(snapshot: CanonicalUsageSnapshot, completedAt: string): Record<string, unknown> {
  return {
    usedTokens: snapshot.usedTokens,
    ...(typeof snapshot.maxTokens === "number" ? { maxTokens: snapshot.maxTokens } : {}),
    ...(snapshot.inputTokens !== undefined ? { inputTokens: snapshot.inputTokens } : {}),
    ...(snapshot.cachedInputTokens !== undefined ? { cachedInputTokens: snapshot.cachedInputTokens } : {}),
    ...(snapshot.outputTokens !== undefined ? { outputTokens: snapshot.outputTokens } : {}),
    ...(snapshot.reasoningOutputTokens !== undefined ? { reasoningOutputTokens: snapshot.reasoningOutputTokens } : {}),
    updatedAt: completedAt,
  };
}

function mapTurnStatusToV2(status: CanonicalTurn["status"]): "completed" | "interrupted" | "failed" {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  return "interrupted";
}

export interface PlanThreadV2Options {
  thread: CanonicalThread;
  threadId: string;
  projectId: string;
  paths: TargetPaths;
  provider: ProviderSelection;
  seed: string;
  createProject: boolean;
  resumable: boolean;
  fingerprint: string;
  runOrdinalOffset?: number;
  mode?: "create" | "append";
  threadCreatedMetadata?: Record<string, unknown>;
  isReplacement?: boolean;
  existingAppThread?: Record<string, unknown>;
  existingProviderThread?: Record<string, unknown>;
  clockStartIso?: string;
}

export function planThreadV2(opts: PlanThreadV2Options): PlannedV2Thread {
  const {
    thread,
    threadId,
    projectId,
    paths,
    provider,
    seed,
    createProject,
    resumable,
    fingerprint,
    runOrdinalOffset = 0,
    mode = "create",
    threadCreatedMetadata = {},
    isReplacement = false,
    existingAppThread,
    existingProviderThread,
    clockStartIso,
  } = opts;

  const driver = provider.adapterKey;
  const instanceId = provider.instanceId;
  const warnings = [...thread.warnings, ...(provider.warning ? [provider.warning] : [])];
  if (thread.turns.some((turn) => turn.status === "inProgress")) {
    warnings.push("Included an active provider snapshot as an interrupted historical turn; it will not be treated as pending in T3.");
  }

  const nativeThreadKey = thread.currentBranch
    ? thread.sourceSessionId
    : `${thread.sourceSessionId}:branch:${thread.leafId ?? threadId}`;
  const providerThreadId = stringValue(existingProviderThread?.id)
    ?? makeProviderThreadId(driver, instanceId, nativeThreadKey);
  const scopePrefix = isReplacement || !thread.currentBranch ? `${threadId}:` : "";

  const clock = new MonoClock(clockStartIso ?? thread.createdAt);
  const events: PlannedV2Event[] = [];
  const assets: PlannedAsset[] = [];
  const runs: Record<string, unknown>[] = [];
  const runAttempts: Record<string, unknown>[] = [];
  const nodes: Record<string, unknown>[] = [];
  const providerTurns: Record<string, unknown>[] = [];
  const messages: Record<string, unknown>[] = [];
  const turnItems: Record<string, unknown>[] = [];
  const plans: Record<string, unknown>[] = [];
  const positions: Array<{ threadId: string; turnItemId: string; ordinal: number }> = [];

  const usedNodeIds = new Set<string>();
  const usedMsgIds = new Set<string>();
  const usedTurnItemIds = new Set<string>();
  const usedProviderTurnIds = new Set<string>();
  const uniqueId = (base: string, set: Set<string>): string => {
    if (!set.has(base)) {
      set.add(base);
      return base;
    }
    let counter = 2;
    while (set.has(`${base}:${counter}`)) counter += 1;
    const next = `${base}:${counter}`;
    set.add(next);
    return next;
  };

  let eventCounter = 0;
  const emitEvent = (
    eventType: string,
    payload: Record<string, unknown>,
    occurredAt: string,
    actorKind: PlannedV2Event["actorKind"],
    extra: {
      aggregateKind?: "project" | "thread";
      streamId?: string;
      eventId?: string;
      runId?: string;
      nodeId?: string;
      includeDriver?: boolean;
      extraMeta?: Record<string, unknown>;
    } = {},
  ) => {
    eventCounter += 1;
    const agg = extra.aggregateKind ?? "thread";
    const stream = extra.streamId ?? threadId;
    const eventId = extra.eventId
      ?? deterministicUuid(`t3-import:v2:event:${seed}:${runOrdinalOffset}:${eventCounter}:${eventType}`);
    const metadata: Record<string, unknown> = agg === "thread"
      ? {
          providerInstanceId: instanceId,
          ...(extra.includeDriver ? { driver } : {}),
          ...(extra.runId ? { runId: extra.runId } : {}),
          ...(extra.nodeId ? { nodeId: extra.nodeId } : {}),
          ...(extra.extraMeta ?? {}),
        }
      : { ...(extra.extraMeta ?? {}) };
    events.push({ eventId, aggregateKind: agg, streamId: stream, eventType, occurredAt, actorKind, payload, metadata });
  };

  let projectProjection: PlannedV2Project | undefined;
  const selection = v2ModelSelection(provider);
  if (createProject) {
    const projectCreatedAt = clock.tick(thread.createdAt);
    const projectPayload = {
      projectId,
      title: basename(thread.workspace),
      workspaceRoot: thread.workspace,
      defaultModelSelection: selection,
      faviconPath: null,
      projectIcon: null,
      scripts: [],
      createdAt: projectCreatedAt,
      updatedAt: projectCreatedAt,
    };
    emitEvent("project.created", projectPayload, projectCreatedAt, "client", {
      aggregateKind: "project",
      streamId: projectId,
      eventId: deterministicUuid(`t3-import:event:project:${canonicalPath(thread.workspace)}:project.created`),
    });
    projectProjection = {
      projectId,
      title: basename(thread.workspace),
      workspaceRoot: thread.workspace,
      defaultModelSelection: selection,
      createdAt: projectCreatedAt,
      updatedAt: projectCreatedAt,
    };
  }

  const firstOcc = mode === "create"
    ? clock.tick(thread.createdAt)
    : (stringValue(existingAppThread?.createdAt) ?? clock.tick(thread.createdAt));

  const baseAppThread: Record<string, unknown> = existingAppThread
    ? { ...existingAppThread }
    : {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId,
        title: thread.title,
        providerInstanceId: instanceId,
        modelSelection: selection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: thread.gitBranch ?? null,
        worktreePath: null,
        pullRequests: [],
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: firstOcc,
        updatedAt: firstOcc,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        lastVisitedAt: firstOcc,
        titleRenamed: true,
        deletedAt: null,
      };

  if (mode === "create") {
    emitEvent("thread.created", baseAppThread, firstOcc, "server", {
      eventId: deterministicUuid(`t3-import:event:${seed}:thread.created`),
      extraMeta: threadCreatedMetadata,
    });
  }

  let activeModel = provider.model;
  let lastUsage: Record<string, unknown> | null = isObject(existingProviderThread?.contextUsage)
    ? (existingProviderThread.contextUsage as Record<string, unknown>)
    : null;
  const imageCounter = { value: 0 };
  let lastRunOrdinal = runOrdinalOffset;

  for (const [turnIndex, turn] of thread.turns.entries()) {
    const runOrdinal = runOrdinalOffset + turnIndex + 1;
    lastRunOrdinal = runOrdinal;
    const occStart = clock.tick(turn.startedAt || turn.user.timestamp);
    const runId = makeRunId(threadId, runOrdinal);
    const attemptId = makeRunAttemptId(runId, 1);
    const rootNodeId = makeRootNodeId(runId);
    const providerTurnId = uniqueId(makeProviderTurnId(driver, `${scopePrefix}${turn.id}`), usedProviderTurnIds);
    const turnModel = turn.model ?? activeModel;
    if (turn.model) activeModel = turn.model;
    const turnModelSelection = v2ModelSelection(provider, turnModel);

    let itemIndex = 0;
    const nextOrdinal = (): number => {
      itemIndex += 1;
      return runOrdinal * 1_000_000 + itemIndex;
    };

    const isNotificationTurn = turn.triggerKind === "notification" && Boolean(turn.notification);
    let userMsgId: string;
    let triggerMsgPayload: Record<string, unknown>;
    let triggerTurnItem: Record<string, unknown>;

    if (isNotificationTurn && turn.notification) {
      userMsgId = uniqueId(`message:thread:${threadId}:ordinal:${runOrdinal}:${enc(turn.id)}`, usedMsgIds);
      const tiId = uniqueId(makeUserTurnItemId(userMsgId), usedTurnItemIds);
      const tiOrd = nextOrdinal();
      const notif: Record<string, unknown> = {
        source: turn.notification.source,
        outcome: turn.notification.outcome,
        summary: turn.notification.summary,
        ...(turn.notification.detail ? { detail: turn.notification.detail } : {}),
      };
      triggerMsgPayload = {
        notification: notif,
        createdBy: "agent",
        creationSource: "provider",
        id: userMsgId,
        threadId,
        runId,
        nodeId: rootNodeId,
        role: "user",
        text: turn.user.text,
        attachments: [],
        streaming: false,
        createdAt: occStart,
        updatedAt: occStart,
      };
      triggerTurnItem = {
        id: tiId,
        threadId,
        runId,
        nodeId: rootNodeId,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: tiOrd,
        status: "completed",
        title: null,
        startedAt: occStart,
        completedAt: occStart,
        updatedAt: occStart,
        type: "notification",
        source: turn.notification.source,
        outcome: turn.notification.outcome,
        summary: turn.notification.summary,
        ...(turn.notification.detail ? { detail: turn.notification.detail } : {}),
      };
    } else {
      const attachmentPlan = planMessageAttachmentsV2(turn.user, threadId, paths, warnings, imageCounter);
      assets.push(...attachmentPlan.assets);
      const rawMsgId = scopePrefix
        ? `message:thread:${threadId}:ordinal:${runOrdinal}:${enc(turn.user.sourceId)}`
        : turn.user.sourceId;
      userMsgId = uniqueId(rawMsgId, usedMsgIds);
      const tiId = uniqueId(makeUserTurnItemId(userMsgId), usedTurnItemIds);
      const tiOrd = nextOrdinal();
      triggerMsgPayload = {
        createdBy: "user",
        creationSource: "web",
        id: userMsgId,
        threadId,
        runId,
        nodeId: rootNodeId,
        role: "user",
        text: attachmentPlan.text,
        attachments: attachmentPlan.descriptors,
        streaming: false,
        createdAt: occStart,
        updatedAt: occStart,
      };
      triggerTurnItem = {
        id: tiId,
        threadId,
        runId,
        nodeId: rootNodeId,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: tiOrd,
        status: "completed",
        title: null,
        startedAt: occStart,
        completedAt: occStart,
        updatedAt: occStart,
        createdBy: "user",
        creationSource: "web",
        type: "user_message",
        messageId: userMsgId,
        inputIntent: "turn_start",
        text: attachmentPlan.text,
        attachments: attachmentPlan.descriptors,
      };
    }

    const runPayload: Record<string, unknown> = {
      id: runId,
      threadId,
      ordinal: runOrdinal,
      providerInstanceId: instanceId,
      modelSelection: turnModelSelection,
      providerThreadId,
      userMessageId: userMsgId,
      rootNodeId,
      activeAttemptId: attemptId,
      status: "running",
      queuePosition: null,
      requestedAt: occStart,
      startedAt: occStart,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    const attemptPayload: Record<string, unknown> = {
      id: attemptId,
      ...(resumable ? { nativeThreadId: thread.sourceSessionId } : {}),
      runId,
      attemptOrdinal: 1,
      rootNodeId,
      providerInstanceId: instanceId,
      providerThreadId,
      providerTurnId,
      reason: "initial",
      status: "running",
      startedAt: occStart,
      completedAt: null,
      startedModes: { runtimeMode: "full-access", interactionMode: "default" },
    };
    const rootNodePayload: Record<string, unknown> = {
      id: rootNodeId,
      threadId,
      runId,
      parentNodeId: null,
      rootNodeId,
      kind: "root_turn",
      status: "running",
      countsForRun: true,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: occStart,
      completedAt: null,
    };
    const providerTurnPayload: Record<string, unknown> = {
      id: providerTurnId,
      providerThreadId,
      nodeId: rootNodeId,
      runAttemptId: attemptId,
      nativeTurnRef: { driver, nativeId: turn.id, strength: thread.source === "codex" ? "strong" : "weak" },
      ordinal: runOrdinal,
      status: "running",
      startedAt: occStart,
      completedAt: null,
      model: turnModel,
    };

    emitEvent("run.created", runPayload, occStart, "server", { runId });
    emitEvent("run-attempt.created", attemptPayload, occStart, "server", { runId });
    emitEvent("node.updated", rootNodePayload, occStart, "server", { runId, nodeId: rootNodeId, includeDriver: true });
    emitEvent("provider-turn.updated", providerTurnPayload, occStart, "provider", { runId, nodeId: rootNodeId, includeDriver: true });
    emitEvent("message.updated", triggerMsgPayload, occStart, isNotificationTurn ? "server" : "user", { runId, nodeId: rootNodeId, includeDriver: true });
    emitEvent("turn-item.updated", triggerTurnItem, occStart, isNotificationTurn ? "server" : "user", { runId, nodeId: rootNodeId, includeDriver: true });

    messages.push(triggerMsgPayload);
    turnItems.push(triggerTurnItem);
    positions.push({ threadId, turnItemId: String(triggerTurnItem.id), ordinal: Number(triggerTurnItem.ordinal) });

    // Coalesced follow-up notifications before assistant responded
    if (turn.additionalNotifications) {
      for (const extra of turn.additionalNotifications) {
        const occExtra = clock.tick(extra.timestamp);
        const extraMsgId = uniqueId(`message:thread:${threadId}:ordinal:${runOrdinal}:${enc(extra.sourceId)}`, usedMsgIds);
        const extraTiId = uniqueId(makeUserTurnItemId(extraMsgId), usedTurnItemIds);
        const extraOrd = nextOrdinal();
        const notif: Record<string, unknown> = {
          source: extra.notification.source,
          outcome: extra.notification.outcome,
          summary: extra.notification.summary,
          ...(extra.notification.detail ? { detail: extra.notification.detail } : {}),
        };
        const extraMsg: Record<string, unknown> = {
          notification: notif,
          createdBy: "agent",
          creationSource: "provider",
          id: extraMsgId,
          threadId,
          runId,
          nodeId: rootNodeId,
          role: "user",
          text: extra.text,
          attachments: [],
          streaming: false,
          createdAt: occExtra,
          updatedAt: occExtra,
        };
        const extraTi: Record<string, unknown> = {
          id: extraTiId,
          threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: extraOrd,
          status: "completed",
          title: null,
          startedAt: occExtra,
          completedAt: occExtra,
          updatedAt: occExtra,
          type: "notification",
          source: extra.notification.source,
          outcome: extra.notification.outcome,
          summary: extra.notification.summary,
          ...(extra.notification.detail ? { detail: extra.notification.detail } : {}),
        };
        emitEvent("message.updated", extraMsg, occExtra, "server", { runId, nodeId: rootNodeId, includeDriver: true });
        emitEvent("turn-item.updated", extraTi, occExtra, "server", { runId, nodeId: rootNodeId, includeDriver: true });
        messages.push(extraMsg);
        turnItems.push(extraTi);
        positions.push({ threadId, turnItemId: extraTiId, ordinal: extraOrd });
      }
    }

    // Historical branch notice on first run
    if (mode === "create" && !thread.currentBranch && turnIndex === 0 && warnings[0]) {
      const noticeTiId = uniqueId(makeTurnItemFromNative(driver, `${scopePrefix}historical-branch`), usedTurnItemIds);
      const noticeOrd = nextOrdinal();
      const noticeTi: Record<string, unknown> = {
        id: noticeTiId,
        threadId,
        runId,
        nodeId: rootNodeId,
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: noticeOrd,
        status: "completed",
        title: "Historical Claude branch",
        startedAt: occStart,
        completedAt: occStart,
        updatedAt: occStart,
        type: "system_notice",
        message: warnings[0],
        level: "info",
      };
      emitEvent("turn-item.updated", noticeTi, occStart, "server", { runId, nodeId: rootNodeId, includeDriver: true });
      turnItems.push(noticeTi);
      positions.push({ threadId, turnItemId: noticeTiId, ordinal: noticeOrd });
    }

    const ordered = synthesizeOrderedItems(turn);
    let lastAssistantItem: Record<string, unknown> | undefined;

    for (const item of ordered) {
      if (item.kind === "reasoning") {
        const occ = clock.tick(item.timestamp);
        const scopedKey = `${scopePrefix}${item.sourceId}`;
        const nodeId = uniqueId(makeNodeFromNative(driver, scopedKey), usedNodeIds);
        const tiId = uniqueId(makeTurnItemFromNative(driver, scopedKey), usedTurnItemIds);
        const nativeRef = { driver, nativeId: item.sourceId, strength: "strong" };
        const tiOrd = nextOrdinal();
        const nd: Record<string, unknown> = {
          id: nodeId, threadId, runId, parentNodeId: rootNodeId, rootNodeId,
          kind: "reasoning", status: "completed", countsForRun: false,
          providerThreadId, providerTurnId, nativeItemRef: nativeRef,
          runtimeRequestId: null, checkpointScopeId: null, startedAt: occ, completedAt: occ,
        };
        const ti: Record<string, unknown> = {
          id: tiId, threadId, runId, nodeId, providerThreadId, providerTurnId,
          nativeItemRef: nativeRef, parentItemId: null, ordinal: tiOrd,
          status: "completed", title: "Thinking", startedAt: occ, completedAt: occ, updatedAt: occ,
          type: "reasoning", text: item.text, streaming: false,
        };
        nodes.push(nd);
        turnItems.push(ti);
        positions.push({ threadId, turnItemId: tiId, ordinal: tiOrd });
        emitEvent("node.updated", nd, occ, "provider", { runId, nodeId, includeDriver: true });
        emitEvent("turn-item.updated", ti, occ, "provider", { runId, nodeId, includeDriver: true });
      } else if (item.kind === "assistant_message") {
        const occ = clock.tick(item.timestamp);
        const scopedKey = `${scopePrefix}${item.sourceId}`;
        const nodeId = uniqueId(makeNodeFromNative(driver, scopedKey), usedNodeIds);
        const msgId = uniqueId(makeMsgFromNative(driver, scopedKey), usedMsgIds);
        const tiId = uniqueId(makeTurnItemFromNative(driver, scopedKey), usedTurnItemIds);
        const nativeRef = { driver, nativeId: item.sourceId, strength: "strong" };
        const tiOrd = nextOrdinal();
        const nd: Record<string, unknown> = {
          id: nodeId, threadId, runId, parentNodeId: rootNodeId, rootNodeId,
          kind: "assistant_message", status: "completed", countsForRun: false,
          providerThreadId, providerTurnId, nativeItemRef: nativeRef,
          runtimeRequestId: null, checkpointScopeId: null, startedAt: occ, completedAt: occ,
        };
        const msg: Record<string, unknown> = {
          createdBy: "agent", creationSource: "provider", id: msgId, threadId, runId, nodeId,
          role: "assistant", text: item.text, attachments: [], streaming: false, createdAt: occ, updatedAt: occ,
        };
        const ti: Record<string, unknown> = {
          id: tiId, threadId, runId, nodeId, providerThreadId, providerTurnId,
          nativeItemRef: nativeRef, parentItemId: null, ordinal: tiOrd,
          status: "completed", title: null, startedAt: occ, completedAt: occ, updatedAt: occ,
          type: "assistant_message", messageId: msgId, text: item.text, streaming: false,
        };
        nodes.push(nd);
        messages.push(msg);
        turnItems.push(ti);
        positions.push({ threadId, turnItemId: tiId, ordinal: tiOrd });
        emitEvent("node.updated", nd, occ, "provider", { runId, nodeId, includeDriver: true });
        emitEvent("message.updated", msg, occ, "provider", { runId, nodeId, includeDriver: true });
        emitEvent("turn-item.updated", ti, occ, "provider", { runId, nodeId, includeDriver: true });
        lastAssistantItem = ti;
      } else if (item.kind === "tool_call") {
        const occStartTool = clock.tick(item.startedAt);
        const occDoneTool = clock.tick(item.completedAt);
        const scopedKey = `${scopePrefix}${item.sourceId}`;
        const nodeId = uniqueId(makeNodeFromNative(driver, scopedKey), usedNodeIds);
        const tiId = uniqueId(makeTurnItemFromNative(driver, scopedKey), usedTurnItemIds);
        const nativeRef = { driver, nativeId: item.sourceId, strength: "strong" };
        const tiOrd = nextOrdinal();
        const status = item.failed ? "failed" : "completed";
        const specific = formatSpecificTool(item.toolName, item.input, item.output, item.toolUseResult, item.failed);
        const nd: Record<string, unknown> = {
          id: nodeId, threadId, runId, parentNodeId: rootNodeId, rootNodeId,
          kind: "tool_call", status, countsForRun: false,
          providerThreadId, providerTurnId, nativeItemRef: nativeRef,
          runtimeRequestId: null, checkpointScopeId: null, startedAt: occStartTool, completedAt: occDoneTool,
        };
        const ti: Record<string, unknown> = {
          id: tiId, threadId, runId, nodeId, providerThreadId, providerTurnId,
          nativeItemRef: nativeRef, parentItemId: null, ordinal: tiOrd,
          status, title: formatDynamicToolTitle(item.toolName, item.input),
          startedAt: occStartTool, completedAt: occDoneTool, updatedAt: occDoneTool,
          ...specific,
        };
        nodes.push(nd);
        turnItems.push(ti);
        positions.push({ threadId, turnItemId: tiId, ordinal: tiOrd });
        emitEvent("node.updated", nd, occDoneTool, "provider", { runId, nodeId, includeDriver: true });
        emitEvent("turn-item.updated", ti, occDoneTool, "provider", { runId, nodeId, includeDriver: true });
      } else if (item.kind === "todo_list") {
        const occ = clock.tick(item.timestamp);
        const scopedKey = `${scopePrefix}${item.sourceId}`;
        const nodeId = uniqueId(makeNodeFromNative(driver, scopedKey), usedNodeIds);
        const planId = makePlanId(threadId, driver, runId, `${seed}:${runOrdinal}:${item.sourceId}`);
        const tiId = uniqueId(makeTurnItemFromNative(driver, scopedKey), usedTurnItemIds);
        const nativeRef = { driver, nativeId: item.sourceId, strength: "strong" };
        const tiOrd = nextOrdinal();
        const nd: Record<string, unknown> = {
          id: nodeId, threadId, runId, parentNodeId: rootNodeId, rootNodeId,
          kind: "todo_list", status: "completed", countsForRun: false,
          providerThreadId, providerTurnId, nativeItemRef: nativeRef,
          runtimeRequestId: null, checkpointScopeId: null, startedAt: occ, completedAt: occ,
        };
        const planPayload: Record<string, unknown> = {
          id: planId, threadId, runId, nodeId, status: "completed", kind: "todo_list",
          steps: item.steps,
          ...(item.explanation ? { explanation: item.explanation } : {}),
        };
        const ti: Record<string, unknown> = {
          id: tiId, threadId, runId, nodeId, providerThreadId, providerTurnId,
          nativeItemRef: nativeRef, parentItemId: null, ordinal: tiOrd,
          status: "completed", title: item.explanation ?? "Tasks",
          startedAt: occ, completedAt: occ, updatedAt: occ,
          type: "todo_list", planId, steps: item.steps,
          ...(item.explanation ? { explanation: item.explanation } : {}),
        };
        nodes.push(nd);
        plans.push(planPayload);
        turnItems.push(ti);
        positions.push({ threadId, turnItemId: tiId, ordinal: tiOrd });
        emitEvent("node.updated", nd, occ, "provider", { runId, nodeId, includeDriver: true });
        emitEvent("plan.updated", planPayload, occ, "server", { runId, nodeId, includeDriver: true });
        emitEvent("turn-item.updated", ti, occ, "provider", { runId, nodeId, includeDriver: true });
      } else if (item.kind === "proposed_plan") {
        const occ = clock.tick(item.timestamp);
        const scopedKey = `${scopePrefix}${item.sourceId}`;
        const nodeId = uniqueId(makeNodeFromNative(driver, scopedKey), usedNodeIds);
        const planId = makePlanId(threadId, driver, runId, `${seed}:${runOrdinal}:${item.sourceId}`);
        const tiId = uniqueId(makeTurnItemFromNative(driver, scopedKey), usedTurnItemIds);
        const nativeRef = { driver, nativeId: item.sourceId, strength: "strong" };
        const tiOrd = nextOrdinal();
        const nd: Record<string, unknown> = {
          id: nodeId, threadId, runId, parentNodeId: rootNodeId, rootNodeId,
          kind: "plan", status: "completed", countsForRun: false,
          providerThreadId, providerTurnId, nativeItemRef: nativeRef,
          runtimeRequestId: null, checkpointScopeId: null, startedAt: occ, completedAt: occ,
        };
        const planPayload: Record<string, unknown> = {
          id: planId, threadId, runId, nodeId, status: "completed", kind: "proposed_plan",
          markdown: item.markdown,
        };
        const ti: Record<string, unknown> = {
          id: tiId, threadId, runId, nodeId, providerThreadId, providerTurnId,
          nativeItemRef: nativeRef, parentItemId: null, ordinal: tiOrd,
          status: "completed", title: "Proposed plan",
          startedAt: occ, completedAt: occ, updatedAt: occ,
          type: "proposed_plan", planId, markdown: item.markdown, streaming: false,
        };
        nodes.push(nd);
        plans.push(planPayload);
        turnItems.push(ti);
        positions.push({ threadId, turnItemId: tiId, ordinal: tiOrd });
        emitEvent("node.updated", nd, occ, "provider", { runId, nodeId, includeDriver: true });
        emitEvent("plan.updated", planPayload, occ, "server", { runId, nodeId, includeDriver: true });
        emitEvent("turn-item.updated", ti, occ, "provider", { runId, nodeId, includeDriver: true });
      } else if (item.kind === "compaction") {
        const occ = clock.tick(item.timestamp);
        const scopedKey = `${scopePrefix}${item.sourceId}`;
        const tiId = uniqueId(makeTurnItemFromNative(driver, scopedKey), usedTurnItemIds);
        const tiOrd = nextOrdinal();
        const ti: Record<string, unknown> = {
          id: tiId, threadId, runId, nodeId: rootNodeId, providerThreadId, providerTurnId,
          nativeItemRef: { driver, nativeId: item.sourceId, strength: "strong" },
          parentItemId: null, ordinal: tiOrd, status: "completed", title: "Context compacted",
          startedAt: occ, completedAt: occ, updatedAt: occ, type: "compaction", driver,
          ...(item.beforeTokenCount !== undefined ? { beforeTokenCount: item.beforeTokenCount } : {}),
          ...(item.afterTokenCount !== undefined ? { afterTokenCount: item.afterTokenCount } : {}),
          ...(item.summary ? { summary: item.summary } : {}),
        };
        turnItems.push(ti);
        positions.push({ threadId, turnItemId: tiId, ordinal: tiOrd });
        emitEvent("turn-item.updated", ti, occ, "provider", { runId, nodeId: rootNodeId, includeDriver: true });
      } else if (item.kind === "error") {
        const occ = clock.tick(item.timestamp);
        const scopedKey = `${scopePrefix}${item.sourceId}`;
        const tiId = uniqueId(makeTurnItemFromNative(driver, scopedKey), usedTurnItemIds);
        const tiOrd = nextOrdinal();
        const cleanMsg = (item.message || "Error").trim().slice(0, MAX_FAILURE_MSG_CHARS) || "Error";
        const ti: Record<string, unknown> = {
          id: tiId, threadId, runId, nodeId: rootNodeId, providerThreadId, providerTurnId,
          nativeItemRef: { driver, nativeId: item.sourceId, strength: "strong" },
          parentItemId: null, ordinal: tiOrd, status: item.status, title: null,
          startedAt: occ, completedAt: occ, updatedAt: occ, type: "error",
          failure: {
            class: item.errorClass,
            message: cleanMsg,
            code: item.code ? item.code.slice(0, 128) : null,
            retryable: Boolean(item.retry),
          },
          ...(item.retry ? { retry: item.retry } : {}),
        };
        turnItems.push(ti);
        positions.push({ threadId, turnItemId: tiId, ordinal: tiOrd });
        emitEvent("turn-item.updated", ti, occ, "provider", { runId, nodeId: rootNodeId, includeDriver: true });
      } else if (item.kind === "system_notice") {
        const occ = clock.tick(item.timestamp);
        const scopedKey = `${scopePrefix}${item.sourceId}`;
        const tiId = uniqueId(makeTurnItemFromNative(driver, scopedKey), usedTurnItemIds);
        const tiOrd = nextOrdinal();
        const ti: Record<string, unknown> = {
          id: tiId, threadId, runId, nodeId: rootNodeId, providerThreadId, providerTurnId,
          nativeItemRef: { driver, nativeId: item.sourceId, strength: "strong" },
          parentItemId: null, ordinal: tiOrd, status: "completed",
          title: item.message.slice(0, 200),
          startedAt: occ, completedAt: occ, updatedAt: occ,
          type: "system_notice", message: item.message, level: item.level,
        };
        turnItems.push(ti);
        positions.push({ threadId, turnItemId: tiId, ordinal: tiOrd });
        emitEvent("turn-item.updated", ti, occ, "provider", { runId, nodeId: rootNodeId, includeDriver: true });
      }
    }

    const completedAt = clock.tick(turn.completedAt ?? turn.assistant.at(-1)?.timestamp ?? occStart);
    const v2Status = mapTurnStatusToV2(turn.status);

    if (v2Status === "completed" && lastAssistantItem) {
      lastAssistantItem.phase = "final_answer";
      emitEvent("turn-item.updated", { ...lastAssistantItem }, completedAt, "provider", {
        runId,
        nodeId: String(lastAssistantItem.nodeId),
        includeDriver: true,
      });
    }

    const finalRun: Record<string, unknown> = {
      ...runPayload,
      modelSelection: turnModelSelection,
      status: v2Status,
      completedAt,
    };
    const finalAttempt: Record<string, unknown> = {
      ...attemptPayload,
      status: v2Status,
      completedAt,
    };
    const finalRootNode: Record<string, unknown> = {
      ...rootNodePayload,
      status: v2Status,
      completedAt,
    };
    const finalProviderTurn: Record<string, unknown> = {
      ...providerTurnPayload,
      status: v2Status,
      completedAt,
      model: turnModel,
    };
    if (turn.lastNativeAssistantId && thread.source === "claude") {
      finalProviderTurn.nativeTurnRef = { driver, nativeId: turn.lastNativeAssistantId, strength: "weak" };
    }
    const usageSnap = usageSnapshotFromTurn(turn, completedAt);
    if (usageSnap) {
      const v2Usage = toV2TokenUsage(usageSnap, completedAt);
      finalProviderTurn.tokenUsage = v2Usage;
      lastUsage = v2Usage;
    }

    runs.push(finalRun);
    runAttempts.push(finalAttempt);
    nodes.push(finalRootNode);
    providerTurns.push(finalProviderTurn);

    emitEvent("provider-turn.updated", finalProviderTurn, completedAt, "provider", { runId, nodeId: rootNodeId, includeDriver: true });
    emitEvent("node.updated", finalRootNode, completedAt, "provider", { runId, nodeId: rootNodeId, includeDriver: true });
    emitEvent("run-attempt.updated", finalAttempt, completedAt, "server", { runId });
    emitEvent("run.updated", finalRun, completedAt, "server", { runId });
  }

  const lastOcc = clock.currentIso();
  const prevLastRunOrdinal = typeof existingProviderThread?.lastRunOrdinal === "number"
    ? existingProviderThread.lastRunOrdinal
    : 0;
  const finalLastRunOrdinal = Math.max(prevLastRunOrdinal, lastRunOrdinal);

  const providerThread: Record<string, unknown> = {
    id: providerThreadId,
    driver,
    providerInstanceId: instanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: resumable
      ? { driver, nativeId: thread.sourceSessionId, strength: "strong" }
      : null,
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: finalLastRunOrdinal >= 1 ? 1 : null,
    lastRunOrdinal: finalLastRunOrdinal >= 1 ? finalLastRunOrdinal : null,
    handoffIds: Array.isArray(existingProviderThread?.handoffIds) ? existingProviderThread.handoffIds : [],
    forkedFrom: existingProviderThread?.forkedFrom ?? null,
    pendingBackgroundTasks: [],
    contextUsage: lastUsage,
    nativeMetadata: { title: thread.title, itemIdentityVersion: 2 },
    goal: existingProviderThread?.goal ?? null,
    createdAt: stringValue(existingProviderThread?.createdAt) ?? firstOcc,
    updatedAt: lastOcc,
  };

  const finalAppThread: Record<string, unknown> = {
    ...baseAppThread,
    title: mode === "create" ? thread.title : (stringValue(baseAppThread.title) ?? thread.title),
    modelSelection: v2ModelSelection(provider, activeModel),
    activeProviderThreadId: providerThreadId,
    updatedAt: lastOcc,
    lastVisitedAt: stringValue(baseAppThread.lastVisitedAt) ?? lastOcc,
  };

  if (thread.turns.length > 0 || mode === "create") {
    emitEvent("provider-thread.updated", providerThread, lastOcc, "server", { includeDriver: true });
    emitEvent("thread.metadata-updated", finalAppThread, lastOcc, "server");
  }

  return {
    mode,
    thread,
    threadId,
    projectId,
    provider,
    events,
    assets,
    resumable,
    warnings,
    alreadyImported: false,
    fingerprint,
    ...(projectProjection ? { projectProjection } : {}),
    appThread: finalAppThread,
    providerThread,
    runs,
    runAttempts,
    nodes,
    providerTurns,
    messages,
    turnItems,
    plans,
    positions,
    ...(existingAppThread ? { existingAppThread } : {}),
  };
}

export function appendTitleUpdateEventV2(plan: PlannedV2Thread, newTitle: string, updatedAt: string): void {
  const updatedAppThread: Record<string, unknown> = {
    ...plan.appThread,
    title: newTitle,
    updatedAt,
  };
  plan.appThread = updatedAppThread;
  plan.providerThread = {
    ...plan.providerThread,
    nativeMetadata: {
      ...(isObject(plan.providerThread.nativeMetadata) ? plan.providerThread.nativeMetadata : {}),
      title: newTitle,
    },
    updatedAt,
  };
  plan.events.push({
    eventId: deterministicUuid(`t3-import:v2:sync-title:${plan.threadId}:${newTitle}:${updatedAt}`),
    aggregateKind: "thread",
    streamId: plan.threadId,
    eventType: "thread.metadata-updated",
    occurredAt: updatedAt,
    actorKind: "server",
    payload: updatedAppThread,
    metadata: { providerInstanceId: plan.provider.instanceId },
  });
}

export function planThreadDeletionV2(
  db: Database.Database,
  record: StoredLedgerRecord,
  seed: string,
  index: number,
  totalDeletions: number,
  newThreadId: string,
  deletedAt: string,
): PlannedV2Deletion | undefined {
  const existing = readAppThreadV2(db, record.threadId);
  if (!existing || existing.deletedAt) return undefined;
  const updated: Record<string, unknown> = {
    ...existing,
    deletedAt,
    updatedAt: deletedAt,
  };
  const key = totalDeletions === 1 ? "replaced-thread.deleted" : `replaced-thread.${index}.deleted`;
  return {
    record,
    deletedAt,
    appThread: updated,
    event: {
      eventId: deterministicUuid(`t3-import:event:${seed}:${key}`),
      aggregateKind: "thread",
      streamId: record.threadId,
      eventType: "thread.deleted",
      occurredAt: deletedAt,
      actorKind: "client",
      payload: updated,
      metadata: {
        ...(stringValue(existing.providerInstanceId) ? { providerInstanceId: stringValue(existing.providerInstanceId) } : {}),
        replacedByThreadId: newThreadId,
        source: "t3-import",
      },
    },
  };
}

export function commitV2Plans(
  db: Database.Database,
  plans: PlannedV2Thread[],
  deletions: PlannedV2Deletion[] = [],
): Map<string, { first: number; last: number }> {
  const sequences = new Map<string, { first: number; last: number }>();

  const nextVersion = db.prepare(
    "SELECT COALESCE(MAX(stream_version), -1) + 1 nextVersion FROM orchestration_events WHERE aggregate_kind = ? AND stream_id = ?",
  );
  const insertEvent = db.prepare(`
    INSERT INTO orchestration_events (
      event_id, aggregate_kind, stream_id, stream_version, event_type,
      occurred_at, command_id, causation_event_id, correlation_id,
      actor_kind, payload_json, metadata_json, application_event_version
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, 2)
  `);
  const insertProject = db.prepare(`
    INSERT INTO projection_projects (
      project_id, title, workspace_root, scripts_json, created_at, updated_at, default_model_selection_json
    ) VALUES (?, ?, ?, '[]', ?, ?, ?)
    ON CONFLICT(project_id) DO NOTHING
  `);
  const upsertProviderThread = db.prepare(`
    INSERT INTO orchestration_v2_projection_provider_threads (
      provider_thread_id, thread_id, owner_node_id, provider, provider_session_id,
      status, first_run_ordinal, last_run_ordinal, updated_at, payload_json,
      driver, provider_instance_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider_thread_id) DO UPDATE SET
      thread_id = excluded.thread_id,
      owner_node_id = excluded.owner_node_id,
      provider = excluded.provider,
      provider_session_id = excluded.provider_session_id,
      status = excluded.status,
      first_run_ordinal = excluded.first_run_ordinal,
      last_run_ordinal = excluded.last_run_ordinal,
      updated_at = excluded.updated_at,
      payload_json = excluded.payload_json,
      driver = excluded.driver,
      provider_instance_id = excluded.provider_instance_id
  `);
  const upsertRun = db.prepare(`
    INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, provider_thread_id, status,
      requested_at, completed_at, payload_json, provider_instance_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET
      status = excluded.status,
      completed_at = excluded.completed_at,
      payload_json = excluded.payload_json
  `);
  const upsertRunAttempt = db.prepare(`
    INSERT INTO orchestration_v2_projection_run_attempts (
      attempt_id, thread_id, run_id, attempt_ordinal, root_node_id,
      provider, provider_thread_id, provider_turn_id, status,
      payload_json, provider_instance_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(attempt_id) DO UPDATE SET
      status = excluded.status,
      payload_json = excluded.payload_json
  `);
  const upsertNode = db.prepare(`
    INSERT INTO orchestration_v2_projection_nodes (
      node_id, thread_id, run_id, parent_node_id, root_node_id, kind, status,
      provider_thread_id, provider_turn_id, runtime_request_id,
      checkpoint_scope_id, started_at, completed_at, payload_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(node_id) DO UPDATE SET
      status = excluded.status,
      completed_at = excluded.completed_at,
      payload_json = excluded.payload_json
  `);
  const upsertProviderTurn = db.prepare(`
    INSERT INTO orchestration_v2_projection_provider_turns (
      provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id,
      ordinal, status, started_at, completed_at, payload_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider_turn_id) DO UPDATE SET
      status = excluded.status,
      completed_at = excluded.completed_at,
      payload_json = excluded.payload_json
  `);
  const upsertMessage = db.prepare(`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, node_id, role, streaming,
      created_at, updated_at, payload_json, search_text
    ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, NULL)
    ON CONFLICT(message_id) DO UPDATE SET
      updated_at = excluded.updated_at,
      payload_json = excluded.payload_json
  `);
  const upsertPlan = db.prepare(`
    INSERT INTO orchestration_v2_projection_plans (
      plan_id, thread_id, run_id, node_id, kind, status, payload_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(plan_id) DO UPDATE SET
      status = excluded.status,
      payload_json = excluded.payload_json
  `);
  const upsertTurnItem = db.prepare(`
    INSERT INTO orchestration_v2_projection_turn_items (
      turn_item_id, thread_id, run_id, node_id, provider_thread_id,
      provider_turn_id, parent_item_id, ordinal, type, status,
      updated_at, payload_json, inline_work_output
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(turn_item_id) DO UPDATE SET
      status = excluded.status,
      updated_at = excluded.updated_at,
      payload_json = excluded.payload_json,
      inline_work_output = excluded.inline_work_output
  `);
  const upsertPosition = db.prepare(`
    INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal)
    VALUES (?, ?, ?)
    ON CONFLICT(thread_id, turn_item_id) DO UPDATE SET ordinal = excluded.ordinal
  `);
  const upsertThread = db.prepare(`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      active_provider_thread_id, created_at, updated_at, archived_at, deleted_at,
      payload_json, provider_instance_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(thread_id) DO UPDATE SET
      title = excluded.title,
      active_provider_thread_id = excluded.active_provider_thread_id,
      updated_at = excluded.updated_at,
      deleted_at = excluded.deleted_at,
      payload_json = excluded.payload_json,
      provider_instance_id = excluded.provider_instance_id
  `);
  const deleteOldProviderTurns = db.prepare(
    "DELETE FROM orchestration_v2_projection_provider_turns WHERE thread_id = ?",
  );
  const softDeleteThread = db.prepare(`
    UPDATE orchestration_v2_projection_threads
    SET deleted_at = ?, updated_at = ?, payload_json = ?
    WHERE thread_id = ?
  `);
  const upsertProjectionMeta = db.prepare(`
    INSERT INTO orchestration_v2_projection_metadata (projection_name, schema_version, last_sequence, updated_at)
    VALUES ('thread-projections', 2, ?, ?)
    ON CONFLICT(projection_name) DO UPDATE SET
      schema_version = excluded.schema_version,
      last_sequence = excluded.last_sequence,
      updated_at = excluded.updated_at
  `);

  const streamVersions = new Map<string, number>();
  const getNextVersion = (aggregateKind: string, streamId: string): number => {
    const key = `${aggregateKind}:${streamId}`;
    const cached = streamVersions.get(key);
    if (cached !== undefined) {
      streamVersions.set(key, cached + 1);
      return cached;
    }
    const row = nextVersion.get(aggregateKind, streamId) as { nextVersion: number };
    streamVersions.set(key, row.nextVersion + 1);
    return row.nextVersion;
  };

  db.exec("BEGIN IMMEDIATE");
  try {
    // Release (provider_thread_id, ordinal) slots owned by soft-deleted threads
    // before inserting replacement provider_turns for the transferred provider thread.
    for (const del of deletions) {
      deleteOldProviderTurns.run(del.record.threadId);
    }

    for (const plan of plans) {
      let firstSequence = Number.MAX_SAFE_INTEGER;
      let lastSequence = 0;

      // 1. Insert orchestration_events (application_event_version = 2)
      for (const ev of plan.events) {
        const version = getNextVersion(ev.aggregateKind, ev.streamId);
        const inserted = insertEvent.run(
          ev.eventId,
          ev.aggregateKind,
          ev.streamId,
          version,
          ev.eventType,
          ev.occurredAt,
          ev.actorKind,
          JSON.stringify(ev.payload),
          JSON.stringify(ev.metadata),
        );
        const seq = Number(inserted.lastInsertRowid);
        firstSequence = Math.min(firstSequence, seq);
        lastSequence = Math.max(lastSequence, seq);
      }

      // 2. Insert projection_projects if new project
      if (plan.projectProjection) {
        const p = plan.projectProjection;
        insertProject.run(
          p.projectId,
          p.title,
          p.workspaceRoot,
          p.createdAt,
          p.updatedAt,
          p.defaultModelSelection ? JSON.stringify(p.defaultModelSelection) : null,
        );
      }

      // 3. Upsert thread row BEFORE runs/turn_items
      const at = plan.appThread;
      upsertThread.run(
        String(at.id),
        String(at.projectId),
        String(at.title),
        plan.provider.instanceId,
        String(at.runtimeMode ?? "full-access"),
        String(at.interactionMode ?? "default"),
        at.activeProviderThreadId ? String(at.activeProviderThreadId) : null,
        String(at.createdAt),
        String(at.updatedAt),
        at.archivedAt ? String(at.archivedAt) : null,
        at.deletedAt ? String(at.deletedAt) : null,
        JSON.stringify(at),
        plan.provider.instanceId,
      );

      // 4. Upsert provider_thread
      const pt = plan.providerThread;
      upsertProviderThread.run(
        String(pt.id),
        plan.threadId,
        pt.ownerNodeId ? String(pt.ownerNodeId) : null,
        plan.provider.instanceId,
        pt.providerSessionId ? String(pt.providerSessionId) : null,
        String(pt.status),
        typeof pt.firstRunOrdinal === "number" ? pt.firstRunOrdinal : null,
        typeof pt.lastRunOrdinal === "number" ? pt.lastRunOrdinal : null,
        String(pt.updatedAt),
        JSON.stringify(pt),
        plan.provider.adapterKey,
        plan.provider.instanceId,
      );

      // 5. Upsert runs BEFORE turn_items so trigger updates thread_item_counts cleanly
      for (const r of plan.runs) {
        upsertRun.run(
          String(r.id),
          plan.threadId,
          Number(r.ordinal),
          plan.provider.instanceId,
          r.providerThreadId ? String(r.providerThreadId) : null,
          String(r.status),
          String(r.requestedAt),
          r.completedAt ? String(r.completedAt) : null,
          JSON.stringify(r),
          plan.provider.instanceId,
        );
      }

      // 6. Upsert run_attempts
      for (const a of plan.runAttempts) {
        upsertRunAttempt.run(
          String(a.id),
          plan.threadId,
          String(a.runId),
          Number(a.attemptOrdinal),
          String(a.rootNodeId),
          plan.provider.instanceId,
          String(a.providerThreadId),
          a.providerTurnId ? String(a.providerTurnId) : null,
          String(a.status),
          JSON.stringify(a),
          plan.provider.instanceId,
        );
      }

      // 7. Upsert nodes
      for (const n of plan.nodes) {
        upsertNode.run(
          String(n.id),
          plan.threadId,
          String(n.runId),
          n.parentNodeId ? String(n.parentNodeId) : null,
          String(n.rootNodeId),
          String(n.kind),
          String(n.status),
          n.providerThreadId ? String(n.providerThreadId) : null,
          n.providerTurnId ? String(n.providerTurnId) : null,
          n.runtimeRequestId ? String(n.runtimeRequestId) : null,
          n.checkpointScopeId ? String(n.checkpointScopeId) : null,
          String(n.startedAt),
          n.completedAt ? String(n.completedAt) : null,
          JSON.stringify(n),
        );
      }

      // 8. Upsert provider_turns
      for (const t of plan.providerTurns) {
        upsertProviderTurn.run(
          String(t.id),
          plan.threadId,
          String(t.providerThreadId),
          String(t.nodeId),
          t.runAttemptId ? String(t.runAttemptId) : null,
          Number(t.ordinal),
          String(t.status),
          String(t.startedAt),
          t.completedAt ? String(t.completedAt) : null,
          JSON.stringify(t),
        );
      }

      // 9. Upsert messages (streaming = 0 triggers orchestration_v2_message_search FTS5)
      for (const m of plan.messages) {
        upsertMessage.run(
          String(m.id),
          plan.threadId,
          m.runId ? String(m.runId) : null,
          m.nodeId ? String(m.nodeId) : null,
          String(m.role),
          String(m.createdAt),
          String(m.updatedAt),
          JSON.stringify(m),
        );
      }

      // 10. Upsert plans
      for (const p of plan.plans) {
        upsertPlan.run(
          String(p.id),
          plan.threadId,
          p.runId ? String(p.runId) : null,
          String(p.nodeId),
          String(p.kind),
          String(p.status),
          JSON.stringify(p),
        );
      }

      // 11. Upsert turn_items (triggers turn_item_counts & thread_item_counts)
      for (const ti of plan.turnItems) {
        upsertTurnItem.run(
          String(ti.id),
          plan.threadId,
          String(ti.runId),
          String(ti.nodeId),
          ti.providerThreadId ? String(ti.providerThreadId) : null,
          ti.providerTurnId ? String(ti.providerTurnId) : null,
          ti.parentItemId ? String(ti.parentItemId) : null,
          Number(ti.ordinal),
          String(ti.type),
          String(ti.status),
          String(ti.updatedAt),
          JSON.stringify(ti),
          ti.viewedImagePath ? 1 : 0,
        );
      }

      // 12. Upsert turn_item_positions
      for (const pos of plan.positions) {
        upsertPosition.run(pos.threadId, pos.turnItemId, pos.ordinal);
      }

      if (firstSequence <= lastSequence) {
        sequences.set(plan.threadId, { first: firstSequence, last: lastSequence });
      }
    }

    // 13. Apply soft-deletions (for replace)
    for (const del of deletions) {
      const version = getNextVersion(del.event.aggregateKind, del.event.streamId);
      const inserted = insertEvent.run(
        del.event.eventId,
        del.event.aggregateKind,
        del.event.streamId,
        version,
        del.event.eventType,
        del.event.occurredAt,
        del.event.actorKind,
        JSON.stringify(del.event.payload),
        JSON.stringify(del.event.metadata),
      );
      const seq = Number(inserted.lastInsertRowid);
      softDeleteThread.run(del.deletedAt, del.deletedAt, JSON.stringify(del.appThread), del.record.threadId);
      sequences.set(`delete:${del.record.threadId}`, { first: seq, last: seq });
    }

    // 14. Advance orchestration_v2_projection_metadata to MAX(sequence)
    const maxRow = db.prepare("SELECT COALESCE(MAX(sequence), 0) value FROM orchestration_events").get() as { value: number };
    upsertProjectionMeta.run(Number(maxRow.value), new Date().toISOString());

    db.exec("COMMIT");
    return sequences;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function projectionBacklogV2(db: Database.Database): { latestSequence: number; projectedSequence: number; backlog: number } {
  const latestSequence = Number((db.prepare("SELECT COALESCE(MAX(sequence), 0) value FROM orchestration_events").get() as { value: number }).value);
  if (latestSequence === 0) return { latestSequence: 0, projectedSequence: 0, backlog: 0 };
  const row = db.prepare(
    "SELECT last_sequence value FROM orchestration_v2_projection_metadata WHERE projection_name = 'thread-projections'",
  ).get() as { value: number } | undefined;
  const projectedSequence = row ? Number(row.value) : 0;
  return {
    latestSequence,
    projectedSequence,
    backlog: Math.max(0, latestSequence - projectedSequence),
  };
}

export function readAppThreadV2(db: Database.Database, threadId: string): Record<string, unknown> | undefined {
  const row = db.prepare(
    "SELECT payload_json payload FROM orchestration_v2_projection_threads WHERE thread_id = ?",
  ).get(threadId) as { payload: string } | undefined;
  if (!row) return undefined;
  try {
    const parsed = JSON.parse(row.payload) as unknown;
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function readProviderThreadV2(db: Database.Database, threadId: string): Record<string, unknown> | undefined {
  const row = db.prepare(
    "SELECT payload_json payload FROM orchestration_v2_projection_provider_threads WHERE thread_id = ? ORDER BY updated_at DESC LIMIT 1",
  ).get(threadId) as { payload: string } | undefined;
  if (!row) return undefined;
  try {
    const parsed = JSON.parse(row.payload) as unknown;
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function maxRunOrdinalV2(db: Database.Database, threadId: string): number {
  const row = db.prepare(
    "SELECT COALESCE(MAX(ordinal), 0) value FROM orchestration_v2_projection_runs WHERE thread_id = ?",
  ).get(threadId) as { value: number };
  return Number(row.value);
}

export function currentTitleV2(db: Database.Database, threadId: string): string | undefined {
  const row = db.prepare(
    "SELECT title FROM orchestration_v2_projection_threads WHERE thread_id = ? AND deleted_at IS NULL",
  ).get(threadId) as { title: string } | undefined;
  return row?.title;
}

export function isDeletedV2(db: Database.Database, threadId: string): boolean {
  const row = db.prepare(
    "SELECT deleted_at deletedAt FROM orchestration_v2_projection_threads WHERE thread_id = ?",
  ).get(threadId) as { deletedAt: string | null } | undefined;
  return Boolean(row?.deletedAt);
}

export function existingProviderV2(db: Database.Database, thread: CanonicalThread, threadId: string): ProviderSelection {
  const appThread = readAppThreadV2(db, threadId);
  const provThread = readProviderThreadV2(db, threadId);
  const selection = isObject(appThread?.modelSelection) ? appThread.modelSelection : {};
  const options = Array.isArray(selection.options)
    ? selection.options.filter(
        (value): value is { id: string; value: string | boolean } =>
          isObject(value) && typeof value.id === "string" && (typeof value.value === "string" || typeof value.value === "boolean"),
      )
    : [];
  const defaultDriver = thread.source === "codex" ? "codex" : "claudeAgent";
  const rawDriver = stringValue(provThread?.driver);
  const driver: "codex" | "claudeAgent" = rawDriver === "codex" || rawDriver === "claudeAgent" ? rawDriver : defaultDriver;
  const instanceId = stringValue(provThread?.providerInstanceId)
    ?? stringValue(appThread?.providerInstanceId)
    ?? stringValue(selection.instanceId)
    ?? driver;
  return {
    providerName: driver,
    instanceId,
    adapterKey: driver,
    model: stringValue(selection.model) ?? thread.model,
    options,
  };
}

export function fallbackRecordV2(db: Database.Database, paths: TargetPaths, thread: CanonicalThread): StoredLedgerRecord | undefined {
  const rows = db.prepare(`
    SELECT pt.thread_id threadId, pt.payload_json payload, t.project_id projectId, t.title title, t.created_at createdAt, t.deleted_at deletedAt
    FROM orchestration_v2_projection_provider_threads pt
    JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
    WHERE t.deleted_at IS NULL
  `).all() as Array<{ threadId: string; payload: string; projectId: string; title: string; createdAt: string; deletedAt: string | null }>;

  for (const row of rows) {
    try {
      const pt = JSON.parse(row.payload) as unknown;
      if (!isObject(pt) || !isObject(pt.nativeThreadRef)) continue;
      if (stringValue(pt.nativeThreadRef.nativeId) !== thread.sourceSessionId) continue;
      const ev = db.prepare(`
        SELECT MIN(sequence) firstSeq, MAX(sequence) lastSeq
        FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ?
      `).get(row.threadId) as { firstSeq: number | null; lastSeq: number | null };
      if (!ev.firstSeq) continue;
      const created = db.prepare(`
        SELECT event_id eventId, metadata_json metadata
        FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ? AND event_type = 'thread.created'
        ORDER BY sequence ASC LIMIT 1
      `).get(row.threadId) as { eventId: string; metadata: string } | undefined;
      if (!created) continue;
      let identitySeed = thread.sourceKey;
      try {
        const meta = JSON.parse(created.metadata) as unknown;
        if (isObject(meta) && isObject(meta.t3Import) && stringValue(meta.t3Import.identitySeed)) {
          identitySeed = stringValue(meta.t3Import.identitySeed)!;
        }
      } catch { /* ignore */ }
      return {
        targetId: sha256(canonicalPath(paths.dbPath)),
        source: thread.source,
        sourceSessionId: thread.sourceSessionId,
        sourceKey: thread.sourceKey,
        sourceFingerprint: "",
        projectId: row.projectId,
        threadId: row.threadId,
        importedAt: row.createdAt,
        importerVersion: "v2-recovered",
        migration: targetMigration(db),
        firstSequence: Number(ev.firstSeq),
        lastSequence: Number(ev.lastSeq ?? ev.firstSeq),
        resumable: true,
        backupPath: "",
        warnings: [],
        identitySeed,
        currentSourceKey: thread.sourceKey,
        sourceTitle: row.title,
        isCanonical: true,
      };
    } catch { /* continue */ }
  }
  return undefined;
}

function v2RunStatusToTerminal(status: string): CanonicalTerminalTurnStatus | undefined {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  if (status === "interrupted" || status === "cancelled" || status === "rolled_back") return "interrupted";
  return undefined;
}

export function bootstrapCheckpointV2(
  db: Database.Database,
  thread: CanonicalThread,
  record: StoredLedgerRecord,
): { checkpoint: ImportCheckpoint; lastSequence: number } | undefined {
  const runs = db.prepare(`
    SELECT run_id runId, ordinal, status, payload_json payload
    FROM orchestration_v2_projection_runs
    WHERE thread_id = ?
    ORDER BY ordinal ASC
  `).all(record.threadId) as Array<{ runId: string; ordinal: number; status: string; payload: string }>;
  if (runs.length === 0) return undefined;

  const msgsByRun = new Map<string, Array<{ role: string; text: string }>>();
  const msgRows = db.prepare(`
    SELECT run_id runId, role, payload_json payload
    FROM orchestration_v2_projection_messages
    WHERE thread_id = ?
    ORDER BY created_at ASC, rowid ASC
  `).all(record.threadId) as Array<{ runId: string | null; role: string; payload: string }>;
  for (const row of msgRows) {
    if (!row.runId) continue;
    try {
      const parsed = JSON.parse(row.payload) as Record<string, unknown>;
      const list = msgsByRun.get(row.runId) ?? [];
      list.push({ role: row.role, text: stringValue(parsed.text) ?? "" });
      msgsByRun.set(row.runId, list);
    } catch { /* ignore */ }
  }

  const turns: ImportCheckpointV2["turns"] = [];
  for (let i = 0; i < Math.min(runs.length, thread.turns.length); i++) {
    const run = runs[i]!;
    const turn = thread.turns[i]!;
    const runStatus = v2RunStatusToTerminal(run.status);
    if (!runStatus || runStatus !== turn.status) return undefined;
    const runMsgs = msgsByRun.get(run.runId) ?? [];
    const userMsg = runMsgs.find((m) => m.role === "user");
    const assistantMsgs = runMsgs.filter((m) => m.role === "assistant").map((m) => m.text);
    if (!userMsg || userMsg.text !== turn.user.text) return undefined;
    if (assistantMsgs.join("\n\u0000\n") !== turn.assistant.map((m) => m.text).join("\n\u0000\n")) return undefined;
    turns.push({
      id: turn.id,
      status: runStatus,
      ...(turn.terminalReason ? { terminalReason: turn.terminalReason } : {}),
      ...(turn.terminalError ? { terminalError: turn.terminalError } : {}),
      hash: turnSemanticHash(turn),
    });
  }
  const maxSeqRow = db.prepare(
    "SELECT COALESCE(MAX(sequence), 0) value FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ?",
  ).get(record.threadId) as { value: number };
  return turns.length > 0 ? { checkpoint: { version: 2, turns }, lastSequence: Number(maxSeqRow.value) } : undefined;
}

export function adoptedTurnsV2(
  db: Database.Database,
  thread: CanonicalThread,
  start: number,
  threadId: string,
): number {
  const runs = db.prepare(`
    SELECT run_id runId, ordinal, status
    FROM orchestration_v2_projection_runs
    WHERE thread_id = ? AND ordinal > ?
    ORDER BY ordinal ASC
  `).all(threadId, start) as Array<{ runId: string; ordinal: number; status: string }>;
  if (runs.length === 0) return 0;

  const msgsByRun = new Map<string, Array<{ role: string; text: string; attachments: Array<{ name: string; mimeType: string; sizeBytes: number }> }>>();
  const msgRows = db.prepare(`
    SELECT run_id runId, role, payload_json payload
    FROM orchestration_v2_projection_messages
    WHERE thread_id = ?
    ORDER BY created_at ASC, rowid ASC
  `).all(threadId) as Array<{ runId: string | null; role: string; payload: string }>;
  for (const row of msgRows) {
    if (!row.runId) continue;
    try {
      const parsed = JSON.parse(row.payload) as Record<string, unknown>;
      const rawAtts = Array.isArray(parsed.attachments) ? parsed.attachments : [];
      const atts = rawAtts.flatMap((a) => {
        if (!isObject(a)) return [];
        const name = stringValue(a.name);
        const mimeType = stringValue(a.mimeType);
        const sizeBytes = typeof a.sizeBytes === "number" ? a.sizeBytes : undefined;
        return name && mimeType && sizeBytes !== undefined ? [{ name, mimeType, sizeBytes }] : [];
      });
      const list = msgsByRun.get(row.runId) ?? [];
      list.push({ role: row.role, text: stringValue(parsed.text) ?? "", attachments: atts });
      msgsByRun.set(row.runId, list);
    } catch { /* ignore */ }
  }

  let adopted = 0;
  for (const run of runs) {
    const turn = thread.turns[start + adopted];
    if (!turn) return -1;
    const status = v2RunStatusToTerminal(run.status);
    if (!status || status !== turn.status) return -1;
    const runMsgs = msgsByRun.get(run.runId) ?? [];
    const userMsg = runMsgs.find((m) => m.role === "user");
    const assistantMsgs = runMsgs.filter((m) => m.role === "assistant").map((m) => m.text);
    if (!userMsg || userMsg.text !== turn.user.text) return -1;
    if (assistantMsgs.join("\n\u0000\n") !== turn.assistant.map((m) => m.text).join("\n\u0000\n")) return -1;
    adopted += 1;
  }
  return adopted;
}

export function formatSyncWarningV2(count: number): string {
  return truncate(`Synchronized ${count} turn(s) natively into T3 Code v2.`, 200);
}
