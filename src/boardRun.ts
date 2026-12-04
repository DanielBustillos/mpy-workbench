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
export function buildBoardRunCode(devicePath: string, traceName: string): string {
  return [
    `_s = open(${pyStr(devicePath)}).read()`,
    "try:",
    ` _c = compile(_s, ${pyStr(traceName)}, 'exec')`,
    "except NameError:",
    " _c = _s",
    "del _s",
    "exec(_c, {'__name__': '__main__'})",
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
