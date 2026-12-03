import Database from "better-sqlite3";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeSource } from "../src/sources/claude.js";
import { CodexSource } from "../src/sources/codex.js";
import { resolveTargetPaths } from "../src/target/config.js";
import { importConversations, projectionBacklog } from "../src/target/importer.js";
import { replaceConversations } from "../src/target/replace.js";
import { validateTargetDatabase } from "../src/target/schema.js";
import { syncConversations } from "../src/target/sync.js";
import { canonicalConversation, canonicalThread, createTarget, createV2Target } from "./helpers.js";

const originalLedgerDir = process.env.T3_IMPORT_LEDGER_DIR;
const originalClaudeHome = process.env.CLAUDE_CONFIG_DIR;
const originalCodexHome = process.env.CODEX_HOME;
const originalCodexBin = process.env.CODEX_BIN;

const TINY_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

afterEach(() => {
  if (originalLedgerDir === undefined) delete process.env.T3_IMPORT_LEDGER_DIR;
  else process.env.T3_IMPORT_LEDGER_DIR = originalLedgerDir;
  if (originalClaudeHome === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeHome;
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalCodexHome;
  if (originalCodexBin === undefined) delete process.env.CODEX_BIN;
  else process.env.CODEX_BIN = originalCodexBin;
});

function jsonl(path: string, rows: unknown[]): void {
  writeFileSync(path, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
}

describe("T3 Code v2 (statev2.sqlite) native support", () => {
  it("auto-detects statev2.sqlite and validates migration 119 as v2", async () => {
    const root = await mkdtemp(join(tmpdir(), "t3-import-v2-detect-"));
    const paths = createV2Target(root);
    expect(paths.dbPath).toBe(join(root, "userdata", "statev2.sqlite"));
    const resolved = resolveTargetPaths({ t3Home: root });
    expect(resolved.dbPath).toBe(paths.dbPath);

    const db = new Database(paths.dbPath, { readonly: true });
    try {
      const schema = validateTargetDatabase(db);
      expect(schema.schemaFormat).toBe("v2");
      expect(schema.migration).toBe(119);
      expect(schema.integrity).toBe("ok");
      expect(projectionBacklog(db)).toEqual({ latestSequence: 0, projectedSequence: 0, backlog: 0 });
    } finally {
      db.close();
    }
  });

  it("imports a full-fidelity Claude Code transcript natively into v2 with bridging, dedup, tools, diffs, notifications, compaction, images, triggers, and FTS5", async () => {
    const root = await mkdtemp(join(tmpdir(), "t3-import-v2-claude-"));
    process.env.T3_IMPORT_LEDGER_DIR = join(root, "ledger");
    const claudeHome = join(root, "claude");
    const workspace = join(root, "workspace");
    const projectDir = join(claudeHome, "projects", "test-proj");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = claudeHome;

    const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const base = { sessionId, cwd: workspace, isSidechain: false, gitBranch: "feat/v2" };
    jsonl(join(projectDir, `${sessionId}.jsonl`), [
      // Turn 1: user message with embedded PNG image + synthetic [Image: source:] note
      {
        ...base, uuid: "u1", parentUuid: null, type: "user", timestamp: "2026-05-01T10:00:00.000Z",
        message: {
          role: "user",
          content: [
            { type: "text", text: "Fix the PowerShell build script and inspect screenshot" },
            { type: "text", text: "[Image: source: /tmp/shot.png]" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: TINY_PNG_BASE64 } },
          ],
        },
      },
      // Duplicate UUID rewrite (must be ignored in favor of first-seen)
      {
        ...base, uuid: "u1", parentUuid: null, type: "user", timestamp: "2026-05-01T10:00:00.000Z",
        message: { role: "user", content: "CORRUPTED DUPLICATE" },
      },
      // Intermediate skipped attachment + progress nodes that sit in the parentUuid chain!
      { ...base, uuid: "att-1", parentUuid: "u1", type: "attachment", timestamp: "2026-05-01T10:00:00.100Z", attachment: { type: "file" } },
      { ...base, uuid: "prog-1", parentUuid: "att-1", type: "progress", timestamp: "2026-05-01T10:00:00.200Z", data: { step: 1 } },
      // Transient API retry
      { ...base, uuid: "retry-1", parentUuid: "prog-1", type: "system", subtype: "api_error", timestamp: "2026-05-01T10:00:01.000Z", retryAttempt: 1, maxRetries: 5, retryInMs: 1500, error: { formatted: "529 Overloaded" } },
      // Assistant with thinking + PowerShell + Edit + Read(image) + WebSearch + TodoWrite + ExitPlanMode
      {
        ...base, uuid: "a1", parentUuid: "retry-1", type: "assistant", timestamp: "2026-05-01T10:00:02.000Z",
        message: {
          role: "assistant", model: "claude-opus-5-5",
          usage: { input_tokens: 1000, cache_read_input_tokens: 500, output_tokens: 250 },
          content: [
            { type: "thinking", thinking: "Let's check the build error and image." },
            { type: "tool_use", id: "tu-ps", name: "PowerShell", input: { command: "dotnet build" } },
            { type: "tool_use", id: "tu-edit", name: "Edit", input: { file_path: "src/app.ts", old_string: "const a = 1;", new_string: "const a = 2;" } },
            { type: "tool_use", id: "tu-img", name: "Read", input: { file_path: "docs/diagram.png" } },
            { type: "tool_use", id: "tu-web", name: "WebSearch", input: { query: "t3 code v2 schema" } },
            { type: "tool_use", id: "tu-todo", name: "TodoWrite", input: { todos: [{ content: "Fix build", status: "completed" }, { content: "Add tests", status: "in_progress" }] } },
            { type: "tool_use", id: "tu-plan", name: "ExitPlanMode", input: { plan: "# Plan\n1. Ship v2" } },
          ],
          stop_reason: "tool_use",
        },
      },
      // Tool results with rich toolUseResult (including originalFile that must NOT bloat output)
      {
        ...base, uuid: "tr-ps", parentUuid: "a1", type: "user", timestamp: "2026-05-01T10:00:03.000Z",
        toolUseResult: { stdout: "", stderr: "Exit code 1\nBuild failed" },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-ps", is_error: true, content: "Exit code 1\nBuild failed" }] },
      },
      {
        ...base, uuid: "tr-edit", parentUuid: "tr-ps", type: "user", timestamp: "2026-05-01T10:00:04.000Z",
        toolUseResult: {
          filePath: "src/app.ts",
          originalFile: "HUGE_ORIGINAL_FILE_BLOB_THAT_SHOULD_BE_STRIPPED",
          structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-const a = 1;", "+const a = 2;"] }],
        },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-edit", content: "Updated src/app.ts" }] },
      },
      {
        ...base, uuid: "tr-img", parentUuid: "tr-edit", type: "user", timestamp: "2026-05-01T10:00:04.500Z",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-img", content: "Image read" }] },
      },
      {
        ...base, uuid: "tr-web", parentUuid: "tr-img", type: "user", timestamp: "2026-05-01T10:00:05.000Z",
        toolUseResult: { query: "t3 code v2 schema", results: [{ title: "T3 Code", url: "https://example.com/t3" }] },
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-web", content: "1 result" }] },
      },
      {
        ...base, uuid: "tr-todo", parentUuid: "tr-web", type: "user", timestamp: "2026-05-01T10:00:05.500Z",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-todo", content: "ok" }, { type: "tool_result", tool_use_id: "tu-plan", content: "ok" }] },
      },
      // Compaction boundary with 5ms clock skew earlier than its logicalParentUuid!
      {
        ...base, uuid: "cb-1", parentUuid: null, logicalParentUuid: "tr-todo",
        type: "system", subtype: "compact_boundary", timestamp: "2026-05-01T10:00:05.495Z",
        compactMetadata: { trigger: "auto", preTokens: 180000, postTokens: 24000 },
      },
      {
        ...base, uuid: "cs-1", parentUuid: "cb-1", type: "user", timestamp: "2026-05-01T10:00:05.600Z",
        isCompactSummary: true,
        message: { role: "user", content: "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nWe fixed src/app.ts and inspected diagram.png." },
      },
      // Local command wrapper (caveat + /model + stdout notice)
      { ...base, uuid: "lc-cav", parentUuid: "cs-1", type: "user", isMeta: true, timestamp: "2026-05-01T10:00:05.700Z", message: { role: "user", content: "<local-command-caveat>ignore me</local-command-caveat>" } },
      { ...base, uuid: "lc-out", parentUuid: "lc-cav", type: "user", timestamp: "2026-05-01T10:00:05.800Z", message: { role: "user", content: "<local-command-stdout>Set model to claude-opus-5-5</local-command-stdout>" } },
      // Final assistant answer for Turn 1
      {
        ...base, uuid: "a1-done", parentUuid: "lc-out", type: "assistant", timestamp: "2026-05-01T10:00:06.000Z",
        message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "All fixed and verified with searchable keyword xylophone42." }], stop_reason: "end_turn" },
      },
      // Orphan task-notification side branch (must NOT create a second branch!)
      {
        ...base, uuid: "orphan-notif", parentUuid: "a1", type: "user", timestamp: "2026-05-01T10:00:03.500Z",
        message: { role: "user", content: "<task-notification><task-id>bg-0</task-id><status>completed</status><summary>Orphan bg</summary></task-notification>" },
      },
      // Turn 2: two back-to-back task notifications coalesced into one wake turn
      {
        ...base, uuid: "notif-1", parentUuid: "a1-done", type: "user", timestamp: "2026-05-01T10:00:10.000Z",
        message: { role: "user", content: "<task-notification><task-id>bg-1</task-id><status>completed</status><summary>Agent reviewer finished</summary><result>LGTM secretnotif99</result></task-notification>" },
      },
      {
        ...base, uuid: "notif-2", parentUuid: "notif-1", type: "user", timestamp: "2026-05-01T10:00:11.000Z",
        message: { role: "user", content: "<task-notification><task-id>bg-2</task-id><status>failed</status><summary>Background test runner failed</summary><result>1 test failed</result></task-notification>" },
      },
      {
        ...base, uuid: "a2", parentUuid: "notif-2", type: "assistant", timestamp: "2026-05-01T10:00:12.000Z",
        message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "Acknowledged notifications." }], stop_reason: "end_turn" },
      },
      // Turn 3: synthetic usage-limit error (must NOT overwrite thread model with <synthetic>)
      {
        ...base, uuid: "u3", parentUuid: "a2", type: "user", timestamp: "2026-05-01T10:00:20.000Z",
        message: { role: "user", content: "Run another check" },
      },
      {
        ...base, uuid: "a3-synth", parentUuid: "u3", type: "assistant", timestamp: "2026-05-01T10:00:21.000Z",
        isApiErrorMessage: true,
        message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "You've hit your usage limit" }], stop_reason: "stop_sequence" },
      },
      { ...base, type: "custom-title", customTitle: "V2 Native Full Fidelity Test" },
    ]);

    const source = new ClaudeSource();
    const summaries = await source.discover({ workspace });
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.branches).toBe(1);
    expect(summaries[0]!.title).toBe("V2 Native Full Fidelity Test");

    const conversation = await source.load(summaries[0]!, { workspace });
    expect(conversation.threads).toHaveLength(1);
    const thread = conversation.threads[0]!;
    expect(thread.model).toBe("claude-opus-5-5");
    expect(thread.turns).toHaveLength(3);
    expect(thread.turns[0]!.user.text).toBe("Fix the PowerShell build script and inspect screenshot");
    expect(thread.turns[1]!.triggerKind).toBe("notification");
    expect(thread.turns[1]!.additionalNotifications).toHaveLength(1);
    expect(thread.turns[2]!.status).toBe("failed");

    const paths = createV2Target(root);
    const result = await importConversations([{ conversation, resume: true }], paths, { dryRun: false, resume: true });
    expect(result.schemaFormat).toBe("v2");
    expect(result.status).toBe("imported");
    expect(result.results[0]!.status).toBe("imported");
    expect(result.results[0]!.attachments).toBe(1);

    // Verify idempotent re-import
    const second = await importConversations([{ conversation, resume: true }], paths, { dryRun: false, resume: true });
    expect(second.status).toBe("already-imported");

    // Inspect SQLite v2 projections, triggers, FTS5, positions, and metadata
    const db = new Database(paths.dbPath, { readonly: true });
    try {
      expect(projectionBacklog(db).backlog).toBe(0);

      const evVersions = db.prepare("SELECT DISTINCT application_event_version v FROM orchestration_events").all() as Array<{ v: number }>;
      expect(evVersions).toEqual([{ v: 2 }]);

      const threadRow = db.prepare("SELECT * FROM orchestration_v2_projection_threads WHERE thread_id = ?").get(result.results[0]!.threadId) as Record<string, unknown>;
      expect(threadRow.title).toBe("V2 Native Full Fidelity Test");
      expect(threadRow.active_provider_thread_id).toContain(sessionId);

      const provThread = db.prepare("SELECT payload_json FROM orchestration_v2_projection_provider_threads WHERE thread_id = ?").get(result.results[0]!.threadId) as { payload_json: string };
      const ptObj = JSON.parse(provThread.payload_json) as Record<string, unknown>;
      expect(ptObj.nativeThreadRef).toEqual({ driver: "claudeAgent", nativeId: sessionId, strength: "strong" });
      expect(ptObj.firstRunOrdinal).toBe(1);
      expect(ptObj.lastRunOrdinal).toBe(3);

      const runs = db.prepare("SELECT ordinal, status FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY ordinal").all(result.results[0]!.threadId) as Array<{ ordinal: number; status: string }>;
      expect(runs).toEqual([
        { ordinal: 1, status: "completed" },
        { ordinal: 2, status: "completed" },
        { ordinal: 3, status: "failed" },
      ]);

      const turnItems = db.prepare("SELECT type, status, inline_work_output, payload_json FROM orchestration_v2_projection_turn_items WHERE thread_id = ? ORDER BY ordinal").all(result.results[0]!.threadId) as Array<{ type: string; status: string; inline_work_output: number; payload_json: string }>;
      const types = turnItems.map((row) => row.type);
      expect(types).toEqual(expect.arrayContaining([
        "user_message", "error", "reasoning", "command_execution", "file_change",
        "dynamic_tool", "web_search", "todo_list", "proposed_plan", "compaction",
        "system_notice", "assistant_message", "notification",
      ]));

      // Verify PowerShell exitCode & failure flag
      const cmdItem = JSON.parse(turnItems.find((i) => i.type === "command_execution")!.payload_json) as Record<string, unknown>;
      expect(cmdItem.exitCode).toBe(1);
      expect(cmdItem.outputIndicatesFailure).toBe(true);

      // Verify Edit diff and no originalFile bloat
      const fileItem = JSON.parse(turnItems.find((i) => i.type === "file_change")!.payload_json) as Record<string, unknown>;
      expect(fileItem.fileName).toBe("src/app.ts");
      expect(fileItem.additions).toBe(1);
      expect(fileItem.deletions).toBe(1);
      expect(String(fileItem.diffStr)).not.toContain("HUGE_ORIGINAL_FILE_BLOB");

      // Verify Read(image) sets viewedImagePath + inline_work_output = 1
      const imgRead = turnItems.find((i) => i.type === "dynamic_tool" && i.inline_work_output === 1);
      expect(imgRead).toBeDefined();
      expect(JSON.parse(imgRead!.payload_json).viewedImagePath).toBe("docs/diagram.png");

      // Verify compaction summary attached + token counts preserved
      const compactItem = JSON.parse(turnItems.find((i) => i.type === "compaction")!.payload_json) as Record<string, unknown>;
      expect(compactItem.beforeTokenCount).toBe(180000);
      expect(compactItem.afterTokenCount).toBe(24000);
      expect(String(compactItem.summary)).toContain("We fixed src/app.ts");

      // Verify plans table populated (todo_list + proposed_plan)
      const planRows = db.prepare("SELECT kind FROM orchestration_v2_projection_plans WHERE thread_id = ?").all(result.results[0]!.threadId) as Array<{ kind: string }>;
      expect(planRows.map((p) => p.kind).sort()).toEqual(["proposed_plan", "todo_list"]);

      // Verify positions table count matches turn items
      const posCount = (db.prepare("SELECT COUNT(*) c FROM orchestration_v2_turn_item_positions WHERE thread_id = ?").get(result.results[0]!.threadId) as { c: number }).c;
      expect(posCount).toBe(turnItems.length);

      // Verify SQLite triggers populated thread_item_counts
      const counts = db.prepare("SELECT item_count FROM orchestration_v2_projection_thread_item_counts WHERE thread_id = ?").get(result.results[0]!.threadId) as { item_count: number };
      expect(counts.item_count).toBe(turnItems.length);

      // Verify FTS5 trigger indexed assistant & user messages, and excluded agent notifications!
      const ftsHit = db.prepare("SELECT rowid FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH 'xylophone42'").all();
      expect(ftsHit).toHaveLength(1);
      const ftsNotif = db.prepare("SELECT rowid FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH 'secretnotif99'").all();
      expect(ftsNotif).toHaveLength(0);

      // Verify image file written to attachments directory
      const userMsg = JSON.parse(turnItems.find((i) => i.type === "user_message")!.payload_json) as { attachments: Array<{ id: string }> };
      expect(userMsg.attachments).toHaveLength(1);
      expect(existsSync(join(paths.attachmentsDir, `${userMsg.attachments[0]!.id}.png`))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("supports >1000 events without hitting the v1 900-event cap, plus sync and replace on v2", async () => {
    const root = await mkdtemp(join(tmpdir(), "t3-import-v2-lifecycle-"));
    process.env.T3_IMPORT_LEDGER_DIR = join(root, "ledger");
    const workspace = join(root, "workspace");
    mkdirSync(workspace, { recursive: true });
    const paths = createV2Target(root);

    // Build a 120-turn Codex thread (>1,500 v2 events — well above the v1 900-event cap)
    const baseThread = canonicalThread(workspace);
    baseThread.turns = Array.from({ length: 120 }, (_, i) => ({
      id: `turn-${i + 1}`,
      startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i * 3)).toISOString(),
      completedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i * 3 + 2)).toISOString(),
      status: "completed" as const,
      user: { sourceId: `user-${i + 1}`, role: "user" as const, text: `Prompt ${i + 1}`, timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i * 3)).toISOString(), attachments: [] },
      assistant: [{ sourceId: `asst-${i + 1}`, role: "assistant" as const, text: `Reply ${i + 1}`, timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i * 3 + 1)).toISOString(), attachments: [] }],
      activities: [{ sourceId: `cmd-${i + 1}`, tone: "tool" as const, kind: "tool.completed", summary: "Command", timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i * 3 + 1)).toISOString(), payload: { itemType: "command_execution", status: "completed", data: { item: { name: "shell_command", input: { command: `echo ${i + 1}` }, output: `${i + 1}` } } } }],
      plans: [],
    }));
    baseThread.updatedAt = baseThread.turns.at(-1)!.completedAt!;

    const imported = await importConversations(
      [{ conversation: canonicalConversation(workspace, baseThread), resume: true }],
      paths,
      { dryRun: false, resume: true },
    );
    expect(imported.status).toBe("imported");
    expect(imported.results[0]!.events).toBeGreaterThan(1000);
    const originalThreadId = imported.results[0]!.threadId;

    // Sync: add turn 121 + update title
    const extendedThread = {
      ...baseThread,
      title: "Updated V2 Codex Title",
      turns: [
        ...baseThread.turns,
        {
          id: "turn-121",
          startedAt: "2026-01-01T01:00:00.000Z",
          completedAt: "2026-01-01T01:00:02.000Z",
          status: "completed" as const,
          user: { sourceId: "user-121", role: "user" as const, text: "Prompt 121", timestamp: "2026-01-01T01:00:00.000Z", attachments: [] },
          assistant: [{ sourceId: "asst-121", role: "assistant" as const, text: "Reply 121", timestamp: "2026-01-01T01:00:01.000Z", attachments: [] }],
          activities: [],
          plans: [],
        },
      ],
      updatedAt: "2026-01-01T01:00:02.000Z",
    };

    const synced = await syncConversations(
      [{ conversation: canonicalConversation(workspace, extendedThread) }],
      paths,
      { dryRun: false },
    );
    expect(synced.schemaFormat).toBe("v2");
    expect(synced.status).toBe("synced");
    expect(synced.results[0]!.turnsAdded).toBe(1);
    expect(synced.results[0]!.titleAction).toBe("updated");

    // Repeated sync is a no-op
    const syncedAgain = await syncConversations(
      [{ conversation: canonicalConversation(workspace, extendedThread) }],
      paths,
      { dryRun: false },
    );
    expect(syncedAgain.status).toBe("up-to-date");

    // Replace: soft-deletes original thread, creates replacement thread with collision-free IDs, transfers provider thread
    const replaced = await replaceConversations(
      [{ conversation: canonicalConversation(workspace, extendedThread) }],
      paths,
      { dryRun: false },
    );
    expect(replaced.schemaFormat).toBe("v2");
    expect(replaced.status).toBe("replaced");
    expect(replaced.results[0]!.oldThreadId).toBe(originalThreadId);
    expect(replaced.results[0]!.newThreadId).toBeTruthy();
    expect(replaced.results[0]!.newThreadId).not.toBe(originalThreadId);
    expect(replaced.results[0]!.resumeTransferred).toBe(true);

    // Repeated replace is already-current
    const replacedAgain = await replaceConversations(
      [{ conversation: canonicalConversation(workspace, extendedThread) }],
      paths,
      { dryRun: false },
    );
    expect(replacedAgain.status).toBe("already-current");

    const db = new Database(paths.dbPath, { readonly: true });
    try {
      expect(projectionBacklog(db).backlog).toBe(0);
      const oldRow = db.prepare("SELECT deleted_at FROM orchestration_v2_projection_threads WHERE thread_id = ?").get(originalThreadId) as { deleted_at: string | null };
      expect(oldRow.deleted_at).toBeTruthy();
      const newRow = db.prepare("SELECT title, deleted_at FROM orchestration_v2_projection_threads WHERE thread_id = ?").get(replaced.results[0]!.newThreadId!) as { title: string; deleted_at: string | null };
      expect(newRow.title).toBe("Updated V2 Codex Title");
      expect(newRow.deleted_at).toBeNull();
      const newRuns = (db.prepare("SELECT COUNT(*) c FROM orchestration_v2_projection_runs WHERE thread_id = ?").get(replaced.results[0]!.newThreadId!) as { c: number }).c;
      expect(newRuns).toBe(121);
    } finally {
      db.close();
    }
  });

  it("imports a full-fidelity streaming Codex rollout natively into v2 with structured item_completed, diffs, image views, compaction, subagent notifications, and dedup", async () => {
    const root = await mkdtemp(join(tmpdir(), "t3-import-v2-codex-rich-"));
    process.env.T3_IMPORT_LEDGER_DIR = join(root, "ledger");
    const codexHome = join(root, "codex");
    const workspace = join(root, "workspace");
    const sessionsDir = join(codexHome, "sessions", "2026", "11", "20");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(sessionsDir, { recursive: true });
    process.env.CODEX_HOME = codexHome;
    process.env.CODEX_BIN = join(root, "missing-codex-bin");

    const localPng = join(workspace, "capture.png");
    writeFileSync(localPng, Buffer.from(TINY_PNG_BASE64, "base64"));

    const sessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const subagentId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    jsonl(join(codexHome, "session_index.jsonl"), [
      { id: sessionId, thread_name: "Codex V2 Full Fidelity", updated_at: "2026-11-20T10:05:00.000Z" },
    ]);
    // Subagent rollout must be excluded from top-level discovery
    jsonl(join(sessionsDir, `rollout-${subagentId}.jsonl`), [
      {
        timestamp: "2026-11-20T10:00:00.000Z", type: "session_meta",
        payload: { id: subagentId, cwd: workspace, source: { subagent: { thread_spawn: { parent_thread_id: sessionId } } } },
      },
    ]);
    jsonl(join(sessionsDir, `rollout-${sessionId}.jsonl`), [
      {
        timestamp: "2026-11-20T10:00:00.000Z", type: "session_meta",
        payload: { id: sessionId, cwd: workspace, thread_source: "user", git: { branch: "feat/codex-v2" } },
      },
      { timestamp: "2026-11-20T10:00:00.100Z", type: "world_state", payload: { full: true, state: {} } },
      {
        timestamp: "2026-11-20T10:00:00.200Z", type: "turn_context",
        payload: { cwd: workspace, model: "gpt-6.2-sol", effort: "high" },
      },
      // Turn 1: real human prompt with local image + data URL image + internal synthetic prompt filtered out
      { timestamp: "2026-11-20T10:00:01.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
      {
        timestamp: "2026-11-20T10:00:01.050Z", type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<codex_internal_context source=\"goal\">hidden internal goal</codex_internal_context>" }] },
      },
      {
        timestamp: "2026-11-20T10:00:01.100Z", type: "response_item",
        payload: {
          type: "message", role: "user", id: "u-msg-1",
          content: [
            { type: "input_text", text: "Check the failing command and update README" },
            { type: "local_image", path: localPng },
            { type: "input_image", image_url: `data:image/png;base64,${TINY_PNG_BASE64}` },
          ],
        },
      },
      // Duplicate reasoning across response_item and item_completed (must deduplicate by id)
      {
        timestamp: "2026-11-20T10:00:01.500Z", type: "response_item",
        payload: { type: "reasoning", id: "rs-1", summary: [{ type: "summary_text", text: "**Inspecting failing command**" }] },
      },
      {
        timestamp: "2026-11-20T10:00:01.600Z", type: "event_msg",
        payload: { type: "item_completed", turn_id: "turn-1", item: { type: "Reasoning", id: "rs-1", summary_text: ["**Inspecting failing command**"] } },
      },
      // Modern Codex JS `exec` wrapper whose inner calls arrive via structured item_completed
      {
        timestamp: "2026-11-20T10:00:02.000Z", type: "response_item",
        payload: { type: "custom_tool_call", call_id: "exec-wrap-1", name: "exec", input: "await tools.exec_command(...)" },
      },
      {
        timestamp: "2026-11-20T10:00:02.200Z", type: "event_msg",
        payload: {
          type: "item_completed", turn_id: "turn-1",
          item: {
            type: "CommandExecution", id: "cmd-1",
            command: ["pwsh.exe", "-Command", "npm test"],
            parsed_cmd: [{ type: "test", cmd: "npm test" }],
            status: "failed", aggregated_output: "1 test failed", exit_code: 1,
          },
        },
      },
      {
        timestamp: "2026-11-20T10:00:02.400Z", type: "event_msg",
        payload: {
          type: "item_completed", turn_id: "turn-1",
          item: {
            type: "FileChange", id: "fc-1", status: "completed",
            changes: { "README.md": { type: "update", unified_diff: "@@ -1,1 +1,1 @@\n-old\n+new" } },
          },
        },
      },
      {
        timestamp: "2026-11-20T10:00:02.600Z", type: "event_msg",
        payload: { type: "item_completed", turn_id: "turn-1", item: { type: "ImageView", id: "img-1", path: "file:///E:/proj/demo/shot.png" } },
      },
      {
        timestamp: "2026-11-20T10:00:02.800Z", type: "event_msg",
        payload: {
          type: "item_completed", turn_id: "turn-1",
          item: { type: "McpToolCall", id: "mcp-1", server: "codex_apps", tool: "search_docs", arguments: "{\"q\":\"v2\"}", status: "completed", result: { content: [{ type: "text", text: "found docs" }] } },
        },
      },
      {
        timestamp: "2026-11-20T10:00:03.000Z", type: "response_item",
        payload: { type: "custom_tool_call_output", call_id: "exec-wrap-1", output: "Script completed" },
      },
      // Polling wait call (filtered out of orderedItems)
      { timestamp: "2026-11-20T10:00:03.100Z", type: "response_item", payload: { type: "function_call", call_id: "wait-1", name: "wait", arguments: "{\"cell_id\":\"1\",\"yield_time_ms\":1000}" } },
      { timestamp: "2026-11-20T10:00:03.200Z", type: "response_item", payload: { type: "function_call_output", call_id: "wait-1", output: "running" } },
      // Plan update -> todo_list
      {
        timestamp: "2026-11-20T10:00:03.300Z", type: "response_item",
        payload: { type: "function_call", call_id: "plan-1", name: "update_plan", arguments: JSON.stringify({ explanation: "Fix steps", plan: [{ step: "Patch README", status: "completed" }] }) },
      },
      { timestamp: "2026-11-20T10:00:03.400Z", type: "response_item", payload: { type: "function_call_output", call_id: "plan-1", output: "ok" } },
      // Compaction pair: ContextCompaction + top-level compacted summary
      { timestamp: "2026-11-20T10:00:03.500Z", type: "event_msg", payload: { type: "item_completed", turn_id: "turn-1", item: { type: "ContextCompaction", id: "cmp-1" } } },
      { timestamp: "2026-11-20T10:00:03.600Z", type: "compacted", payload: { message: "Another language model started to solve this problem. Here is the summary: updated README.md." } },
      // Async progress message (arrives via item_completed[AgentMessage])
      {
        timestamp: "2026-11-20T10:00:03.700Z", type: "event_msg",
        payload: { type: "item_completed", turn_id: "turn-1", item: { type: "AgentMessage", id: "async-1", delivery: "async", content: [{ type: "Text", text: "Async update: README updated." }] } },
      },
      // Final assistant message (both response_item and item_completed with same id -> deduplicated)
      {
        timestamp: "2026-11-20T10:00:04.000Z", type: "response_item",
        payload: { type: "message", role: "assistant", id: "asst-1", content: [{ type: "output_text", text: "Done updating README with codexkeyword77." }] },
      },
      {
        timestamp: "2026-11-20T10:00:04.050Z", type: "event_msg",
        payload: { type: "item_completed", turn_id: "turn-1", item: { type: "AgentMessage", id: "asst-1", content: [{ type: "Text", text: "Done updating README with codexkeyword77." }] } },
      },
      {
        timestamp: "2026-11-20T10:00:04.100Z", type: "event_msg",
        payload: { type: "token_count", info: { last_token_usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 120, reasoning_output_tokens: 40, total_tokens: 620 }, model_context_window: 256000 } },
      },
      { timestamp: "2026-11-20T10:00:04.200Z", type: "token_usage_record", payload: { usage: {} } },
      { timestamp: "2026-11-20T10:00:04.500Z", type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1" } },
      // Turn 2: subagent-triggered turn with agent_message (no human prompt)
      { timestamp: "2026-11-20T10:01:00.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "turn-2" } },
      {
        timestamp: "2026-11-20T10:01:00.100Z", type: "response_item",
        payload: { type: "agent_message", id: "amsg-1", author: "/root/reviewer", recipient: "/root", content: [{ type: "input_text", text: "Review passed cleanly" }] },
      },
      {
        timestamp: "2026-11-20T10:01:01.000Z", type: "response_item",
        payload: { type: "message", role: "assistant", id: "asst-2", content: [{ type: "output_text", text: "Subagent review confirmed." }] },
      },
      { timestamp: "2026-11-20T10:01:02.000Z", type: "event_msg", payload: { type: "task_complete", turn_id: "turn-2" } },
    ]);

    const adapter = new CodexSource();
    const summaries = await adapter.discover({ workspace });
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.id).toBe(sessionId);

    const conversation = await adapter.load(summaries[0]!, { workspace });
    await adapter.dispose();
    const thread = conversation.threads[0]!;
    expect(thread.gitBranch).toBe("feat/codex-v2");
    expect(thread.model).toBe("gpt-6.2-sol");
    expect(thread.turns).toHaveLength(2);
    expect(thread.turns[0]!.user.attachments).toHaveLength(2);
    expect(thread.turns[1]!.triggerKind).toBe("notification");

    const paths = createV2Target(root);
    const result = await importConversations([{ conversation, resume: true }], paths, { dryRun: false, resume: true });
    expect(result.schemaFormat).toBe("v2");
    expect(result.status).toBe("imported");
    expect(result.results[0]!.attachments).toBe(2);

    const db = new Database(paths.dbPath, { readonly: true });
    try {
      expect(projectionBacklog(db).backlog).toBe(0);
      const turnItems = db.prepare("SELECT type, status, inline_work_output, payload_json FROM orchestration_v2_projection_turn_items WHERE thread_id = ? ORDER BY ordinal").all(result.results[0]!.threadId) as Array<{ type: string; status: string; inline_work_output: number; payload_json: string }>;

      // Reasoning deduplicated to 1, assistant messages = 3 (async + final turn 1 + final turn 2)
      expect(turnItems.filter((i) => i.type === "reasoning")).toHaveLength(1);
      expect(turnItems.filter((i) => i.type === "assistant_message")).toHaveLength(3);

      // CommandExecution has clean command & exitCode = 1
      const cmd = JSON.parse(turnItems.find((i) => i.type === "command_execution")!.payload_json) as Record<string, unknown>;
      expect(cmd.input).toBe("npm test");
      expect(cmd.exitCode).toBe(1);
      expect(cmd.outputIndicatesFailure).toBe(true);

      // FileChange has unified diff & additions/deletions
      const fc = JSON.parse(turnItems.find((i) => i.type === "file_change")!.payload_json) as Record<string, unknown>;
      expect(fc.fileName).toBe("README.md");
      expect(fc.additions).toBe(1);
      expect(fc.deletions).toBe(1);

      // ImageView has viewedImagePath without file:/// prefix + inline_work_output = 1
      const imgView = turnItems.find((i) => i.type === "dynamic_tool" && i.inline_work_output === 1);
      expect(imgView).toBeDefined();
      expect(JSON.parse(imgView!.payload_json).viewedImagePath).toBe("E:/proj/demo/shot.png");

      // Compaction has summary attached from top-level compacted row
      const cmp = JSON.parse(turnItems.find((i) => i.type === "compaction")!.payload_json) as Record<string, unknown>;
      expect(String(cmp.summary)).toContain("updated README.md");

      // Subagent notification turn created natively
      const notif = JSON.parse(turnItems.find((i) => i.type === "notification")!.payload_json) as Record<string, unknown>;
      expect(notif.summary).toBe("Agent message from /root/reviewer");

      // FTS5 indexed final answer
      const ftsHit = db.prepare("SELECT rowid FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH 'codexkeyword77'").all();
      expect(ftsHit).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("deduplicates Claude sessions appearing in multiple project-slug directories and allows live v2 imports only with allowRunning", async () => {
    const root = await mkdtemp(join(tmpdir(), "t3-import-v2-live-"));
    process.env.T3_IMPORT_LEDGER_DIR = join(root, "ledger");
    const claudeHome = join(root, "claude");
    const workspace = join(root, "workspace_v2");
    const oldSlugDir = join(claudeHome, "projects", "workspace_v2");
    const newSlugDir = join(claudeHome, "projects", "workspace-v2");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(oldSlugDir, { recursive: true });
    mkdirSync(newSlugDir, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = claudeHome;

    const sessionId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const base = { sessionId, cwd: workspace, isSidechain: false };
    jsonl(join(oldSlugDir, `${sessionId}.jsonl`), [
      { ...base, uuid: "u1", parentUuid: null, type: "user", timestamp: "2026-11-01T00:00:00.000Z", message: { role: "user", content: "First prompt" } },
      { ...base, uuid: "a1", parentUuid: "u1", type: "assistant", timestamp: "2026-11-01T00:00:01.000Z", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "First answer" }], stop_reason: "end_turn" } },
    ]);
    jsonl(join(newSlugDir, `${sessionId}.jsonl`), [
      { ...base, uuid: "u1", parentUuid: null, type: "user", timestamp: "2026-11-01T00:00:00.000Z", message: { role: "user", content: "First prompt" } },
      { ...base, uuid: "a1", parentUuid: "u1", type: "assistant", timestamp: "2026-11-01T00:00:01.000Z", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "First answer" }], stop_reason: "end_turn" } },
      { ...base, uuid: "u2", parentUuid: "a1", type: "user", timestamp: "2026-11-05T00:00:00.000Z", message: { role: "user", content: "Second prompt" } },
      { ...base, uuid: "a2", parentUuid: "u2", type: "assistant", timestamp: "2026-11-05T00:00:01.000Z", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "Second answer" }], stop_reason: "end_turn" } },
    ]);

    const source = new ClaudeSource();
    const summaries = await source.discover({ workspace });
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.path).toBe(join(newSlugDir, `${sessionId}.jsonl`));

    const conversation = await source.load(summaries[0]!, { workspace });
    expect(conversation.threads[0]!.turns).toHaveLength(2);

    // Live v2 database: rejected without allowRunning, succeeds with allowRunning
    const v2Paths = createV2Target(join(root, "t3-v2"));
    writeFileSync(v2Paths.runtimeStatePath, JSON.stringify({ pid: process.pid }));
    await expect(
      importConversations([{ conversation, resume: true }], v2Paths, { dryRun: false, resume: true }),
    ).rejects.toMatchObject({ exitCode: 4 });
    const liveV2 = await importConversations([{ conversation, resume: true }], v2Paths, {
      dryRun: false,
      resume: true,
      allowRunning: true,
    });
    expect(liveV2.status).toBe("imported");
    expect(liveV2.results[0]!.turns).toBe(2);

    // Live v1 database: still fails closed even with allowRunning
    const v1Paths = createTarget(join(root, "t3-v1"), 53);
    writeFileSync(v1Paths.runtimeStatePath, JSON.stringify({ pid: process.pid }));
    await expect(
      importConversations([{ conversation, resume: true }], v1Paths, { dryRun: false, resume: true, allowRunning: true }),
    ).rejects.toMatchObject({ exitCode: 4 });
  });

  it("remaps imported sessions to another target workspace or existing target project ID", async () => {
    const root = await mkdtemp(join(tmpdir(), "t3-import-v2-remap-"));
    process.env.T3_IMPORT_LEDGER_DIR = join(root, "ledger");
    const oldWorkspace = join(root, "old-location");
    const newWorkspace = join(root, "new-location");
    mkdirSync(oldWorkspace, { recursive: true });
    mkdirSync(newWorkspace, { recursive: true });
    const paths = createV2Target(root);

    // 1. Remap via targetWorkspace
    const thread1 = canonicalThread(oldWorkspace);
    const first = await importConversations(
      [{ conversation: canonicalConversation(oldWorkspace, thread1), resume: true }],
      paths,
      { dryRun: false, resume: true, targetWorkspace: newWorkspace },
    );
    expect(first.status).toBe("imported");
    expect(first.results[0]!.warnings.some((w) => w.includes("Remapped target project workspace"))).toBe(true);
    const createdProjectId = first.results[0]!.projectId;

    const db = new Database(paths.dbPath, { readonly: true });
    try {
      const proj = db.prepare("SELECT workspace_root FROM projection_projects WHERE project_id = ?").get(createdProjectId) as { workspace_root: string };
      expect(proj.workspace_root).toBe(newWorkspace);
    } finally {
      db.close();
    }

    // 2. Attach a second session directly via targetProjectId
    const thread2 = {
      ...canonicalThread(oldWorkspace),
      sourceSessionId: "22222222-2222-4222-8222-222222222222",
      sourceKey: "codex:22222222-2222-4222-8222-222222222222",
    };
    const second = await importConversations(
      [{ conversation: canonicalConversation(oldWorkspace, thread2), resume: true }],
      paths,
      { dryRun: false, resume: true, targetProjectId: createdProjectId },
    );
    expect(second.status).toBe("imported");
    expect(second.results[0]!.projectId).toBe(createdProjectId);

    // 3. Nonexistent targetProjectId fails closed
    const thread3 = {
      ...canonicalThread(oldWorkspace),
      sourceSessionId: "33333333-3333-4333-8333-333333333333",
      sourceKey: "codex:33333333-3333-4333-8333-333333333333",
    };
    await expect(
      importConversations(
        [{ conversation: canonicalConversation(oldWorkspace, thread3), resume: true }],
        paths,
        { dryRun: false, resume: true, targetProjectId: "missing-project-id" },
      ),
    ).rejects.toMatchObject({ exitCode: 4 });
  });
});
