import { test } from "node:test";
import * as assert from "node:assert/strict";
import { RunOnSave } from "../runOnSave";

function fake(opts: { target?: boolean; fail?: string[]; uploadMs?: number } = {}) {
  const log: string[] = [];
  const r = new RunOnSave<string>({
    stop: async () => { log.push("stop"); },
    upload: async items => {
      log.push("upload " + items.join(","));
      if (opts.uploadMs) await new Promise(res => setTimeout(res, opts.uploadMs));
      return items.filter(i => opts.fail?.includes(i));
    },
    run: async () => { log.push("run"); },
    hasTarget: () => opts.target !== false,
  });
  return { r, log };
}

test("save stops the program, uploads, then runs it again", async () => {
  const { r, log } = fake();
  await r.saved(["a.py", "b.py"]);
  assert.deepEqual(log, ["stop", "upload a.py,b.py", "run"]);
});

test("nothing run yet: only upload", async () => {
  const { r, log } = fake({ target: false });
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
  const second = r.saved(["b.py"]);
  const third = r.saved(["c.py"]);
  await Promise.all([first, second, third]);
  assert.deepEqual(log, ["stop", "upload a.py", "stop", "upload b.py,c.py", "run"]);
});
