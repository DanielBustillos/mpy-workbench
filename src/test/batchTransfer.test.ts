import { test } from "node:test";
import * as assert from "node:assert/strict";
import { buildCopyBatches, countUpToDate, foldersToCreate, buildMakeFoldersCode, buildHashListCode, parseHashList, needsDownload, needsUpload, chunk } from "../batchTransfer";

const SHA = "a".repeat(64);

test("copy batches chain fs cp with + and respect the file and length limits", () => {
  const pairs = Array.from({ length: 5 }, (_, i) => ({ src: `f${i}.py`, dst: `:/f${i}.py` }));
  const batches = buildCopyBatches(pairs, 2);
  assert.equal(batches.length, 3);
  assert.deepEqual(batches[0].args, ["fs", "cp", "f0.py", ":/f0.py", "+", "fs", "cp", "f1.py", ":/f1.py"]);
  assert.deepEqual(batches[2].args, ["fs", "cp", "f4.py", ":/f4.py"]);
  // Length limit: long paths split even below the file limit
  const long = buildCopyBatches(pairs, 25, 40);
  assert.ok(long.length > 1);
  assert.equal(long.flatMap(b => b.pairs).length, 5);
  // A single path longer than the limit still gets its own batch
  assert.equal(buildCopyBatches([{ src: "x".repeat(100), dst: ":/y" }], 25, 10).length, 1);
  assert.deepEqual(buildCopyBatches([]), []);
});

test("counts copies mpremote skipped as up to date", () => {
  assert.equal(countUpToDate("cp a :/a\r\nUp to date: /a\r\ncp b :/b\r\n"), 1);
  assert.equal(countUpToDate(""), 0);
});

test("folders to create include parents, shallowest first, once", () => {
  assert.deepEqual(foldersToCreate(["/main.py", "/lib/a/x.py", "/lib/b.py", "/lib/a/y.py"]), ["/lib", "/lib/a"]);
  assert.deepEqual(foldersToCreate(["/main.py"]), []);
  assert.ok(buildMakeFoldersCode(["/lib", "/lib/a"]).includes(`for d in ["/lib","/lib/a"]:`));
});

test("hash list: code quotes paths; output gives hash, missing or no hashlib", () => {
  assert.ok(buildHashListCode(["/it's.py"]).includes(`for p in ["/it's.py"]:`));
  const m = parseHashList(`MPYWB_HASH:${SHA.toUpperCase()}:/a:b.py\r\nMPYWB_HASH:missing:/gone.py\nMPYWB_HASH:nohash:/c.py\n`);
  assert.equal(m.get("/a:b.py"), SHA);
  assert.equal(m.get("/gone.py"), null);
  assert.ok(m.has("/c.py") && m.get("/c.py") === undefined);
  assert.equal(parseHashList("").size, 0);
  assert.throws(() => parseHashList("Traceback (most recent call last)"), /Unexpected answer/);
});

test("download only files that are new locally, differ, or cannot be compared", () => {
  assert.equal(needsDownload(undefined, SHA), true);
  assert.equal(needsDownload(SHA.toUpperCase(), SHA), false);
  assert.equal(needsDownload(SHA, "b".repeat(64)), true);
  assert.equal(needsDownload(SHA, undefined), true);
  assert.equal(needsDownload(SHA, null), false);
});

test("chunk splits a list", () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
});

test("upload only files missing on the board, different, or not comparable; force adds -f", () => {
  assert.equal(needsUpload(SHA, SHA), false);
  assert.equal(needsUpload(SHA.toUpperCase(), SHA), false);
  assert.equal(needsUpload(SHA, null), true);
  assert.equal(needsUpload(SHA, undefined), true);
  assert.equal(needsUpload(SHA, "b".repeat(64)), true);
  assert.deepEqual(buildCopyBatches([{ src: "a", dst: ":/a" }], 25, 8000, true)[0].args, ["fs", "cp", "-f", "a", ":/a"]);
});
