// What each board and the project held the last time they had the same bytes, per board
// path: [sha256, size]. Shared with the Claude plugin (plugin/mpywb/sync.py), which reads
// and writes the same file, so an upload from either one counts for both. No vscode
// import, so it is unit-tested.
//
// With it a file that differs can be told apart: changed here (the board still has the
// last synced copy), changed on the board (this side still has it), or both.
//
// One record per board (machine.unique_id() in hex), so another board plugged in is not
// compared with what was uploaded to the first one:
//   {"v": 2, "boards": {"<board id>": {"/main.py": [sha256, size]}}}
// A copy of each recorded file's bytes is kept in .mpy-workbench/base/<sha256>, so a
// file changed on both sides can be merged from the version both started from.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** Relative to the workspace folder. */
export const SYNCED_FILE = path.join(".mpy-workbench", "synced.json");
export const BASE_DIR = path.join(".mpy-workbench", "base");
export const UNKNOWN_BOARD = "unknown";

/** Board path → [sha256, size]; size -1 when it was not known. */
export type SyncedRecord = Record<string, [string, number]>;

/** Every board's record; `legacy` is a record from before boards were told apart (the first board that saves takes it). */
export interface SyncedFile { boards: Record<string, SyncedRecord>; legacy?: SyncedRecord }

function entries(data: unknown): SyncedRecord {
  const out: SyncedRecord = {};
  if (!data || typeof data !== "object" || Array.isArray(data)) return out;
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    if (Array.isArray(v) && typeof v[0] === "string" && Number.isInteger(v[1])) out[k] = [v[0].toLowerCase(), v[1] as number];
    else if (typeof v === "string") out[k] = [v.toLowerCase(), -1];
  }
  return out;
}

export function parseSyncedFile(text: string): SyncedFile {
  let data: any;
  try { data = JSON.parse(text); } catch { return { boards: {} }; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { boards: {} };
  if (data.boards && typeof data.boards === "object" && !Array.isArray(data.boards)) {
    const boards: Record<string, SyncedRecord> = {};
    for (const [id, rec] of Object.entries(data.boards)) boards[id] = entries(rec);
    return { boards };
  }
  const flat = entries(data);
  return Object.keys(flat).length ? { boards: {}, legacy: flat } : { boards: {} };
}

/** The record of `board` (the old one-board record while no board has saved its own). */
export function recordOf(file: SyncedFile, board: string | undefined): SyncedRecord {
  if (board && file.boards[board]) return file.boards[board];
  if (file.legacy) return file.legacy;
  // Board not known yet: the only board recorded is the best guess
  const ids = Object.keys(file.boards);
  return !board && ids.length === 1 ? file.boards[ids[0]] : {};
}

/** The record with `updates` laid over it and `removed` (and what is under them) taken out. */
export function mergeSynced(onDisk: SyncedRecord, updates: SyncedRecord, removed: string[]): SyncedRecord {
  const out: SyncedRecord = { ...onDisk };
  for (const r of removed) {
    const under = r.replace(/\/$/, "") + "/";
    for (const k of Object.keys(out)) if (k === r || k.startsWith(under)) delete out[k];
  }
  Object.assign(out, updates);
  return out;
}

function sortKeys<T>(o: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const k of Object.keys(o).sort()) out[k] = o[k];
  return out;
}

/** Same layout as the plugin writes (compact, sorted keys). */
export function serializeSyncedFile(f: SyncedFile): string {
  const boards: Record<string, SyncedRecord> = {};
  for (const id of Object.keys(f.boards).sort()) boards[id] = sortKeys(f.boards[id]);
  return JSON.stringify({ boards, v: 2 });
}

/** The file with `board`'s record changed (it takes over an old one-board record). */
export function applyToFile(f: SyncedFile, board: string, updates: SyncedRecord, removed: string[]): SyncedFile {
  const boards = { ...f.boards };
  boards[board] = mergeSynced(boards[board] ?? f.legacy ?? {}, updates, removed);
  return { boards };
}

export function readSyncedFile(workspaceDir: string): SyncedFile | undefined {
  try {
    return parseSyncedFile(fs.readFileSync(path.join(workspaceDir, SYNCED_FILE), "utf8"));
  } catch {
    return undefined;
  }
}

/** Where the kept copy of the bytes with this hash goes. */
export function basePath(workspaceDir: string, sha: string): string {
  return path.join(workspaceDir, BASE_DIR, sha.toLowerCase());
}

/** The kept copy of the bytes with this hash, if there is one and it is intact. */
export function readBase(workspaceDir: string, sha: string): Buffer | undefined {
  try {
    const data = fs.readFileSync(basePath(workspaceDir, sha));
    return createHash("sha256").update(data).digest("hex") === sha.toLowerCase() ? data : undefined;
  } catch {
    return undefined;
  }
}

function keepBase(workspaceDir: string, sha: string, localFile: string): void {
  const dest = basePath(workspaceDir, sha);
  if (fs.existsSync(dest)) return;
  try {
    const data = fs.readFileSync(localFile);
    if (createHash("sha256").update(data).digest("hex") !== sha.toLowerCase()) return;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = dest + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, dest);
  } catch { /* only costs the merge view for this file */ }
}

function pruneBase(workspaceDir: string, f: SyncedFile): void {
  const used = new Set<string>();
  for (const rec of Object.values(f.boards)) for (const [sha] of Object.values(rec)) used.add(sha);
  let names: string[];
  try { names = fs.readdirSync(path.join(workspaceDir, BASE_DIR)); } catch { return; }
  for (const n of names) {
    if (!used.has(n) && !n.startsWith(".")) {
      try { fs.unlinkSync(path.join(workspaceDir, BASE_DIR, n)); } catch { /* ignore */ }
    }
  }
}

/** synced.json and base/ describe this computer's boards: keep them out of git. */
function ensureGitignore(workspaceDir: string): void {
  const file = path.join(workspaceDir, ".mpy-workbench", ".gitignore");
  let have: string[] = [];
  try { have = fs.readFileSync(file, "utf8").split(/\s+/); } catch { /* none yet */ }
  const missing = ["synced.json", "base/"].filter(n => !have.includes(n));
  if (missing.length) {
    try { fs.appendFileSync(file, missing.map(n => n + "\n").join("")); } catch { /* ignore */ }
  }
}

/**
 * Applies the changes to `board`'s record, re-reading the file first so what the plugin
 * wrote in the meantime is kept. `files` (board path → local file) gives the bytes to
 * keep for merging. Only when the project's .mpy-workbench folder exists. Never throws.
 */
export function writeSyncedFile(
  workspaceDir: string, board: string, updates: SyncedRecord, removed: string[], files: Record<string, string> = {}
): boolean {
  const file = path.join(workspaceDir, SYNCED_FILE);
  if (!fs.existsSync(path.dirname(file))) return false;
  const id = board || UNKNOWN_BOARD;
  try {
    const next = applyToFile(readSyncedFile(workspaceDir) ?? { boards: {} }, id, updates, removed);
    const rec = next.boards[id];
    for (const [dev, local] of Object.entries(files)) if (rec[dev]) keepBase(workspaceDir, rec[dev][0], local);
    const tmp = file + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, serializeSyncedFile(next));
    fs.renameSync(tmp, file);
    ensureGitignore(workspaceDir);
    pruneBase(workspaceDir, next);
    return true;
  } catch {
    return false;
  }
}
