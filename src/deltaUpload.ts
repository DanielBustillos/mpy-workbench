// Delta uploads: send only the changed part of a large file (no vscode import, so they are unit-tested).
//
// The extension remembers the exact bytes it last put on the board. When a large file
// is saved again, it finds the one region that changed (common prefix and suffix) and
// sends one `exec` that, on the board, reads the old file once in chunks and:
//   - hashes it, to confirm the board copy is the version the extension remembers;
//   - writes `<file>.d~` = bytes before the change + new bytes + bytes after it;
//   - hashes what it writes.
// If the old copy is not the expected one, it deletes the temp file and prints
// `MPYWB_DELTA:base`; the caller then uploads the whole file. Otherwise it renames the
// temp file over the original and prints `MPYWB_DELTA:ok:<sha256>`.
// The flash still rewrites the whole file: what this saves is sending it over the link.
import { deflateSync } from "node:zlib";
import { createHash } from "node:crypto";

/** Smaller files are sent whole (compressed): sending only the change does not pay off. */
export const MIN_DELTA_BYTES = 16 * 1024;
/** Send the change only if it is at most this share of the new file. */
export const MAX_DELTA_SHARE = 0.2;
/** Compress the new bytes (board needs `deflate`) when there are at least this many. */
export const COMPRESS_INSERT_BYTES = 2048;
/** Longest exec code (Windows caps a command line at 32,767 characters). */
export const MAX_DELTA_CODE_CHARS = 24 * 1024;

const MARK = "MPYWB_DELTA";

export interface Hunk {
  /** Bytes [start, oldEnd) of the old file are replaced by `insert`. */
  start: number;
  oldEnd: number;
  insert: Buffer;
}

/** The single region where `oldBuf` and `newBuf` differ (common prefix and suffix). */
export function computeHunk(oldBuf: Buffer, newBuf: Buffer): Hunk {
  const max = Math.min(oldBuf.length, newBuf.length);
  let p = 0;
  while (p < max && oldBuf[p] === newBuf[p]) p++;
  let s = 0;
  while (s < max - p && oldBuf[oldBuf.length - 1 - s] === newBuf[newBuf.length - 1 - s]) s++;
  return { start: p, oldEnd: oldBuf.length - s, insert: newBuf.subarray(p, newBuf.length - s) };
}

/** Applies a hunk (what the board code does), for tests. */
export function applyHunk(oldBuf: Buffer, h: Hunk): Buffer {
  return Buffer.concat([oldBuf.subarray(0, h.start), h.insert, oldBuf.subarray(h.oldEnd)]);
}

export interface DeltaPlan {
  code: string;
  baseSha256: string;
  sha256: string;
  hunk: Hunk;
}

function pyStr(s: string): string {
  return JSON.stringify(s);
}

/**
 * Plans a delta upload from `oldBuf` (what the board has) to `newBuf`, or returns null
 * when the whole file should be sent instead (small file, large change, too long).
 */
export function planDeltaUpload(
  oldBuf: Buffer,
  newBuf: Buffer,
  devicePath: string,
  opts: { minBytes?: number; maxShare?: number; maxCode?: number; deflate?: boolean } = {}
): DeltaPlan | null {
  const minBytes = opts.minBytes ?? MIN_DELTA_BYTES;
  const maxShare = opts.maxShare ?? MAX_DELTA_SHARE;
  const maxCode = opts.maxCode ?? MAX_DELTA_CODE_CHARS;
  if (newBuf.length < minBytes) return null;
  const hunk = computeHunk(oldBuf, newBuf);
  if (hunk.insert.length > newBuf.length * maxShare) return null;

  // Compress the new bytes when the board can unpack them and it makes them smaller
  // (binary data does not compress)
  const packed = opts.deflate !== false && hunk.insert.length >= COMPRESS_INSERT_BYTES
    ? deflateSync(hunk.insert, { level: 9 }) : undefined;
  const compress = !!packed && packed.length < hunk.insert.length * 0.9;
  const payload = compress ? packed! : hunk.insert;
  const tmp = devicePath + ".d~";
  const code = [
    "import os, hashlib, binascii",
    `ins = binascii.a2b_base64(${pyStr(payload.toString("base64"))})`,
    ...(compress ? ["import deflate, io", "ins = deflate.DeflateIO(io.BytesIO(ins), deflate.ZLIB).read()"] : []),
    `S = ${hunk.start}`,
    `E = ${hunk.oldEnd}`,
    "hb = hashlib.sha256()",
    "hn = hashlib.sha256()",
    "pos = 0",
    "put = False",
    `with open(${pyStr(devicePath)}, 'rb') as src, open(${pyStr(tmp)}, 'wb') as dst:`,
    " def w(b):",
    "  if b:",
    "   dst.write(b)",
    "   hn.update(b)",
    " while True:",
    "  b = src.read(4096)",
    "  if not b: break",
    "  n = len(b)",
    "  hb.update(b)",
    "  if pos < S: w(b[:min(n, S - pos)])",
    "  if not put and pos + n >= S:",
    "   w(ins)",
    "   put = True",
    "  if E - pos < n: w(b[max(0, E - pos):])",
    "  pos += n",
    " if not put: w(ins)",
    `if binascii.hexlify(hb.digest()).decode() != ${pyStr(createHash("sha256").update(oldBuf).digest("hex"))}:`,
    ` os.remove(${pyStr(tmp)})`,
    ` print('${MARK}:base')`,
    "else:",
    " try:",
    `  os.rename(${pyStr(tmp)}, ${pyStr(devicePath)})`,
    " except OSError:",
    // FAT cannot rename over an existing file
    `  os.remove(${pyStr(devicePath)})`,
    `  os.rename(${pyStr(tmp)}, ${pyStr(devicePath)})`,
    ` print('${MARK}:ok:' + binascii.hexlify(hn.digest()).decode())`,
  ].join("\n");
  if (code.length > maxCode) return null;
  return {
    code,
    baseSha256: createHash("sha256").update(oldBuf).digest("hex"),
    sha256: createHash("sha256").update(newBuf).digest("hex"),
    hunk,
  };
}

/**
 * Reads the board's answer: "ok" when the file was updated and has the planned hash,
 * "base" when the board copy was not the remembered version (nothing was changed).
 * Throws on anything else.
 */
export function checkDeltaResult(stdout: string, plan: DeltaPlan): "ok" | "base" {
  const line = stdout.split(/\r?\n/).map(l => l.trim()).find(l => l.startsWith(`${MARK}:`));
  if (!line) throw new Error(`Unexpected answer from the board: ${stdout.trim().slice(0, 200) || "(empty)"}`);
  const rest = line.slice(MARK.length + 1);
  if (rest === "base") return "base";
  if (rest.startsWith("ok:")) {
    const got = rest.slice(3).toLowerCase();
    if (got !== plan.sha256) throw new Error(`The board copy has a different hash after the update (${got.slice(0, 12)}…)`);
    return "ok";
  }
  throw new Error(`Unexpected answer from the board: ${line}`);
}
