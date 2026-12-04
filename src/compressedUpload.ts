// Compressed uploads (no vscode import, so they are unit-tested).
//
// The serial link of an ESP32-S3 moves ~4 KB/s with `mpremote fs cp`, so large text
// files are slow. Python sources compress 3-5x with zlib, and MicroPython 1.21+ has a
// `deflate` module that can unpack them on the board. A compressed upload is a few
// `mpremote exec` commands chained with `+` (one process):
//   1. create the parent folders and write the base64 chunks to `<dst>.z~`;
//   2. unpack `<dst>.z~` into `<dst>.n~`, hash it, replace `<dst>`, delete the temp files
//      and print `MPYWB_UP:<sha256>` so the caller can check it.
// The board copy is replaced only after it unpacked completely.
//
// Binary files (images, .mpy) do not compress, but `fs cp` sends each byte that is not
// printable ASCII as `\xNN` (4 characters), so they are slow too. They are sent as
// plain base64 (4 characters per 3 bytes) the same way, without deflate, so this also
// works on boards without the `deflate` module.
import { deflateSync } from "node:zlib";
import { createHash } from "node:crypto";

/** Files smaller than this go through `fs cp`: for them the flash, not the link, is the slow part. */
export const MIN_COMPRESS_BYTES = 4096;
/** Compress only if it makes the transfer at least this much smaller (compressed / original). */
export const MAX_COMPRESS_RATIO = 0.8;
/** Base64 characters per `exec` (raw-paste handles any size; this keeps each command small). */
export const B64_CHARS_PER_EXEC = 16 * 1024;
/**
 * Characters of `exec` code per mpremote process. Windows caps a command line at
 * 32,767; elsewhere the limit is the board's RAM (the code and the unpacked data are
 * both in memory), so stay well below what a plain ESP32 has free.
 */
export const MAX_CODE_CHARS_PER_PROCESS = process.platform === "win32" ? 24 * 1024 : 64 * 1024;

/** Binary files at least this large are sent as base64 (measured faster from 8 KB down). */
export const MIN_BASE64_BYTES = 1024;
/** Send as base64 only if `fs cp` would send at least this much more (text is about even). */
export const MIN_BASE64_GAIN = 1.2;

const MARK = "MPYWB_UP";

/**
 * Characters `mpremote fs cp` sends for `data`: it writes `f.write(b'…')` with Python's
 * bytes repr, so printable ASCII is 1 character, \t \n \r \\ \' are 2 and every other byte 4.
 */
export function reprLength(data: Buffer): number {
  let n = 0;
  for (const b of data) {
    if (b === 0x5c || b === 0x27 || b === 0x09 || b === 0x0a || b === 0x0d) n += 2;
    else if (b >= 0x20 && b < 0x7f) n += 1;
    else n += 4;
  }
  return n;
}

/** True when base64 is clearly shorter than what `fs cp` sends (binary data). */
export function sendsFasterAsBase64(data: Buffer): boolean {
  return reprLength(data) >= Math.ceil(data.length / 3) * 4 * MIN_BASE64_GAIN;
}

export interface CompressedUploadPlan {
  /** "deflate": compressed, the board unpacks it; "base64": the bytes as they are. */
  mode: "deflate" | "base64";
  /** SHA-256 the board file must have afterwards. */
  sha256: string;
  originalBytes: number;
  compressedBytes: number;
  /** mpremote arguments for each process to run, in order (without `connect <port>`). */
  processes: string[][];
}

function pyStr(s: string): string {
  return JSON.stringify(s);
}

/** Parent folders of `devicePath`, parent-first, without the root. */
function parents(devicePath: string): string[] {
  const parts = devicePath.split("/").filter(p => p.length > 0).slice(0, -1);
  return parts.map((_, i) => "/" + parts.slice(0, i + 1).join("/"));
}

/**
 * Plans a compressed upload of `data` to `devicePath`, or returns null when it would
 * not help (small file, or data that does not compress, like images).
 */
export function planCompressedUpload(
  data: Buffer,
  devicePath: string,
  opts: {
    minBytes?: number; maxRatio?: number; b64PerExec?: number; maxCodePerProcess?: number;
    /** False when the board has no `deflate` module: only base64 is possible. */
    deflate?: boolean; minBase64Bytes?: number;
  } = {}
): CompressedUploadPlan | null {
  const minBytes = opts.minBytes ?? MIN_COMPRESS_BYTES;
  const maxRatio = opts.maxRatio ?? MAX_COMPRESS_RATIO;
  const b64PerExec = opts.b64PerExec ?? B64_CHARS_PER_EXEC;
  const maxCode = opts.maxCodePerProcess ?? MAX_CODE_CHARS_PER_PROCESS;
  const minBase64 = opts.minBase64Bytes ?? MIN_BASE64_BYTES;
  let mode: "deflate" | "base64" | undefined;
  let z = data;
  if (opts.deflate !== false && data.length >= minBytes) {
    const packed = deflateSync(data, { level: 9 }); // zlib format, what deflate.ZLIB expects
    if (packed.length <= data.length * maxRatio) { mode = "deflate"; z = packed; }
  }
  if (!mode && data.length >= minBase64 && sendsFasterAsBase64(data)) {
    mode = "base64";
  }
  if (!mode) return null;
  const raw = mode === "base64";

  const tmpZ = devicePath + ".z~";
  const tmpN = devicePath + ".n~";
  const b64 = z.toString("base64");
  const sha256 = createHash("sha256").update(data).digest("hex");
  const mkdirs = [
    "import os",
    `for d in ${JSON.stringify(parents(devicePath))}:`,
    " try:",
    "  os.mkdir(d)",
    " except OSError:",
    "  pass",
  ];
  // Replace the board copy with the temp file and print its hash
  const replace = [
    "try:",
    ` os.rename(${pyStr(tmpN)}, ${pyStr(devicePath)})`,
    "except OSError:",
    // FAT cannot rename over an existing file
    ` os.remove(${pyStr(devicePath)})`,
    ` os.rename(${pyStr(tmpN)}, ${pyStr(devicePath)})`,
    `print('${MARK}:' + binascii.hexlify(h.digest()).decode())`,
  ];
  // Unpack (or copy, for base64) `src` into a temp file while hashing it, then replace
  const unpack = (src: string) => [
    "import hashlib",
    ...(raw ? [] : ["import deflate"]),
    "h = hashlib.sha256()",
    `with open(${pyStr(tmpN)}, 'wb') as o:`,
    raw ? ` z = ${src}` : ` z = deflate.DeflateIO(${src}, deflate.ZLIB)`,
    " while True:",
    "  b = z.read(512)",
    "  if not b: break",
    "  o.write(b)",
    "  h.update(b)",
    ...replace,
  ];

  // Fits in one command: a single exec keeps the compressed data in RAM (no temp file for it)
  if (b64.length + 1500 <= maxCode) {
    const code = [...mkdirs, "import binascii, io", `_z = io.BytesIO(binascii.a2b_base64(${pyStr(b64)}))`, ...unpack("_z")].join("\n");
    return { mode, sha256, originalBytes: data.length, compressedBytes: z.length, processes: [["exec", code]] };
  }

  // Larger: write the chunks to a temp file over several execs, then unpack it.
  // Base64 chunks are already the file: they go straight into `.n~`, and the last
  // exec only hashes it (one flash write instead of two).
  const chunkFile = raw ? tmpN : tmpZ;
  const codes: string[] = [];
  for (let i = 0; i < b64.length; i += b64PerExec) {
    const first = i === 0;
    codes.push([
      "import binascii",
      ...(first ? mkdirs : []),
      `f = open(${pyStr(chunkFile)}, ${first ? "'wb'" : "'ab'"})`,
      `f.write(binascii.a2b_base64(${pyStr(b64.slice(i, i + b64PerExec))}))`,
      "f.close()",
    ].join("\n"));
  }
  codes.push(raw
    ? [
      "import os, binascii, hashlib",
      "h = hashlib.sha256()",
      "b = bytearray(512)",
      `with open(${pyStr(tmpN)}, 'rb') as f:`,
      " while True:",
      "  n = f.readinto(b)",
      "  if not n: break",
      "  h.update(b if n == 512 else b[:n])",
      ...replace,
    ].join("\n")
    : ["import os, binascii", `_z = open(${pyStr(tmpZ)}, 'rb')`, ...unpack("_z"), "_z.close()", `os.remove(${pyStr(tmpZ)})`].join("\n"));

  // Several execs per process, chained with "+", within the command-line limit
  const processes: string[][] = [];
  let cur: string[] = [];
  let chars = 0;
  for (const code of codes) {
    if (cur.length > 0 && chars + code.length > maxCode) {
      processes.push(cur);
      cur = [];
      chars = 0;
    }
    if (cur.length > 0) cur.push("+");
    cur.push("exec", code);
    chars += code.length;
  }
  if (cur.length > 0) processes.push(cur);

  return {
    mode,
    sha256,
    originalBytes: data.length,
    compressedBytes: z.length,
    processes,
  };
}

/** Checks the last process's output: the board copy must have the planned hash. */
export function checkCompressedUpload(stdout: string, plan: CompressedUploadPlan): void {
  const line = stdout.split(/\r?\n/).map(l => l.trim()).find(l => l.startsWith(`${MARK}:`));
  if (!line) throw new Error(`Unexpected answer from the board: ${stdout.trim().slice(0, 200) || "(empty)"}`);
  const got = line.slice(MARK.length + 1).toLowerCase();
  if (got !== plan.sha256) throw new Error(`The board copy has a different hash after the upload (${got.slice(0, 12)}…)`);
}

/** True when the board cannot unpack (firmware without the `deflate` module). */
export function isMissingDeflate(errorText: string): boolean {
  return /no module named '?deflate'?|importerror.*deflate/i.test(errorText);
}
