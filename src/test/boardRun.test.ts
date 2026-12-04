import { test } from "node:test";
import * as assert from "node:assert/strict";
import { buildBoardFileProbe, parseBoardFileProbe, decideRun, buildBoardRunCode } from "../boardRun";

const SHA = "a".repeat(64);

test("probe output: missing, file with hash, folder or no hashlib", () => {
  assert.deepEqual(parseBoardFileProbe("MPYWB_PROBE:missing\r\n"), { exists: false });
  assert.deepEqual(parseBoardFileProbe(`noise\r\nMPYWB_PROBE:exists:${SHA.toUpperCase()}\r\n`), { exists: true, sha256: SHA });
  assert.deepEqual(parseBoardFileProbe("MPYWB_PROBE:exists:\n"), { exists: true });
  assert.throws(() => parseBoardFileProbe(""), /Unexpected answer/);
  assert.throws(() => parseBoardFileProbe("Traceback ..."), /Unexpected answer/);
});

test("probe code quotes the path as a Python string", () => {
  const code = buildBoardFileProbe("/lib/it's \"odd\".py");
  assert.ok(code.includes(`os.stat("/lib/it's \\"odd\\".py")`));
});

test("run decision never runs a missing or different board copy", () => {
  assert.equal(decideRun({ exists: false }, SHA), "missing");
  assert.equal(decideRun({ exists: true, sha256: SHA }, SHA.toUpperCase()), "run");
  assert.equal(decideRun({ exists: true, sha256: "b".repeat(64) }, SHA), "differs");
  // Firmware without hashlib: the board copy runs as is
  assert.equal(decideRun({ exists: true }, SHA), "run");
});

test("run code imports importable files and executes the board file otherwise", () => {
  assert.equal(buildBoardRunCode("blink.py", "/blink.py", "/"), "import blink");
  assert.equal(buildBoardRunCode("lib/util.py", "/lib/util.py", "/"), "import lib.util");
  assert.equal(buildBoardRunCode("prueba-1.py", "/prueba-1.py", "/"),
    `exec(open("/prueba-1.py").read(), {'__name__': '__main__'})`);
  assert.equal(buildBoardRunCode("main.py", "/app/main.py", "/app"),
    `exec(open("/app/main.py").read(), {'__name__': '__main__'})`);
});
