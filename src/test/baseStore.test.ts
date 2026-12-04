import { test } from "node:test";
import * as assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { BaseStore } from "../baseStore";

const tmp = () => mkdtempSync(path.join(tmpdir(), "mpywb-store-"));

test("copies survive a new store (a VS Code restart)", async () => {
  const dir = tmp();
  try {
    const a = new BaseStore(dir);
    await a.set("/lib/big.py", Buffer.from("version 1"));
    await a.set("/lib/big.py", Buffer.from("version 2"));
    await a.set("/main.py", Buffer.from("main"));
    const b = new BaseStore(dir);
    assert.deepEqual(await b.get("/lib/big.py"), Buffer.from("version 2"));
    assert.deepEqual(await b.get("/main.py"), Buffer.from("main"));
    assert.equal(await b.get("/other.py"), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("forgetting a folder or everything also removes the files on disk", async () => {
  const dir = tmp();
  try {
    const a = new BaseStore(dir);
    await a.set("/lib/a.py", Buffer.from("a"));
    await a.set("/lib/sub/b.py", Buffer.from("b"));
    await a.set("/libx.py", Buffer.from("x"));
    await a.delete("/lib");
    const b = new BaseStore(dir);
    assert.equal(await b.get("/lib/a.py"), undefined);
    assert.equal(await b.get("/lib/sub/b.py"), undefined);
    assert.deepEqual(await b.get("/libx.py"), Buffer.from("x"));
    await b.delete();
    assert.deepEqual(readdirSync(dir), ["index.json"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("over the size limit, the least recently uploaded copies go", async () => {
  const dir = tmp();
  try {
    let t = 0;
    const a = new BaseStore(dir, 25, () => ++t);
    await a.set("/1.py", Buffer.alloc(10));
    await a.set("/2.py", Buffer.alloc(10));
    await a.set("/1.py", Buffer.alloc(10)); // used again: now the newest
    await a.set("/3.py", Buffer.alloc(10));
    const b = new BaseStore(dir, 25);
    assert.equal(await b.get("/2.py"), undefined);
    assert.ok(await b.get("/1.py"));
    assert.ok(await b.get("/3.py"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("without a folder it only keeps copies in memory", async () => {
  const a = new BaseStore();
  await a.set("/a.py", Buffer.from("a"));
  assert.deepEqual(await a.get("/a.py"), Buffer.from("a"));
  assert.equal(await new BaseStore().get("/a.py"), undefined);
});
