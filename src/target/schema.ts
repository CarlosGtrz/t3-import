import Database from "better-sqlite3";
import { existsSync, readFileSync } from "node:fs";
import type { SchemaFormat, TargetPaths } from "../core/types.js";
import { compatibilityError, safetyError } from "../core/errors.js";
import { isObject, stringValue } from "../core/util.js";

export const SUPPORTED_MIGRATIONS = [40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53] as const;
export const MIN_V2_MIGRATION = 54;

const REQUIRED_V1_COLUMNS: Record<string, string[]> = {
  orchestration_events: ["sequence", "event_id", "aggregate_kind", "stream_id", "stream_version", "event_type", "occurred_at", "actor_kind", "payload_json", "metadata_json"],
  projection_projects: ["project_id", "workspace_root", "deleted_at"],
  projection_state: ["projector", "last_applied_sequence"],
  provider_session_runtime: ["thread_id", "provider_name", "provider_instance_id", "adapter_key", "runtime_mode", "status", "last_seen_at", "resume_cursor_json", "runtime_payload_json"],
};

const REQUIRED_V2_COLUMNS: Record<string, string[]> = {
  orchestration_events: [
    "sequence", "event_id", "aggregate_kind", "stream_id", "stream_version",
    "event_type", "occurred_at", "actor_kind", "payload_json", "metadata_json",
    "application_event_version",
  ],
  projection_projects: ["project_id", "title", "workspace_root", "scripts_json", "created_at", "updated_at", "deleted_at"],
  orchestration_v2_projection_threads: [
    "thread_id", "project_id", "title", "default_provider", "runtime_mode",
    "interaction_mode", "active_provider_thread_id", "created_at", "updated_at",
    "archived_at", "deleted_at", "payload_json", "provider_instance_id",
  ],
  orchestration_v2_projection_provider_threads: [
    "provider_thread_id", "thread_id", "owner_node_id", "provider", "provider_session_id",
    "status", "first_run_ordinal", "last_run_ordinal", "updated_at", "payload_json",
    "driver", "provider_instance_id",
  ],
  orchestration_v2_projection_runs: [
    "run_id", "thread_id", "ordinal", "provider", "provider_thread_id", "status",
    "requested_at", "completed_at", "payload_json", "provider_instance_id",
  ],
  orchestration_v2_projection_run_attempts: [
    "attempt_id", "thread_id", "run_id", "attempt_ordinal", "root_node_id",
    "provider", "provider_thread_id", "provider_turn_id", "status", "payload_json",
    "provider_instance_id",
  ],
  orchestration_v2_projection_nodes: [
    "node_id", "thread_id", "run_id", "parent_node_id", "root_node_id", "kind",
    "status", "provider_thread_id", "provider_turn_id", "runtime_request_id",
    "checkpoint_scope_id", "started_at", "completed_at", "payload_json",
  ],
  orchestration_v2_projection_provider_turns: [
    "provider_turn_id", "thread_id", "provider_thread_id", "node_id", "run_attempt_id",
    "ordinal", "status", "started_at", "completed_at", "payload_json",
  ],
  orchestration_v2_projection_messages: [
    "message_id", "thread_id", "run_id", "node_id", "role", "streaming",
    "created_at", "updated_at", "payload_json", "search_text",
  ],
  orchestration_v2_projection_plans: [
    "plan_id", "thread_id", "run_id", "node_id", "kind", "status", "payload_json",
  ],
  orchestration_v2_projection_turn_items: [
    "turn_item_id", "thread_id", "run_id", "node_id", "provider_thread_id",
    "provider_turn_id", "parent_item_id", "ordinal", "type", "status",
    "updated_at", "payload_json", "inline_work_output",
  ],
  orchestration_v2_turn_item_positions: ["thread_id", "turn_item_id", "ordinal"],
  orchestration_v2_projection_metadata: ["projection_name", "schema_version", "last_sequence", "updated_at"],
};

function tableNames(db: Database.Database): Set<string> {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
  return new Set(tables.map((entry) => entry.name));
}

function hasAllRequiredColumns(db: Database.Database, names: Set<string>, spec: Record<string, string[]>): boolean {
  for (const [table, columns] of Object.entries(spec)) {
    if (!names.has(table)) return false;
    const available = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((entry) => entry.name));
    for (const column of columns) if (!available.has(column)) return false;
  }
  return true;
}

export function detectSchemaFormat(db: Database.Database): SchemaFormat {
  const names = tableNames(db);
  return names.has("orchestration_v2_projection_threads") && names.has("orchestration_v2_projection_turn_items")
    ? "v2"
    : "v1";
}

/** Read the current target version, including when recovering an absent ledger. */
export function targetMigration(db: Database.Database): number {
  const row = db.prepare("SELECT COALESCE(MAX(migration_id), 0) migration FROM effect_sql_migrations").get() as { migration: number };
  if (SUPPORTED_MIGRATIONS.some((migration) => migration === row.migration)) {
    return row.migration;
  }
  const names = tableNames(db);
  if (row.migration >= MIN_V2_MIGRATION && hasAllRequiredColumns(db, names, REQUIRED_V2_COLUMNS)) {
    return row.migration;
  }
  throw compatibilityError(`Unsupported T3 schema migration ${row.migration}; supported migrations are 40–53.`);
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function originResponds(origin: string): Promise<boolean> {
  try {
    const response = await fetch(origin, { signal: AbortSignal.timeout(700) });
    return response.status > 0;
  } catch {
    return false;
  }
}

export interface RuntimeState {
  exists: boolean;
  live: boolean;
  pid?: number;
  origin?: string;
  stale: boolean;
}

export async function inspectRuntime(paths: TargetPaths): Promise<RuntimeState> {
  if (!existsSync(paths.runtimeStatePath)) return { exists: false, live: false, stale: false };
  try {
    const value = JSON.parse(readFileSync(paths.runtimeStatePath, "utf8")) as unknown;
    if (!isObject(value)) return { exists: true, live: false, stale: true };
    const pid = typeof value.pid === "number" ? value.pid : undefined;
    const origin = stringValue(value.origin);
    const live = (pid !== undefined && pidAlive(pid)) || (origin !== undefined && await originResponds(origin));
    return { exists: true, live, ...(pid !== undefined ? { pid } : {}), ...(origin ? { origin } : {}), stale: !live };
  } catch {
    return { exists: true, live: false, stale: true };
  }
}

export async function assertT3Closed(paths: TargetPaths): Promise<RuntimeState> {
  const runtime = await inspectRuntime(paths);
  if (runtime.live) throw safetyError(`T3 is running${runtime.pid ? ` (PID ${runtime.pid})` : ""}. Close T3 before importing.`);
  return runtime;
}

export interface SchemaInfo {
  schemaFormat: SchemaFormat;
  migration: number;
  integrity: string;
  eventCount: number;
  maxSequence: number;
}

export function validateTargetDatabase(db: Database.Database): SchemaInfo {
  const integrity = String(db.pragma("integrity_check", { simple: true }) ?? "unknown");
  if (integrity !== "ok") throw compatibilityError(`T3 database integrity check failed: ${integrity}`);
  const names = tableNames(db);
  if (!names.has("effect_sql_migrations")) throw compatibilityError("Not a compatible T3 database: missing migrations table.");

  const isV2 = names.has("orchestration_v2_projection_threads") && names.has("orchestration_v2_projection_turn_items");
  const required = isV2 ? REQUIRED_V2_COLUMNS : REQUIRED_V1_COLUMNS;
  for (const [table, columns] of Object.entries(required)) {
    if (!names.has(table)) throw compatibilityError(`Not a compatible T3 database: missing table '${table}'.`);
    const available = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((entry) => entry.name));
    for (const column of columns) if (!available.has(column)) throw compatibilityError(`Unsupported T3 schema: ${table}.${column} is missing.`);
  }
  const migration = targetMigration(db);
  const events = db.prepare("SELECT COUNT(*) count, COALESCE(MAX(sequence), 0) maxSequence FROM orchestration_events").get() as { count: number; maxSequence: number };
  return { schemaFormat: isV2 ? "v2" : "v1", migration, integrity, eventCount: events.count, maxSequence: events.maxSequence };
}
