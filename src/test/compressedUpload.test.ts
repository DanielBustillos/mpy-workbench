import { test } from "node:test";
import * as assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { createHash, randomBytes } from "node:crypto";
import { spawnSync, SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { planCompressedUpload, checkCompressedUpload, isMissingDeflate, reprLength, sendsFasterAsBase64 } from "../compressedUpload";

const text = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => `valor_${i} = ${i}  # linea de relleno\n`).join(""));

test("small text files are left to fs cp; binaries are sent as base64", () => {
  assert.equal(planCompressedUpload(text(10), "/a.py"), null);
  assert.equal(planCompressedUpload(randomBytes(20000), "/img.bin")!.mode, "base64");
  assert.equal(planCompressedUpload(randomBytes(2000), "/img.bin")!.mode, "base64");
  assert.equal(planCompressedUpload(randomBytes(500), "/img.bin"), null);
  assert.equal(planCompressedUpload(text(2000), "/a.py")!.mode, "deflate");
  // Board without deflate: text goes through fs cp, binaries still as base64
  assert.equal(planCompressedUpload(text(2000), "/a.py", { deflate: false }), null);
  assert.equal(planCompressedUpload(randomBytes(20000), "/img.bin", { deflate: false })!.mode, "base64");
});

test("reprLength counts what fs cp sends", () => {
  assert.equal(reprLength(Buffer.from("ab")), 2);
  assert.equal(reprLength(Buffer.from("a\n'\\")), 1 + 2 + 2 + 2);
  assert.equal(reprLength(Buffer.from([0, 0xff, 0x7f])), 12);
  assert.ok(sendsFasterAsBase64(randomBytes(4000)));
  assert.ok(!sendsFasterAsBase64(text(200)));
});

/** Runs the board code of a base64 plan in CPython (no deflate needed), in a temp folder. */
function runInPython(data: Buffer, opts: Parameters<typeof planCompressedUpload>[2]): { out: string; written?: Buffer; leftovers: string[] } | undefined {
  const py: string | undefined = ["python3", "python"].find((c: string): boolean => spawnSync(c, ["--version"]).status === 0);
  if (!py) return undefined;
  const dir = mkdtempSync(path.join(tmpdir(), "mpywb-b64-")).split(path.sep).join("/");
  try {
    const dst = `${dir}/sub/img.bin`;
    // Board paths start at "/": drop a Windows drive letter ("C:"), and run Python from
    // that drive so "/Users/..." still points at the temp folder
    const plan = planCompressedUpload(data, dst.replace(/^[A-Za-z]:/, ""), opts)!;
    assert.equal(plan.mode, "base64");
    let out = "";
    for (const args of plan.processes) {
      for (const code of args.filter((_, i) => args[i - 1] === "exec")) {
        const res: SpawnSyncReturns<string> = spawnSync(py!, ["-c", code], { encoding: "utf8", cwd: dir });
        assert.equal(res.status, 0, String(res.stderr));
        out += String(res.stdout);
      }
    }
    checkCompressedUpload(out, plan);
    const leftovers = [".n~", ".z~"].filter(s => existsSync(dst + s));
    return { out, written: readFileSync(dst), leftovers };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("base64 plans write the exact bytes (one exec, and chunks over several execs)", (t) => {
  const data = randomBytes(30000);
  for (const opts of [{}, { b64PerExec: 8000, maxCodePerProcess: 20000 }]) {
    const r = runInPython(data, opts);
    if (!r) { t.skip("no Python"); return; }
    assert.deepEqual(r.written, data);
    assert.deepEqual(r.leftovers, []);
  }
});

test("plan unpacks to the same bytes and hash", () => {
  const data = text(2000);
  const plan = planCompressedUpload(data, "/lib/big.py", { b64PerExec: 4000, maxCodePerProcess: 9000 })!;
  assert.ok(plan.compressedBytes < data.length / 2);
  assert.equal(plan.sha256, createHash("sha256").update(data).digest("hex"));
  const codes = plan.processes.flat().filter((a, i, all) => all[i - 1] === "exec");
  // The base64 chunks, in order, rebuild the zlib stream of the file
  const b64 = codes.slice(0, -1).map(c => /a2b_base64\("([^"]*)"\)/.exec(c)![1]).join("");
  assert.deepEqual(inflateSync(Buffer.from(b64, "base64")), data);
  assert.ok(codes[0].includes(`open("/lib/big.py.z~", 'wb')`));
  assert.ok(codes[0].includes(`for d in ["/lib"]:`));
  assert.ok(codes[1].includes(`open("/lib/big.py.z~", 'ab')`));
  assert.ok(codes[codes.length - 1].includes(`os.rename("/lib/big.py.n~", "/lib/big.py")`));
});

test("execs are chained with + and split across processes under the size limit", () => {
  const plan = planCompressedUpload(text(20000), "/big.py", { b64PerExec: 3000, maxCodePerProcess: 7000 })!;
  assert.ok(plan.processes.length > 1);
  for (const args of plan.processes) {
    const code = args.filter((a, i) => args[i - 1] === "exec").join("");
    assert.ok(code.length <= 7000 || args.length === 2);
    for (let i = 2; i < args.length; i += 3) assert.equal(args[i], "+");
  }
});

test("result check and missing deflate detection", () => {
  const plan = planCompressedUpload(text(2000), "/a.py")!;
  assert.doesNotThrow(() => checkCompressedUpload(`x\r\nMPYWB_UP:${plan.sha256.toUpperCase()}\r\n`, plan));
  assert.throws(() => checkCompressedUpload(`MPYWB_UP:${"0".repeat(64)}`, plan), /different hash/);
  assert.throws(() => checkCompressedUpload("", plan), /Unexpected answer/);
  assert.ok(isMissingDeflate("ImportError: no module named 'deflate'"));
  assert.ok(!isMissingDeflate("OSError: [Errno 2] ENOENT"));
});

test("a file that fits in one command is unpacked from RAM in a single exec", () => {
  const data = text(2000);
  const plan = planCompressedUpload(data, "/lib/big.py")!;
  assert.equal(plan.processes.length, 1);
  assert.equal(plan.processes[0].length, 2);
  const code = plan.processes[0][1];
  assert.ok(!code.includes(".z~"));
  const b64 = /a2b_base64\("([^"]*)"\)/.exec(code)![1];
  assert.deepEqual(inflateSync(Buffer.from(b64, "base64")), data);
  assert.ok(code.includes(`os.rename("/lib/big.py.n~", "/lib/big.py")`));
});
