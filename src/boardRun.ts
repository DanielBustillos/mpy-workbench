// Pure helpers for "Run file" and board file checks (no vscode import, so they are unit-tested).

/** What the board reported about a path. */
export interface BoardFileInfo {
  exists: boolean;
  /** Hex SHA-256 of the file, when it is a file and the firmware has hashlib.sha256. */
  sha256?: string;
}

const MARK = "MPYWB_PROBE";

/** Python string literal for any path (JSON escapes are valid Python escapes). */
function pyStr(s: string): string {
  return JSON.stringify(s);
}

/**
 * MicroPython code that prints whether `devicePath` exists and, for a file, its SHA-256.
 * `mpremote fs stat` cannot be used: it is not an mpremote command, and mpremote 1.29
 * silently accepts it and exits 0 even for missing paths.
 */
export function buildBoardFileProbe(devicePath: string): string {
  return [
    "import os",
    "try:",
    ` st = os.stat(${pyStr(devicePath)})`,
    "except OSError:",
    ` print('${MARK}:missing')`,
    "else:",
    " h = ''",
    " if not st[0] & 0x4000:",
    "  try:",
    "   import hashlib, binascii",
    "   d = hashlib.sha256()",
    `   with open(${pyStr(devicePath)}, 'rb') as f:`,
    "    while True:",
    "     b = f.read(512)",
    "     if not b: break",
    "     d.update(b)",
    "   h = binascii.hexlify(d.digest()).decode()",
    "  except Exception:",
    "   h = ''",
    ` print('${MARK}:exists:' + h)`,
  ].join("\n");
}

/** Parses the output of buildBoardFileProbe; throws if the probe did not run. */
export function parseBoardFileProbe(stdout: string): BoardFileInfo {
  const line = stdout.split(/\r?\n/).map(l => l.trim()).find(l => l.startsWith(`${MARK}:`));
  if (!line) throw new Error(`Unexpected answer from the board: ${stdout.trim() || "(empty)"}`);
  const rest = line.slice(MARK.length + 1);
  if (rest === "missing") return { exists: false };
  if (rest.startsWith("exists:")) {
    const h = rest.slice("exists:".length).toLowerCase();
    return /^[0-9a-f]{64}$/.test(h) ? { exists: true, sha256: h } : { exists: true };
  }
  throw new Error(`Unexpected answer from the board: ${line}`);
}

export type RunDecision = "run" | "missing" | "differs";

/** Run the board copy as is, or ask first because it is missing or differs from the local file. */
export function decideRun(info: BoardFileInfo, localSha256: string): RunDecision {
  if (!info.exists) return "missing";
  if (info.sha256 && info.sha256 !== localSha256.toLowerCase()) return "differs";
  return "run";
}

/**
 * MicroPython code that runs the board file `devicePath` (always the board copy) as
 * __main__, like Thonny. It is not imported: an import would skip
 * `if __name__ == "__main__":` blocks, and a file named like a built-in module
 * (json.py, random.py) would load the firmware's module instead.
 * The code is compiled under `traceName` (the path relative to the terminal's folder),
 * so tracebacks name the file and VS Code can open it with Ctrl+click. Firmware
 * without compile() runs the source as is.
 */
export function buildBoardRunCode(devicePath: string, traceName: string, expectedSha256?: string, opts: { shareGlobals?: boolean } = {}): string {
  const run = [
    `_s = open(${pyStr(devicePath)}).read()`,
    "try:",
    ` _c = compile(_s, ${pyStr(traceName)}, 'exec')`,
    "except NameError:",
    " _c = _s",
    "del _s",
    // shareGlobals: the program's variables stay in the REPL afterwards (board link)
    opts.shareGlobals ? "exec(_c, globals())" : "exec(_c, {'__name__': '__main__'})",
  ];
  if (!expectedSha256) return run.join("\n");
  // Guard: run only if the board copy is the file the extension uploaded. F5 skips
  // the separate board check when it just uploaded the file, so this catches an
  // upload that failed in the terminal or a board changed by another tool.
  // Firmware without hashlib.sha256 runs the file as is.
  return [
    "_ok = True",
    "try:",
    " import hashlib, binascii",
    " _d = hashlib.sha256()",
    ` with open(${pyStr(devicePath)}, 'rb') as _f:`,
    "  while True:",
    "   _b = _f.read(512)",
    "   if not _b: break",
    "   _d.update(_b)",
    ` _ok = binascii.hexlify(_d.digest()).decode() == ${pyStr(expectedSha256.toLowerCase())}`,
    "except (ImportError, AttributeError):",
    " pass",
    "if _ok:",
    ...run.map(l => " " + l),
    "else:",
    ` print(${pyStr(`MPY Workbench: ${devicePath} on the board is not the file you saved, so it was not run. Save the file again (or use Upload) and run it.`)})`,
  ].join("\n");
}

/**
 * MicroPython code that creates `dir` and its missing parents (like `mkdir -p`,
 * which `mpremote fs mkdir` does not support). Existing folders are left alone.
 */
export function buildMakeDirsCode(dir: string): string {
  const parts = dir.replace(/\\/g, "/").split("/").filter(p => p.length > 0);
  const levels = parts.map((_, i) => "/" + parts.slice(0, i + 1).join("/"));
  return [
    "import os",
    `for d in ${JSON.stringify(levels)}:`,
    " try:",
    "  os.mkdir(d)",
    " except OSError:",
    "  pass",
  ].join("\n");
}

const RENAME_MARK = "MPYWB_RENAME";

/**
 * MicroPython code that renames `src` to `dst` with os.rename. `mpremote fs mv` cannot
 * be used: mpremote 1.29 has no `mv`, and it accepts the command, exits 0 and does
 * nothing. An existing `dst` is never overwritten.
 */
export function buildRenameCode(src: string, dst: string): string {
  return [
    "import os",
    "try:",
    ` os.stat(${pyStr(src)})`,
    "except OSError:",
    ` print('${RENAME_MARK}:missing')`,
    "else:",
    " try:",
    `  os.stat(${pyStr(dst)})`,
    `  print('${RENAME_MARK}:exists')`,
    " except OSError:",
    `  os.rename(${pyStr(src)}, ${pyStr(dst)})`,
    `  print('${RENAME_MARK}:ok')`,
  ].join("\n");
}

/** Checks the output of buildRenameCode; throws with a readable reason unless the rename was done. */
export function parseRenameResult(stdout: string, src: string, dst: string): void {
  const line = stdout.split(/\r?\n/).map(l => l.trim()).find(l => l.startsWith(`${RENAME_MARK}:`));
  const rest = line?.slice(RENAME_MARK.length + 1);
  if (rest === "ok") return;
  if (rest === "missing") throw new Error(`${src} does not exist on the board`);
  if (rest === "exists") throw new Error(`${dst} already exists on the board`);
  throw new Error(`Unexpected answer from the board: ${stdout.trim() || "(empty)"}`);
}

const STAT_MARK = "MPYWB_STAT";

/** What os.stat says about a board path. */
export interface BoardStat {
  mode: number;
  size: number;
  isDir: boolean;
}

/** MicroPython code that prints the mode and size of `devicePath`, or that it is missing (`mpremote fs stat` does not exist). */
export function buildStatCode(devicePath: string): string {
  return [
    "import os",
    "try:",
    ` st = os.stat(${pyStr(devicePath)})`,
    "except OSError:",
    ` print('${STAT_MARK}:missing')`,
    "else:",
    ` print('${STAT_MARK}:%d:%d' % (st[0], st[6]))`,
  ].join("\n");
}

/** Parses the output of buildStatCode: null when the path is missing; throws if the code did not run. */
export function parseStatResult(stdout: string): BoardStat | null {
  const line = stdout.split(/\r?\n/).map(l => l.trim()).find(l => l.startsWith(`${STAT_MARK}:`));
  if (!line) throw new Error(`Unexpected answer from the board: ${stdout.trim() || "(empty)"}`);
  const rest = line.slice(STAT_MARK.length + 1);
  if (rest === "missing") return null;
  const m = /^(\d+):(\d+)$/.exec(rest);
  if (!m) throw new Error(`Unexpected answer from the board: ${line}`);
  const mode = Number(m[1]);
  const isDir = (mode & 0x4000) !== 0;
  // Folders have no size; some ports report leftover memory there
  return { mode, size: isDir ? 0 : Number(m[2]), isDir };
}
