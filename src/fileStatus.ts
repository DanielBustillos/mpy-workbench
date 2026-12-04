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
  /** Both exist and differ, and we can't tell which side changed. */
  | "differs"
  /** Only on the computer. */
  | "localOnly"
  /** Only on the board. */
  | "boardOnly"
  /** Matched by .mpyignore: never uploaded. */
  | "ignored"
  /** The board was not read (no port, busy, error). */
  | "unknown";

export interface LocalEntry { isDir: boolean; size: number; sha?: string; ignored: boolean }
export interface BoardEntry { isDir: boolean; size: number; sha?: string | null }

/**
 * State of one path. `uploaded` is the hash of what this extension last put on the
 * board for it: when the board still has it and the computer's copy changed, the
 * change is ours to upload ("modified"); otherwise both are just different.
 */
export function stateOf(local: LocalEntry | undefined, board: BoardEntry | undefined, boardRead: boolean, uploaded?: string): FileState {
  if (local?.ignored) return "ignored";
  if (!boardRead) return local ? "unknown" : "boardOnly";
  if (local && !board) return "localOnly";
  if (!local) return "boardOnly";
  if (local.isDir || board!.isDir) return local.isDir === board!.isDir ? "synced" : "differs";
  if (local.size !== board!.size) return changedState(board!, uploaded);
  // Same size: only the hashes tell (not known yet, or a board without hashlib)
  if (!local.sha || !board!.sha) return "unknown";
  if (local.sha === board!.sha) return "synced";
  return changedState(board!, uploaded);
}

function changedState(board: BoardEntry, uploaded: string | undefined): FileState {
  return uploaded && board.sha && uploaded === board.sha ? "modified" : "differs";
}

/** States that mean "something to do": they mark the folders above them too. */
export function needsSync(s: FileState): boolean {
  return s === "modified" || s === "differs" || s === "localOnly" || s === "boardOnly";
}

/** What a folder shows: the most urgent state below it ("synced" when all match). */
export function folderState(children: FileState[], own: FileState): FileState {
  if (own === "ignored" || own === "localOnly" || own === "boardOnly") return own;
  const order: FileState[] = ["differs", "modified", "localOnly", "boardOnly", "unknown"];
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
  uploaded: (rel: string) => string | undefined = () => undefined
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
    if (!l && b && isIgnored(rel, b.isDir)) continue;
    const own = stateOf(l, b, !!board, uploaded(rel));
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
  uploaded: (rel: string) => string | undefined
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
 * per line: `MPYWB_WALK D <path>` or `MPYWB_WALK F <size> <path>`.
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
  ].join("\n");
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
  modified: { badge: "↑", tooltip: "Changed here since the last upload: not on the board yet" },
  differs: { badge: "≠", tooltip: "Different on the board" },
  localOnly: { badge: "↑", tooltip: "Only on this computer: not on the board yet" },
  boardOnly: { badge: "↓", tooltip: "Only on the board" },
  ignored: { tooltip: "Ignored (.mpyignore): never uploaded" },
  unknown: { tooltip: "Board not read" },
};

export interface SyncSummary {
  /** Changed here since the last upload (the board still has what we put there). */
  modified: string[];
  /** Only on this computer. */
  localOnly: string[];
  /** Different on the board, and we can't tell which side changed. */
  differs: string[];
}

/** Files (not folders) that need attention, by state. Ignored files are left out. */
export function summarize(
  local: Map<string, LocalEntry>,
  board: Map<string, BoardEntry>,
  uploaded: (rel: string) => string | undefined = () => undefined
): SyncSummary {
  const out: SyncSummary = { modified: [], localOnly: [], differs: [] };
  for (const [rel, l] of local) {
    if (l.isDir || l.ignored) continue;
    const s = stateOf(l, board.get(rel), true, uploaded(rel));
    if (s === "modified" || s === "localOnly" || s === "differs") out[s].push(rel);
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
