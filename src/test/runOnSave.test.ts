import { test } from "node:test";
import * as assert from "node:assert/strict";
import { RunOnSave } from "../runOnSave";

/** A board whose program is running (or not) at the start; stop and run change that. */
function fake(opts: { running?: boolean; fail?: string[]; uploadMs?: number } = {}) {
  const log: string[] = [];
  let running = opts.running !== false;
  const r = new RunOnSave<string>({
    stop: async () => { log.push("stop"); running = false; },
    upload: async items => {
      log.push("upload " + items.join(","));
      if (opts.uploadMs) await new Promise(res => setTimeout(res, opts.uploadMs));
      return items.filter(i => opts.fail?.includes(i));
    },
    run: async () => { log.push("run"); running = true; },
    isRunning: () => running,
  });
  return { r, log };
}

test("saving while the program runs: stop, upload, run it again", async () => {
  const { r, log } = fake();
  await r.saved(["a.py", "b.py"]);
  assert.deepEqual(log, ["stop", "upload a.py,b.py", "run"]);
});

test("saving while nothing runs: only upload", async () => {
  const { r, log } = fake({ running: false });
  await r.saved(["a.py"]);
  assert.deepEqual(log, ["upload a.py"]);
});

test("a failed upload does not run old code", async () => {
  const { r, log } = fake({ fail: ["b.py"] });
  await r.saved(["a.py", "b.py"]);
  assert.deepEqual(log, ["stop", "upload a.py,b.py"]);
});

test("saves during a cycle are uploaded after it, with a single run at the end", async () => {
  const { r, log } = fake({ uploadMs: 30 });
  const first = r.saved(["a.py"]);
  await new Promise(res => setTimeout(res, 5));
  assert.equal(r.busy, true);
  const second = r.saved(["b.py"]);
  const third = r.saved(["c.py"]);
  await Promise.all([first, second, third]);
  assert.deepEqual(log, ["stop", "upload a.py", "upload b.py,c.py", "run"]);
  assert.equal(r.busy, false);
});

test("a failure in an earlier batch of the same cycle still skips the run", async () => {
  const { r, log } = fake({ uploadMs: 30, fail: ["a.py"] });
  const first = r.saved(["a.py"]);
  await new Promise(res => setTimeout(res, 5));
  await Promise.all([first, r.saved(["b.py"])]);
  assert.deepEqual(log, ["stop", "upload a.py", "upload b.py"]);
});
