import { test } from "node:test";
import * as assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { BoardLink, LinkUnavailableError } from "../boardLink";

// A stand-in for python/mpywb_link.py that speaks the same protocol (run with node)
const FAKE = String.raw`
const port = process.argv[2];
const send = o => process.stdout.write(JSON.stringify(o) + "\n");
if (port === "busy") { send({ ev: "closed", reason: "failed to access busy (it may be in use by another program)" }); process.exit(1); }
if (port === "noserial") { send({ ev: "closed", reason: "import: No module named 'serial'" }); process.exit(2); }
let interrupted = 0;
send({ ev: "ready" });
let buf = "";
process.stdin.on("data", d => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const req = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (req.op === "interrupt") { interrupted++; continue; }
    if (req.op === "input") { send({ ev: "out", data: req.data }); continue; }
    if (req.op === "close") process.exit(0);
    if (req.op === "args") {
      if (req.args[0] === "crash") process.exit(5);
      if (req.args[0] === "fail") send({ id: req.id, rc: 1, stdout: "", stderr: "mpremote: no\n" });
      else send({ id: req.id, rc: 0, stdout: JSON.stringify({ args: req.args, soft: req.soft_reset, interrupted }), stderr: "" });
    }
    if (req.op === "run") {
      send({ ev: "mode", mode: "run" });
      const bytes = Buffer.from("héllo\r\n");
      // split inside the two-byte é
      send({ ev: "out", data: bytes.subarray(0, 2).toString("base64") });
      send({ ev: "out", data: bytes.subarray(2).toString("base64") });
      send({ ev: "mode", mode: req.repl ? "repl" : "idle" });
      if (req.code === "raise") send({ id: req.id, rc: 1, err: "Traceback" });
      else if (req.code === "broken") send({ id: req.id, rc: 1, stdout: "", stderr: "mpremote: lost", err: "lost" });
      else send({ id: req.id, rc: 0, err: "" });
    }
    if (req.op === "repl") { send({ ev: "mode", mode: "repl" }); send({ id: req.id, rc: 0 }); }
  }
});
`;

function withFake(fn: (script: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "mpywb-link-"));
  const script = path.join(dir, "fake.js");
  writeFileSync(script, FAKE);
  return fn(script).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("runs commands, streams output (split UTF-8 kept whole) and tracks the mode", () => withFake(async script => {
  const link = new BoardLink("p", process.execPath, script);
  await link.start();
  assert.equal(link.mode, "idle");
  const r = await link.args(["fs", "ls", "/"], { softReset: true });
  assert.equal(r.rc, 0);
  assert.deepEqual(JSON.parse(r.stdout), { args: ["fs", "ls", "/"], soft: true, interrupted: 0 });
  assert.equal((await link.args(["fail"])).rc, 1);

  let out = "";
  const modes: string[] = [];
  link.onOutput(t => { out += t; });
  link.onMode(m => modes.push(m));
  assert.deepEqual(await link.run("ok", { repl: true }), { rc: 0, err: "" });
  assert.equal(out, "héllo\r\n");
  assert.deepEqual(modes, ["run", "repl"]);
  assert.deepEqual(await link.run("raise"), { rc: 1, err: "Traceback" });
  await assert.rejects(link.run("broken"), /lost/);

  link.interrupt();
  link.input("1+1\r");
  const after = await link.args(["x"]);
  assert.equal(JSON.parse(after.stdout).interrupted, 1);
  assert.ok(out.endsWith("1+1\r"));
  await link.close();
  assert.equal(link.mode, "closed");
  await assert.rejects(link.args(["x"]), /closed/);
}));

test("a busy port and a missing pyserial are reported differently", () => withFake(async script => {
  await assert.rejects(new BoardLink("busy", process.execPath, script).start(), (e: Error) => !(e instanceof LinkUnavailableError) && /in use by another program/.test(e.message));
  await assert.rejects(new BoardLink("noserial", process.execPath, script).start(), (e: Error) => e instanceof LinkUnavailableError);
}));

test("if the process dies, waiting requests fail and the link is closed", () => withFake(async script => {
  const link = new BoardLink("p", process.execPath, script);
  let reason = "";
  link.onClose(r => { reason = r; });
  await link.start();
  await assert.rejects(link.args(["crash"]), /mpremote/);
  assert.equal(link.mode, "closed");
  assert.ok(reason.length > 0);
}));
