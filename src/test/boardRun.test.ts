import { test } from "node:test";
import * as assert from "node:assert/strict";
import { buildBoardFileProbe, parseBoardFileProbe, decideRun, buildBoardRunCode, buildMakeDirsCode } from "../boardRun";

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

test("run code executes the board file as __main__, never imports it", () => {
  const code = buildBoardRunCode("/random.py", "src/random.py");
  assert.ok(code.includes(`open("/random.py").read()`));
  assert.ok(code.includes(`compile(_s, "src/random.py", 'exec')`));
  assert.ok(code.includes("exec(_c, {'__name__': '__main__'})"));
  assert.ok(!/^import /m.test(code));
});

test("makedirs code creates every level, parents first", () => {
  const code = buildMakeDirsCode("/lib/sub/deep/");
  assert.ok(code.includes(`for d in ["/lib","/lib/sub","/lib/sub/deep"]:`));
  assert.ok(code.includes("except OSError:"));
});
