// Pure helpers for Upload all / Download all in batches (no vscode import, so they are unit-tested).
//
// Starting mpremote costs about 0.3 s per process, and the board link is slow
// (~4 KB/s on an ESP32-S3), so these helpers:
// - copy many files in one mpremote process, chaining `fs cp` with `+`;
// - create every folder in one `exec`;
// - compare SHA-256 hashes on the board, so Download all only copies files that changed.

/** A file to copy: `src` and `dst` as mpremote expects them (board paths start with ":"). */
export interface CopyPair {
  src: string;
  dst: string;
}

/** Limits for one mpremote process: Windows caps a command line at 32,767 characters. */
export const MAX_FILES_PER_BATCH = 25;
export const MAX_CHARS_PER_BATCH = 8000;

/**
 * Splits `pairs` into batches and returns, for each batch, the mpremote arguments
 * (without `connect <port>`): `fs cp a :a + fs cp b :b …`. mpremote stops at the
 * first copy that fails, so a failed batch must be retried file by file.
 */
export function buildCopyBatches(pairs: CopyPair[], maxFiles = MAX_FILES_PER_BATCH, maxChars = MAX_CHARS_PER_BATCH, force = false): { pairs: CopyPair[]; args: string[] }[] {
  const batches: { pairs: CopyPair[]; args: string[] }[] = [];
  let cur: CopyPair[] = [];
  let chars = 0;
  for (const p of pairs) {
    const len = p.src.length + p.dst.length + 12;
    if (cur.length > 0 && (cur.length >= maxFiles || chars + len > maxChars)) {
      batches.push(toBatch(cur, force));
      cur = [];
      chars = 0;
    }
    cur.push(p);
    chars += len;
  }
  if (cur.length > 0) batches.push(toBatch(cur, force));
  return batches;
}

/** `force` adds -f: skip mpremote's own per-file "up to date" check (one round trip each) when we already compared hashes. */
function toBatch(pairs: CopyPair[], force: boolean): { pairs: CopyPair[]; args: string[] } {
  const args: string[] = [];
  pairs.forEach((p, i) => {
    if (i > 0) args.push("+");
    args.push("fs", "cp", ...(force ? ["-f"] : []), p.src, p.dst);
  });
  return { pairs, args };
}

/** How many copies mpremote skipped because the board copy was already the same ("Up to date: …" lines). */
export function countUpToDate(stdout: string): number {
  return stdout.split(/\r?\n/).filter(l => l.trim().startsWith("Up to date:")).length;
}

/**
 * Every folder (and parent folder) that must exist on the board before copying
 * `devicePaths`, shallowest first, without the root itself.
 */
export function foldersToCreate(devicePaths: string[]): string[] {
  const dirs = new Set<string>();
  for (const p of devicePaths) {
    const parts = p.replace(/\\/g, "/").split("/").filter(s => s.length > 0);
    for (let i = 1; i < parts.length; i++) dirs.add("/" + parts.slice(0, i).join("/"));
  }
  return Array.from(dirs).sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
}

/** MicroPython code that creates every folder in `dirs` (already in parent-first order). Existing folders are left alone. */
export function buildMakeFoldersCode(dirs: string[]): string {
  return [
    "import os",
    `for d in ${JSON.stringify(dirs)}:`,
    " try:",
    "  os.mkdir(d)",
    " except OSError:",
    "  pass",
  ].join("\n");
}

const HASH_MARK = "MPYWB_HASH";

/** Maximum paths per hash query, to keep the `exec` argument short. */
export const MAX_PATHS_PER_HASH_QUERY = 60;

/**
 * MicroPython code that prints, for each path, `MPYWB_HASH:<sha256>:<path>`,
 * `MPYWB_HASH:missing:<path>`, or `MPYWB_HASH:nohash:<path>` when the firmware
 * has no hashlib.sha256. Hashing on the board is fast compared to copying the
 * file over the serial link.
 */
export function buildHashListCode(devicePaths: string[]): string {
  return [
    "import os",
    "try:",
    " import hashlib, binascii",
    " H = hashlib.sha256",
    "except Exception:",
    " H = None",
    "b = bytearray(512)",
    `for p in ${JSON.stringify(devicePaths)}:`,
    " try:",
    "  os.stat(p)",
    " except OSError:",
    `  print('${HASH_MARK}:missing:' + p)`,
    "  continue",
    " if H is None:",
    `  print('${HASH_MARK}:nohash:' + p)`,
    "  continue",
    " d = H()",
    " with open(p, 'rb') as f:",
    "  while True:",
    "   n = f.readinto(b)",
    "   if not n: break",
    "   d.update(b if n == 512 else b[:n])",
    ` print('${HASH_MARK}:' + binascii.hexlify(d.digest()).decode() + ':' + p)`,
  ].join("\n");
}

/**
 * Parses buildHashListCode output: path → lowercase hex hash, `null` if missing,
 * or `undefined` if the board cannot hash. Throws if the code did not run.
 */
export function parseHashList(stdout: string): Map<string, string | null | undefined> {
  const out = new Map<string, string | null | undefined>();
  let sawMark = false;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith(`${HASH_MARK}:`)) continue;
    sawMark = true;
    const rest = line.slice(HASH_MARK.length + 1);
    const sep = rest.indexOf(":");
    if (sep < 0) continue;
    const value = rest.slice(0, sep);
    const p = rest.slice(sep + 1);
    if (value === "missing") out.set(p, null);
    else if (value === "nohash") out.set(p, undefined);
    else if (/^[0-9a-f]{64}$/i.test(value)) out.set(p, value.toLowerCase());
  }
  if (!sawMark && stdout.trim().length > 0) throw new Error(`Unexpected answer from the board: ${stdout.trim().slice(0, 200)}`);
  return out;
}

/** Splits `items` into chunks of at most `size`. */
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Whether Download all must copy a board file: yes when there is no local copy
 * (`localSha` undefined), the board cannot hash it, or the hashes differ; no when
 * both are the same or the file disappeared from the board.
 */
export function needsDownload(localSha: string | undefined, boardHash: string | null | undefined): boolean {
  if (localSha === undefined) return true;
  if (boardHash === null) return false;
  if (boardHash === undefined) return true;
  return boardHash !== localSha.toLowerCase();
}

/**
 * Whether Upload all must copy a local file: yes when it is missing on the board
 * (null), the board cannot hash it or did not answer (undefined), or the hashes differ.
 */
export function needsUpload(localSha: string, boardHash: string | null | undefined): boolean {
  return boardHash == null || boardHash !== localSha.toLowerCase();
}
