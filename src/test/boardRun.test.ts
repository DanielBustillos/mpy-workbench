import { test } from "node:test";
import * as assert from "node:assert/strict";
import { buildBoardFileProbe, parseBoardFileProbe, decideRun, buildBoardRunCode, buildMakeDirsCode, buildRenameCode, parseRenameResult, buildStatCode, parseStatResult } from "../boardRun";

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

test("rename uses os.rename with quoted paths, never mpremote fs mv", () => {
  const code = buildRenameCode("/a b.py", "/it's.py");
  assert.ok(code.includes(`os.rename("/a b.py", "/it's.py")`));
  assert.ok(!code.includes("fs mv"));
});

test("rename result: ok, missing source, existing destination, no answer", () => {
  assert.doesNotThrow(() => parseRenameResult("MPYWB_RENAME:ok\r\n", "/a", "/b"));
  assert.throws(() => parseRenameResult("MPYWB_RENAME:missing\n", "/a", "/b"), /\/a does not exist/);
  assert.throws(() => parseRenameResult("MPYWB_RENAME:exists\n", "/a", "/b"), /\/b already exists/);
  assert.throws(() => parseRenameResult("", "/a", "/b"), /Unexpected answer/);
});

test("stat result: folder, file, missing, no answer", () => {
  assert.ok(buildStatCode("/lib").includes(`os.stat("/lib")`));
  assert.deepEqual(parseStatResult("MPYWB_STAT:16384:0\r\n"), { mode: 16384, size: 0, isDir: true });
  assert.deepEqual(parseStatResult("MPYWB_STAT:32768:120\n"), { mode: 32768, size: 120, isDir: false });
  assert.equal(parseStatResult("MPYWB_STAT:missing\n"), null);
  assert.throws(() => parseStatResult("Traceback"), /Unexpected answer/);
});

test("run code with an expected hash checks the board copy before running", () => {
  const plain = buildBoardRunCode("/app.py", "app.py");
  assert.ok(!plain.includes("hashlib"));
  const guarded = buildBoardRunCode("/app.py", "app.py", SHA.toUpperCase());
  assert.ok(guarded.includes(`== "${SHA}"`));
  assert.ok(guarded.includes(` exec(_c, {'__name__': '__main__'})`)); // runs only inside "if _ok:"
  assert.ok(guarded.includes("is not the file you saved"));
});
