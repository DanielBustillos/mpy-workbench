// State of each project file compared with the board, for the Files view. No vscode
// import, so it is unit-tested.
//
// Paths here are relative to the sync root on the computer and to mpyWorkbench.rootPath
// on the board ("lib/util.py"), so the two sides line up.

export type FileState =
  /** Same bytes on the computer and on the board. */
  | "synced"
  /** Changed on the computer since it was last uploaded: upload it. */
  | "modified"
  /** Changed on the board since the last sync; the computer has the last synced copy. */
  | "boardChanged"
  /** Changed on both sides since the last sync. */
  | "bothChanged"
  /** Both exist and differ, and we can't tell which side changed. */
  | "differs"
  /** Only on the computer. */
  | "localOnly"
  /** Only on the computer, but it was on the board at the last sync: deleted there. */
  | "deletedOnBoard"
  /** Only on the board. */
  | "boardOnly"
  /** Only on the board, but it was here at the last sync: deleted here. */
  | "deletedHere"
  /** Matched by .mpyignore: never uploaded. */
  | "ignored"
  /** The board was not read (no port, busy, error). */
  | "unknown";

export interface LocalEntry { isDir: boolean; size: number; sha?: string; ignored: boolean }
export interface BoardEntry { isDir: boolean; size: number; sha?: string | null }

/** What both sides held when they last matched: [sha256, size (-1 unknown)], or just the hash. */
export type LastSynced = [string, number] | string | undefined;

function lastOf(last: LastSynced): { sha?: string; size: number } {
  if (!last) return { size: -1 };
  return typeof last === "string" ? { sha: last, size: -1 } : { sha: last[0], size: last[1] };
}

/**
 * State of one path. `last` is what the board and this computer held when they last
 * matched (shared with the Claude plugin). With it, a file that differs says which side
 * changed: "modified" (here), "boardChanged", "bothChanged"; without it, "differs".
 * A board file not hashed whose size is still the last synced one is taken as unchanged
 * (reading a file on the board's flash is slow); a same-size edit made on the board is
 * then only seen when the file is hashed.
 */
export function stateOf(local: LocalEntry | undefined, board: BoardEntry | undefined, boardRead: boolean, last?: LastSynced): FileState {
  if (local?.ignored) return "ignored";
  const l = lastOf(last);
  if (!boardRead) return local ? "unknown" : "boardOnly";
  if (local && !board) return l.sha && !local.isDir ? "deletedOnBoard" : "localOnly";
  if (!local) return l.sha && !board!.isDir ? "deletedHere" : "boardOnly";
  if (local.isDir || board!.isDir) return local.isDir === board!.isDir ? "synced" : "differs";
  let boardSha = board!.sha || undefined;
  if (!boardSha && l.sha && l.size >= 0 && board!.size === l.size) boardSha = l.sha; // assumed unchanged
  const differ = local.size !== board!.size || (!!local.sha && !!boardSha && local.sha !== boardSha);
  if (!differ) {
    // Same size: only the hashes tell (not known yet, or a board without hashlib)
    if (!local.sha || !boardSha) return "unknown";
    return "synced";
  }
  if (!l.sha) return "differs";
  let boardSame: boolean | undefined = boardSha ? boardSha === l.sha : undefined;
  if (boardSame === undefined && l.size >= 0 && board!.size !== l.size) boardSame = false;
  if (boardSame === true) return "modified";
  if (boardSame === false) {
    if (local.sha === l.sha) return "boardChanged";
    if (local.sha) return "bothChanged";
  }
  return "differs";
}

/**
 * Whether the board file must be hashed to know its state: only when its size equals
 * this computer's (any other size already shows it differs) and it is not still the
 * size it had at the last sync (then it is taken as unchanged).
 */
export function needsBoardHash(local: LocalEntry | undefined, board: BoardEntry, last?: LastSynced): boolean {
  if (!local || local.isDir || local.ignored || board.isDir) return false;
  if (local.size !== board.size) return false;
  const l = lastOf(last);
  return !(l.sha && l.size >= 0 && board.size === l.size);
}

/** States that mean "something to do": they mark the folders above them too. */
export function needsSync(s: FileState): boolean {
  return s === "modified" || s === "boardChanged" || s === "bothChanged" || s === "differs"
    || s === "localOnly" || s === "deletedOnBoard" || s === "boardOnly" || s === "deletedHere";
}

/** What a folder shows: the most urgent state below it ("synced" when all match). */
export function folderState(children: FileState[], own: FileState): FileState {
  if (own === "ignored" || own === "localOnly" || own === "boardOnly") return own;
  const order: FileState[] = ["bothChanged", "differs", "boardChanged", "modified", "deletedOnBoard", "localOnly", "deletedHere", "boardOnly", "unknown"];
  for (const s of order) if (children.includes(s)) return s;
  return own;
}

export interface TreeEntry {
  rel: string;
  name: string;
  isDir: boolean;
  local?: LocalEntry;
  board?: BoardEntry;
  state: FileState;
}

/**
 * Children of `dirRel` ("" for the root) from both sides, folders first, with their
 * states. Board-only files matched by .mpyignore are left out (as Board Files did).
 */
export function childrenOf(
  dirRel: string,
  local: Map<string, LocalEntry>,
  board: Map<string, BoardEntry> | undefined,
  isIgnored: (rel: string, isDir: boolean) => boolean,
  uploaded: (rel: string) => LastSynced = () => undefined
): TreeEntry[] {
  const prefix = dirRel ? dirRel + "/" : "";
  const names = new Map<string, boolean>(); // name → isDir
  const collect = (map: Map<string, { isDir: boolean }>) => {
    for (const [rel, e] of map) {
      if (!rel.startsWith(prefix) || rel === dirRel) continue;
      const rest = rel.slice(prefix.length);
      const slash = rest.indexOf("/");
      const name = slash < 0 ? rest : rest.slice(0, slash);
      const isDir = slash >= 0 || e.isDir;
      names.set(name, (names.get(name) ?? false) || isDir);
    }
  };
  collect(local);
  if (board) collect(board);
  const out: TreeEntry[] = [];
  for (const [name, isDir] of names) {
    const rel = prefix + name;
    const l = local.get(rel) ?? (isDir && hasUnder(local, rel) ? { isDir: true, size: 0, ignored: isIgnored(rel, true) } : undefined);
    const b = board?.get(rel) ?? (isDir && board && hasUnder(board, rel) ? { isDir: true, size: 0 } : undefined);
    // Ignored files only on the board (e.g. data a program writes) are shown greyed: they can still be downloaded
    const own = !l && b && isIgnored(rel, b.isDir) ? "ignored" : stateOf(l, b, !!board, uploaded(rel));
    const state = isDir ? folderState(descendantStates(rel, local, board, isIgnored, uploaded), own) : own;
    out.push({ rel, name, isDir, local: l, board: b, state });
  }
  out.sort((a, b) => a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  return out;
}

function hasUnder(map: Map<string, unknown>, rel: string): boolean {
  const p = rel + "/";
  for (const k of map.keys()) if (k.startsWith(p)) return true;
  return false;
}

/** States of the files under `dirRel` (any depth). */
function descendantStates(
  dirRel: string,
  local: Map<string, LocalEntry>,
  board: Map<string, BoardEntry> | undefined,
  isIgnored: (rel: string, isDir: boolean) => boolean,
  uploaded: (rel: string) => LastSynced
): FileState[] {
  const p = dirRel + "/";
  const rels = new Set<string>();
  for (const [k, e] of local) if (k.startsWith(p) && !e.isDir) rels.add(k);
  if (board) for (const [k, e] of board) if (k.startsWith(p) && !e.isDir) rels.add(k);
  const out: FileState[] = [];
  for (const rel of rels) {
    const l = local.get(rel);
    const b = board?.get(rel);
    if (!l && b && isIgnored(rel, false)) continue;
    out.push(stateOf(l, b, !!board, uploaded(rel)));
  }
  return out;
}

const WALK_MARK = "MPYWB_WALK";

/**
 * MicroPython code that lists every file and folder under `root` on the board, one
 * per line: `MPYWB_WALK D <path>` or `MPYWB_WALK F <size> <path>`, then the board's
 * unique id (`MPYWB_UID:<hex>`).
 */
export function buildBoardWalkCode(root: string): string {
  const r = root === "/" ? "" : root.replace(/\/$/, "");
  return [
    "import os",
    "def _w(p):",
    " for e in os.ilistdir(p or '/'):",
    "  f = p + '/' + e[0]",
    "  if e[1] & 0x4000:",
    `   print('${WALK_MARK} D ' + f)`,
    "   _w(f)",
    "  else:",
    "   s = e[3] if len(e) > 3 and e[3] >= 0 else os.stat(f)[6]",
    `   print('${WALK_MARK} F ' + str(s) + ' ' + f)`,
    "try:",
    ` _w(${JSON.stringify(r)})`,
    "except OSError:",
    " pass",
    ...BOARD_ID_CODE,
  ].join("\n");
}

const ID_MARK = "MPYWB_UID";
/** Prints the board's unique id, the same way the Claude plugin does (codegen.uid_code), so both keep one record per board. */
const BOARD_ID_CODE = [
  "try:",
  " import machine, binascii",
  ` print('${ID_MARK}:' + binascii.hexlify(machine.unique_id()).decode())`,
  "except Exception:",
  ` print('${ID_MARK}:unknown')`,
];

/** The board id printed by buildBoardWalkCode ("unknown" for a board without machine.unique_id), if any. */
export function parseBoardId(stdout: string): string | undefined {
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith(ID_MARK + ":")) return line.slice(ID_MARK.length + 1).toLowerCase() || undefined;
  }
  return undefined;
}

/** Parses buildBoardWalkCode output into board paths (absolute) → entry. */
export function parseBoardWalk(stdout: string): Map<string, BoardEntry> {
  const out = new Map<string, BoardEntry>();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.replace(/\r$/, "");
    if (!line.startsWith(WALK_MARK + " ")) continue;
    const rest = line.slice(WALK_MARK.length + 1);
    if (rest.startsWith("D ")) out.set(rest.slice(2), { isDir: true, size: 0 });
    else if (rest.startsWith("F ")) {
      const m = /^F (\d+) (.+)$/.exec(rest);
      if (m) out.set(m[2], { isDir: false, size: Number(m[1]) });
    }
  }
  return out;
}

/** Badge and words for each state (the view's marks). */
export const STATE_LABELS: Record<FileState, { badge?: string; tooltip: string }> = {
  synced: { badge: "✓", tooltip: "Same on the board" },
  modified: { badge: "↑", tooltip: "Changed here since the last sync: the board copy is out of date" },
  boardChanged: { badge: "↓", tooltip: "Changed on the board since the last sync: this copy is out of date" },
  bothChanged: { badge: "≠", tooltip: "Changed here and on the board since the last sync" },
  differs: { badge: "≠", tooltip: "Different on the board (no earlier sync, so which is newer is unknown)" },
  localOnly: { badge: "↑", tooltip: "Only on this computer: not on the board yet" },
  deletedOnBoard: { badge: "↑", tooltip: "Deleted from the board since the last sync" },
  boardOnly: { badge: "↓", tooltip: "Only on the board" },
  deletedHere: { badge: "↓", tooltip: "Deleted here since the last sync; still on the board" },
  ignored: { tooltip: "Ignored (.mpyignore): never uploaded" },
  unknown: { tooltip: "Board not read" },
};

export interface SyncSummary {
  /** Changed here since the last upload (the board still has what we put there). */
  modified: string[];
  /** Only on this computer. */
  localOnly: string[];
  /** Different on the board and not just changed here: changed on the board, on both sides, or unknown. */
  differs: string[];
  /** Only on the board and never synced (not ignored): usually written by a program there. */
  boardOnly: string[];
}

/** Files (not folders) that need attention, by state. Ignored files are left out. */
export function summarize(
  local: Map<string, LocalEntry>,
  board: Map<string, BoardEntry>,
  uploaded: (rel: string) => LastSynced = () => undefined,
  isIgnored: (rel: string, isDir: boolean) => boolean = () => false
): SyncSummary {
  const out: SyncSummary = { modified: [], localOnly: [], differs: [], boardOnly: [] };
  for (const [rel, l] of local) {
    if (l.isDir || l.ignored) continue;
    const s = stateOf(l, board.get(rel), true, uploaded(rel));
    if (s === "modified") out.modified.push(rel);
    else if (s === "localOnly" || s === "deletedOnBoard") out.localOnly.push(rel);
    else if (s === "differs" || s === "boardChanged" || s === "bothChanged") out.differs.push(rel);
  }
  for (const [rel, b] of board) {
    if (b.isDir || local.has(rel) || isIgnored(rel, false)) continue;
    if (stateOf(undefined, b, true, uploaded(rel)) === "boardOnly") out.boardOnly.push(rel);
  }
  for (const k of Object.values(out)) k.sort();
  return out;
}

export interface ConnectPlan {
  /** Uploaded at once, without asking (auto-sync on). */
  auto: string[];
  /** Offered with an Upload button. */
  offer: { changedHere: string[]; onlyHere: string[] };
  /** Only reported: we can't tell which side is the good one. */
  differs: string[];
}

/**
 * What to do with the files that changed while the board was away. With auto-sync,
 * files changed here since their last upload, and new files whose save could not be
 * uploaded (`pending`), go up by themselves; everything else is only offered.
 */
export function planOnConnect(s: SyncSummary, autoSync: boolean, pending: (rel: string) => boolean): ConnectPlan {
  if (!autoSync) return { auto: [], offer: { changedHere: s.modified, onlyHere: s.localOnly }, differs: s.differs };
  const savedWhileAway = s.localOnly.filter(pending);
  return {
    auto: [...s.modified, ...savedWhileAway],
    offer: { changedHere: [], onlyHere: s.localOnly.filter(rel => !pending(rel)) },
    differs: s.differs,
  };
}
