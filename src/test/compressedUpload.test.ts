import { test } from "node:test";
import * as assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { createHash, randomBytes } from "node:crypto";
import { planCompressedUpload, checkCompressedUpload, isMissingDeflate } from "../compressedUpload";

const text = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => `valor_${i} = ${i}  # linea de relleno\n`).join(""));

test("small or incompressible files are not compressed", () => {
  assert.equal(planCompressedUpload(text(10), "/a.py"), null);
  assert.equal(planCompressedUpload(randomBytes(20000), "/img.bin"), null);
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
