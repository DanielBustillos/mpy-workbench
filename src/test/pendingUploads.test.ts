import { test } from "node:test";
import * as assert from "node:assert/strict";
import { PendingUpload, PendingUploads } from "../pendingUploads";

const item = (rel: string, localPath = `/ws/${rel}`): PendingUpload => ({ rel, localPath, devicePath: `/${rel}` });

test("keeps one entry per board path and persists changes", () => {
  let saved: PendingUpload[] = [];
  const p = new PendingUploads({ load: () => undefined, save: items => { saved = items; } });
  p.add(item("main.py", "/old/main.py"));
  p.add(item("main.py", "/new/main.py"));
  p.add(item("lib/a.py"));
  assert.equal(p.size, 2);
  assert.deepEqual(saved.map(i => i.rel), ["lib/a.py", "main.py"]);
  assert.equal(saved.find(i => i.rel === "main.py")!.localPath, "/new/main.py");
});

test("restores the list from the store", () => {
  const p = new PendingUploads({ load: () => [item("boot.py")], save: () => {} });
  assert.equal(p.size, 1);
  assert.ok(p.has("/boot.py"));
});

test("flush uploads everything, keeps failures pending", async () => {
  const p = new PendingUploads();
  p.add(item("ok.py"));
  p.add(item("busy.py"));
  let changes = 0;
  p.onDidChange(() => changes++);
  const res = await p.flush(async i => {
    if (i.rel === "busy.py") throw new Error("port in use");
  });
  assert.deepEqual(res.uploaded, ["ok.py"]);
  assert.deepEqual(res.failed, [{ rel: "busy.py", error: "port in use" }]);
  assert.deepEqual(p.list().map(i => i.rel), ["busy.py"]);
  assert.equal(changes, 1);
});

test("a file saved again during a flush stays pending with its new path", async () => {
  const p = new PendingUploads();
  p.add(item("main.py", "/v1"));
  await p.flush(async () => { p.add(item("main.py", "/v2")); });
  assert.equal(p.list()[0]?.localPath, "/v2");
});

test("concurrent flushes do not overlap", async () => {
  const p = new PendingUploads();
  p.add(item("a.py"));
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const first = p.flush(async () => { calls++; await gate; });
  const second = await p.flush(async () => { calls++; });
  assert.deepEqual(second, { uploaded: [], failed: [] });
  release();
  await first;
  assert.equal(calls, 1);
  assert.equal(p.size, 0);
});
