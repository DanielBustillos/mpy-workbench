import { test } from "node:test";
import * as assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { computeHunk, applyHunk, planDeltaUpload, checkDeltaResult } from "../deltaUpload";

const lines = (n: number, tag = "") => Array.from({ length: n }, (_, i) => `valor_${i} = ${i}  # linea de relleno ${tag}\n`);
const buf = (l: string[]) => Buffer.from(l.join(""));

test("hunk covers exactly the changed region, for any edit", () => {
  const base = lines(200);
  const edits: Array<(l: string[]) => string[]> = [
    l => { l[100] = "cambiada\n"; return l; },
    l => l.slice(1),                       // delete first line
    l => [...l, "nueva al final\n"],       // append
    l => ["nueva al inicio\n", ...l],      // prepend
    l => { l.splice(50, 3); return l; },   // delete in the middle
    l => { l[10] = "a\n"; l[190] = "b\n"; return l; }, // two places
    l => l,                                // no change
    () => [],                              // everything deleted
  ];
  for (const edit of edits) {
    const oldBuf = buf(base);
    const newBuf = buf(edit([...base]));
    const h = computeHunk(oldBuf, newBuf);
    assert.deepEqual(applyHunk(oldBuf, h), newBuf);
    assert.ok(h.start <= h.oldEnd && h.oldEnd <= oldBuf.length);
  }
  // Repeated characters: prefix and suffix must not overlap
  const h = computeHunk(Buffer.from("aaaa"), Buffer.from("aaaaaa"));
  assert.deepEqual(applyHunk(Buffer.from("aaaa"), h), Buffer.from("aaaaaa"));
  assert.equal(h.insert.length, 2);
});

test("only large files with a small change are sent as a delta", () => {
  const big = lines(1000);
  const changed = [...big]; changed[500] = "cambiada\n";
  const plan = planDeltaUpload(buf(big), buf(changed), "/lib/big.py")!;
  assert.ok(plan);
  assert.equal(plan.hunk.insert.toString(), "cambiada");
  assert.ok(plan.code.includes(`open("/lib/big.py.d~", 'wb')`));
  assert.ok(!plan.code.includes("deflate"));
  // small file
  assert.equal(planDeltaUpload(buf(lines(20)), buf(lines(21)), "/a.py"), null);
  // large change
  assert.equal(planDeltaUpload(buf(big), buf(lines(1000, "todo distinto")), "/a.py"), null);
});

test("a larger inserted block is compressed", () => {
  const big = lines(1000);
  const changed = [...big.slice(0, 500), ...lines(60, "nuevo"), ...big.slice(500)];
  const plan = planDeltaUpload(buf(big), buf(changed), "/big.py")!;
  assert.ok(plan.code.includes("deflate.DeflateIO"));
  const b64 = /a2b_base64\("([^"]*)"\)/.exec(plan.code)![1];
  assert.deepEqual(inflateSync(Buffer.from(b64, "base64")), plan.hunk.insert);
});

test("board answer: ok with the right hash, base differs, or error", () => {
  const big = lines(1000); const changed = [...big]; changed[1] = "x\n";
  const plan = planDeltaUpload(buf(big), buf(changed), "/big.py")!;
  assert.equal(checkDeltaResult(`MPYWB_DELTA:ok:${plan.sha256}\r\n`, plan), "ok");
  assert.equal(checkDeltaResult("MPYWB_DELTA:base\n", plan), "base");
  assert.throws(() => checkDeltaResult(`MPYWB_DELTA:ok:${"0".repeat(64)}`, plan), /different hash/);
  assert.throws(() => checkDeltaResult("Traceback", plan), /Unexpected answer/);
});
