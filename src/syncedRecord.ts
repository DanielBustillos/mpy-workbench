// What the board and the project held the last time they had the same bytes, per board
// path: [sha256, size]. Shared with the Claude plugin (plugin/mpywb/sync.py), which reads
// and writes the same file, so an upload from either one counts for both. No vscode
// import, so it is unit-tested.
//
// With it a file that differs can be told apart: changed here (the board still has the
// last synced copy), changed on the board (this side still has it), or both.
import * as fs from "node:fs";
import * as path from "node:path";

/** Relative to the workspace folder. */
export const SYNCED_FILE = path.join(".mpy-workbench", "synced.json");

/** Board path → [sha256, size]; size -1 when it was not known. */
export type SyncedRecord = Record<string, [string, number]>;

export function parseSynced(text: string): SyncedRecord {
  const out: SyncedRecord = {};
  let data: unknown;
  try { data = JSON.parse(text); } catch { return out; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return out;
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    if (Array.isArray(v) && typeof v[0] === "string" && Number.isInteger(v[1])) out[k] = [v[0].toLowerCase(), v[1] as number];
    else if (typeof v === "string") out[k] = [v.toLowerCase(), -1];
  }
  return out;
}

/** The record on disk with `updates` laid over it and `removed` (and what is under them) taken out. */
export function mergeSynced(onDisk: SyncedRecord, updates: SyncedRecord, removed: string[]): SyncedRecord {
  const out: SyncedRecord = { ...onDisk };
  for (const r of removed) {
    const under = r.replace(/\/$/, "") + "/";
    for (const k of Object.keys(out)) if (k === r || k.startsWith(under)) delete out[k];
  }
  Object.assign(out, updates);
  return out;
}

/** Same layout as the plugin writes (compact, sorted keys). */
export function serializeSynced(r: SyncedRecord): string {
  const sorted: SyncedRecord = {};
  for (const k of Object.keys(r).sort()) sorted[k] = r[k];
  return JSON.stringify(sorted);
}

export function readSyncedFile(workspaceDir: string): SyncedRecord | undefined {
  try {
    return parseSynced(fs.readFileSync(path.join(workspaceDir, SYNCED_FILE), "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Applies the changes to the file, re-reading it first so what the plugin wrote in the
 * meantime is kept. Only when the project's .mpy-workbench folder exists. Never throws.
 */
export function writeSyncedFile(workspaceDir: string, updates: SyncedRecord, removed: string[]): boolean {
  const file = path.join(workspaceDir, SYNCED_FILE);
  if (!fs.existsSync(path.dirname(file))) return false;
  try {
    const merged = mergeSynced(readSyncedFile(workspaceDir) ?? {}, updates, removed);
    const tmp = file + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, serializeSynced(merged));
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}
