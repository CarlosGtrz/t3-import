import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { createInterface } from "node:readline";

export interface JsonlSnapshot {
  rows: unknown[];
  fingerprint: string;
  mtimeMs: number;
  size: number;
}

export interface JsonlStreamResult {
  fingerprint: string;
  mtimeMs: number;
  size: number;
  lineCount: number;
}

async function streamOnce(
  path: string,
  onLine: (line: string, lineNumber: number) => void,
  computeFingerprint: boolean,
): Promise<JsonlStreamResult> {
  const before = statSync(path);
  const hash = computeFingerprint ? createHash("sha256") : undefined;
  let lineCount = 0;
  const lines = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    if (hash) {
      hash.update(line);
      hash.update("\n");
    }
    onLine(line, lineCount);
    lineCount += 1;
  }
  const after = statSync(path);
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new Error("SOURCE_CHANGED_DURING_READ");
  }
  return { fingerprint: hash ? hash.digest("hex") : "", mtimeMs: after.mtimeMs, size: after.size, lineCount };
}

/**
 * Streams a JSONL file line-by-line with an incremental SHA-256 fingerprint.
 * Retries once if the file changes during read, without concatenating the
 * entire file into a single V8 string (preventing RangeError/OOM on 400MB+ transcripts).
 */
export async function streamStableJsonl(
  path: string,
  onLine: (line: string, lineNumber: number) => void,
  onReset?: () => void,
  computeFingerprint = true,
): Promise<JsonlStreamResult> {
  try {
    return await streamOnce(path, onLine, computeFingerprint);
  } catch (error) {
    if (error instanceof Error && error.message === "SOURCE_CHANGED_DURING_READ") {
      onReset?.();
      return streamOnce(path, onLine, computeFingerprint);
    }
    throw error;
  }
}

export async function readStableJsonl(path: string): Promise<JsonlSnapshot> {
  const rows: unknown[] = [];
  const result = await streamStableJsonl(
    path,
    (line) => {
      try {
        rows.push(JSON.parse(line));
      } catch (error) {
        throw new Error(`Invalid JSONL in ${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    () => {
      rows.length = 0;
    },
  );
  return { rows, fingerprint: result.fingerprint, mtimeMs: result.mtimeMs, size: result.size };
}
