import { test } from "node:test";
import * as assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { spawnSync, SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { computeHunk, applyHunk, computeHunks, applyHunks, planDeltaUpload, checkDeltaResult, MAX_HUNKS } from "../deltaUpload";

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
  assert.equal(plan.hunks.length, 1);
  assert.equal(plan.hunks[0].insert.toString(), "cambiada\n");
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
  assert.deepEqual(inflateSync(Buffer.from(b64, "base64")), Buffer.concat(plan.hunks.map(h => h.insert)));
});

test("board answer: ok with the right hash, base differs, or error", () => {
  const big = lines(1000); const changed = [...big]; changed[1] = "x\n";
  const plan = planDeltaUpload(buf(big), buf(changed), "/big.py")!;
  assert.equal(checkDeltaResult(`MPYWB_DELTA:ok:${plan.sha256}\r\n`, plan), "ok");
  assert.equal(checkDeltaResult("MPYWB_DELTA:base\n", plan), "base");
  assert.throws(() => checkDeltaResult(`MPYWB_DELTA:ok:${"0".repeat(64)}`, plan), /different hash/);
  assert.throws(() => checkDeltaResult("Traceback", plan), /Unexpected answer/);
});

test("line diff finds separate regions, and they rebuild the new file", () => {
  const base = lines(1000);
  const edits: Array<(l: string[]) => string[]> = [
    l => { l[10] = "a\n"; l[990] = "b\n"; return l; },                       // two far apart
    l => { for (const i of [5, 200, 400, 600, 800]) l[i] = `cambio ${i}\n`; return l; },
    l => { l.splice(300, 4); l.splice(700, 0, "x\n", "y\n"); return l; },     // delete + insert
    l => { l[100] = "a\n"; l[102] = "b\n"; return l; },                      // close: merged
    l => [...l.slice(1), "fin\n"],
    l => l,
    () => [],
  ];
  for (const edit of edits) {
    const oldBuf = buf(base), newBuf = buf(edit([...base]));
    const hs = computeHunks(oldBuf, newBuf);
    assert.deepEqual(applyHunks(oldBuf, hs), newBuf);
    for (let i = 1; i < hs.length; i++) assert.ok(hs[i].start >= hs[i - 1].oldEnd);
  }
  const far = [...base]; far[10] = "a\n"; far[990] = "b\n";
  assert.equal(computeHunks(buf(base), buf(far)).length, 2);
  const close = [...base]; close[100] = "a\n"; close[102] = "b\n";
  assert.equal(computeHunks(buf(base), buf(close)).length, 1);
  // Too different for the line diff: one region
  const many = base.map((l, i) => i % 2 ? `otra ${i}\n` : l);
  assert.equal(computeHunks(buf(base), buf(many), 50).length, 1);
});

test("two far changes are sent as a delta; too many regions fall back to one span", () => {
  const big = lines(1000);
  const far = [...big]; far[10] = "a\n"; far[990] = "b\n";
  const plan = planDeltaUpload(buf(big), buf(far), "/big.py")!;
  assert.equal(plan.hunks.length, 2);
  assert.ok(plan.insertBytes < 10);
  const scattered = [...big];
  for (let i = 0; i < 1000; i += 1000 / (MAX_HUNKS + 10)) scattered[Math.floor(i)] = "z\n";
  const p2 = planDeltaUpload(buf(big), buf(scattered), "/big.py");
  assert.ok(p2 === null || p2.hunks.length === 1);
});

/** Runs the board code in CPython against a real file (deflate is not in CPython: no compression). */
function runBoardCode(oldBuf: Buffer, newBuf: Buffer, onBoard: Buffer = oldBuf): { answer: "ok" | "base"; file: Buffer; tmpLeft: boolean } | undefined {
  const py: string | undefined = ["python3", "python"].find((c: string): boolean => spawnSync(c, ["--version"]).status === 0);
  if (!py) return undefined;
  const dir = mkdtempSync(path.join(tmpdir(), "mpywb-delta-")).split(path.sep).join("/");
  try {
    const dst = `${dir}/big.py`;
    writeFileSync(dst, onBoard);
    const plan = planDeltaUpload(oldBuf, newBuf, dst, { deflate: false })!;
    assert.ok(plan, "expected a delta plan");
    const res: SpawnSyncReturns<string> = spawnSync(py, ["-c", plan.code], { encoding: "utf8" });
    assert.equal(res.status, 0, String(res.stderr));
    return { answer: checkDeltaResult(String(res.stdout), plan), file: readFileSync(dst), tmpLeft: existsSync(dst + ".d~") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("board code applies several regions exactly, and refuses a different base", (t) => {
  const base = lines(1500);
  const edits: Array<(l: string[]) => string[]> = [
    l => { l[0] = "inicio\n"; l[1499] = "final\n"; return l; },
    l => { for (const i of [3, 250, 251, 700, 1200]) l[i] = `cambio ${i}\n`; l.splice(900, 10); return l; },
    l => [...l.slice(0, 600), ...lines(40, "nuevo"), ...l.slice(600)],
  ];
  for (const edit of edits) {
    const oldBuf = buf(base), newBuf = buf(edit([...base]));
    const r = runBoardCode(oldBuf, newBuf);
    if (!r) { t.skip("no Python"); return; }
    assert.equal(r.answer, "ok");
    assert.deepEqual(r.file, newBuf);
    assert.equal(r.tmpLeft, false);
  }
  // The board copy was changed by someone else: nothing is touched
  const other = Buffer.concat([buf(base), randomBytes(10)]);
  const changed = [...base]; changed[5] = "x\n";
  const r = runBoardCode(buf(base), buf(changed), other)!;
  assert.equal(r.answer, "base");
  assert.deepEqual(r.file, other);
  assert.equal(r.tmpLeft, false);
});

test("random edits always rebuild the new file", () => {
  let seed = 7;
  const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let round = 0; round < 300; round++) {
    const base = lines(50 + rnd(300));
    const l = [...base];
    for (let e = rnd(12); e >= 0; e--) {
      const i = rnd(l.length + 1);
      const op = rnd(3);
      if (op === 0) l.splice(i, 1 + rnd(3));
      else if (op === 1) l.splice(i, 0, `nueva ${round} ${e}\n`);
      else if (i < l.length) l[i] = `cambiada ${round} ${e}\n`;
    }
    const oldBuf = buf(base), newBuf = buf(l);
    assert.deepEqual(applyHunks(oldBuf, computeHunks(oldBuf, newBuf)), newBuf);
    assert.deepEqual(applyHunks(oldBuf, computeHunks(oldBuf, newBuf, 3)), newBuf);
  }
});
