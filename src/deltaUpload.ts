// Delta uploads: send only the changed part of a large file (no vscode import, so they are unit-tested).
//
// The extension remembers the exact bytes it last put on the board. When a large file
// is saved again, it finds the regions that changed (a line diff, like `git diff`) and
// sends one `exec` that, on the board, reads the old file once in chunks and:
//   - hashes it, to confirm the board copy is the version the extension remembers;
//   - writes `<file>.d~` = the old bytes that did not change, with each changed region
//     replaced by its new bytes;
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
/** More changed regions than this: send the span from the first to the last change. */
export const MAX_HUNKS = 50;
/** Regions closer than this (bytes of old file between them) are sent as one. */
export const MERGE_GAP_BYTES = 64;
/** Give up the line diff past this many inserted plus deleted lines. */
export const MAX_DIFF_EDITS = 400;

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

/** Byte offset where each line starts, plus the file length at the end. */
function lineStarts(b: Buffer): number[] {
  const starts = [0];
  for (let i = 0; i < b.length; i++) if (b[i] === 0x0a && i + 1 < b.length) starts.push(i + 1);
  starts.push(b.length);
  return starts;
}

/**
 * Matching lines of `a` and `b` (Myers diff), as index pairs in order, or null when
 * the files differ in more than `maxEdits` lines.
 */
function matchLines(a: number[], b: number[], maxEdits: number): Array<[number, number]> | null {
  const n = a.length, m = b.length, off = maxEdits + 1;
  const v = new Int32Array(2 * maxEdits + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= maxEdits; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) {
        // Walk back through the snapshots, collecting the diagonal (matching) moves
        const pairs: Array<[number, number]> = [];
        let cx = n, cy = m;
        for (let dd = d; dd >= 0; dd--) {
          const pv = trace[dd];
          const ck = cx - cy;
          const pk = (ck === -dd || (ck !== dd && pv[off + ck - 1] < pv[off + ck + 1])) ? ck + 1 : ck - 1;
          const px = dd === 0 ? 0 : pv[off + pk];
          const py = dd === 0 ? 0 : px - pk;
          while (cx > px && cy > py) { cx--; cy--; pairs.push([cx, cy]); }
          cx = px; cy = py;
        }
        return pairs.reverse();
      }
    }
  }
  return null;
}

/**
 * The regions where `oldBuf` and `newBuf` differ, in order, from a line diff. Falls
 * back to one region (common prefix and suffix) when the line diff gives up.
 */
export function computeHunks(oldBuf: Buffer, newBuf: Buffer, maxEdits = MAX_DIFF_EDITS): Hunk[] {
  const single = computeHunk(oldBuf, newBuf);
  if (single.start === single.oldEnd && single.insert.length === 0) return [];
  const sa = lineStarts(oldBuf), sb = lineStarts(newBuf);
  const ids = new Map<string, number>();
  const idOf = (b: Buffer, s: number[], i: number) => {
    const key = b.toString("latin1", s[i], s[i + 1]);
    let id = ids.get(key);
    if (id === undefined) { id = ids.size; ids.set(key, id); }
    return id;
  };
  const a = Array.from({ length: sa.length - 1 }, (_, i) => idOf(oldBuf, sa, i));
  const b = Array.from({ length: sb.length - 1 }, (_, i) => idOf(newBuf, sb, i));
  // The common start and end need no diff
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let q = 0;
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  const inner = matchLines(a.slice(p, a.length - q), b.slice(p, b.length - q), maxEdits);
  if (!inner) return [single];
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < p; i++) pairs.push([i, i]);
  for (const [x, y] of inner) pairs.push([x + p, y + p]);
  for (let i = q; i > 0; i--) pairs.push([a.length - i, b.length - i]);
  pairs.push([a.length, b.length]); // end marker

  const hunks: Hunk[] = [];
  let ai = 0, bi = 0;
  for (const [x, y] of pairs) {
    if (x > ai || y > bi) {
      const start = sa[ai], oldEnd = sa[x];
      const prev = hunks[hunks.length - 1];
      const insert = newBuf.subarray(sb[bi], sb[y]);
      if (prev && start - prev.oldEnd < MERGE_GAP_BYTES) {
        // Close to the previous one: send the unchanged bytes between them too
        prev.insert = Buffer.concat([prev.insert, oldBuf.subarray(prev.oldEnd, start), insert]);
        prev.oldEnd = oldEnd;
      } else {
        hunks.push({ start, oldEnd, insert });
      }
    }
    ai = x + 1; bi = y + 1;
  }
  return hunks;
}

/** Applies hunks in order (what the board code does), for tests. */
export function applyHunks(oldBuf: Buffer, hunks: Hunk[]): Buffer {
  const parts: Buffer[] = [];
  let pos = 0;
  for (const h of hunks) {
    parts.push(oldBuf.subarray(pos, h.start), h.insert);
    pos = h.oldEnd;
  }
  parts.push(oldBuf.subarray(pos));
  return Buffer.concat(parts);
}

export interface DeltaPlan {
  code: string;
  baseSha256: string;
  sha256: string;
  hunks: Hunk[];
  /** New bytes sent (before compression). */
  insertBytes: number;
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
  opts: { minBytes?: number; maxShare?: number; maxCode?: number; deflate?: boolean; maxHunks?: number } = {}
): DeltaPlan | null {
  const minBytes = opts.minBytes ?? MIN_DELTA_BYTES;
  const maxShare = opts.maxShare ?? MAX_DELTA_SHARE;
  const maxCode = opts.maxCode ?? MAX_DELTA_CODE_CHARS;
  const maxHunks = opts.maxHunks ?? MAX_HUNKS;
  if (newBuf.length < minBytes) return null;
  let hunks = computeHunks(oldBuf, newBuf);
  if (hunks.length > maxHunks) hunks = [computeHunk(oldBuf, newBuf)];
  const insert = Buffer.concat(hunks.map(h => h.insert));
  if (insert.length > newBuf.length * maxShare) return null;

  // Compress the new bytes when the board can unpack them and it makes them smaller
  // (binary data does not compress)
  const packed = opts.deflate !== false && insert.length >= COMPRESS_INSERT_BYTES
    ? deflateSync(insert, { level: 9 }) : undefined;
  const compress = !!packed && packed.length < insert.length * 0.9;
  const payload = compress ? packed! : insert;
  const table: string[] = [];
  let at = 0;
  for (const h of hunks) { table.push(`(${h.start},${h.oldEnd},${at},${h.insert.length})`); at += h.insert.length; }
  const baseSha256 = createHash("sha256").update(oldBuf).digest("hex");
  const tmp = devicePath + ".d~";
  const code = [
    "import os, hashlib, binascii",
    `ins = binascii.a2b_base64(${pyStr(payload.toString("base64"))})`,
    ...(compress ? ["import deflate, io", "ins = deflate.DeflateIO(io.BytesIO(ins), deflate.ZLIB).read()"] : []),
    // (old start, old end, offset in ins, length) of each changed region
    `H = [${table.join(",")}]`,
    "hb = hashlib.sha256()",
    "hn = hashlib.sha256()",
    // Read position in a list, not a global: the board link runs this code inside a function
    "P = [0]",
    "def w(b):",
    " if b:",
    "  dst.write(b)",
    "  hn.update(b)",
    // Read the old file up to `t`, hashing it; copy it unless it is being replaced
    "def go(t, keep):",
    " while P[0] < t:",
    "  b = src.read(min(4096, t - P[0]))",
    "  if not b: break",
    "  hb.update(b)",
    "  if keep: w(b)",
    "  P[0] += len(b)",
    `with open(${pyStr(devicePath)}, 'rb') as src, open(${pyStr(tmp)}, 'wb') as dst:`,
    " for s, e, a, n in H:",
    "  go(s, True)",
    "  w(ins[a:a + n])",
    "  go(e, False)",
    " go(1 << 30, True)",
    `if binascii.hexlify(hb.digest()).decode() != ${pyStr(baseSha256)}:`,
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
    baseSha256,
    sha256: createHash("sha256").update(newBuf).digest("hex"),
    hunks,
    insertBytes: insert.length,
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
