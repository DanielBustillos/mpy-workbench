import { test } from "node:test";
import * as assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { mergeSynced, parseSyncedFile, readBase, readSyncedFile, recordOf, serializeSyncedFile, writeSyncedFile } from "../syncedRecord";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

test("reads the plugin's per-board format, and an older one-board record", () => {
  const f = parseSyncedFile('{"v":2,"boards":{"b1":{"/a.py":["AB",3],"/x":5},"b2":{}}}');
  assert.deepEqual(f, { boards: { b1: { "/a.py": ["ab", 3] }, b2: {} } });
  assert.deepEqual(recordOf(f, "b1"), { "/a.py": ["ab", 3] });
  assert.deepEqual(recordOf(f, "b3"), {}, "another board starts with no record");
  const old = parseSyncedFile('{"/a.py":["AB",3],"/b.py":"cd"}');
  assert.deepEqual(recordOf(old, "any"), { "/a.py": ["ab", 3], "/b.py": ["cd", -1] });
  assert.deepEqual(parseSyncedFile("{not json"), { boards: {} });
  assert.equal(serializeSyncedFile({ boards: { z: { "/b": ["2", 1], "/a": ["1", 2] }, a: {} } }), '{"boards":{"a":{},"z":{"/a":["1",2],"/b":["2",1]}},"v":2}');
});

test("removing a folder forgets what is under it", () => {
  const r = mergeSynced({ "/lib/a.py": ["1", 1], "/lib2.py": ["2", 2], "/main.py": ["3", 3] }, { "/new.py": ["4", 4] }, ["/lib"]);
  assert.deepEqual(r, { "/lib2.py": ["2", 2], "/main.py": ["3", 3], "/new.py": ["4", 4] });
});

test("writing keeps the other boards and what the plugin wrote meanwhile, only in an initialized project", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mpywb-synced-"));
  try {
    assert.equal(writeSyncedFile(dir, "b1", { "/a.py": ["1", 1] }, []), false);
    mkdirSync(path.join(dir, ".mpy-workbench"));
    writeFileSync(path.join(dir, ".mpy-workbench", "synced.json"), '{"v":2,"boards":{"b1":{"/plugin.py":["9",9],"/a.py":["0",0]},"b2":{"/a.py":["7",7]}}}');
    assert.equal(writeSyncedFile(dir, "b1", { "/a.py": ["1", 1] }, []), true);
    assert.deepEqual(readSyncedFile(dir)?.boards, { b1: { "/a.py": ["1", 1], "/plugin.py": ["9", 9] }, b2: { "/a.py": ["7", 7] } });
    assert.match(readFileSync(path.join(dir, ".mpy-workbench", ".gitignore"), "utf8"), /synced\.json\nbase\/\n/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an old one-board record goes to the first board that saves", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mpywb-synced-"));
  try {
    mkdirSync(path.join(dir, ".mpy-workbench"));
    writeFileSync(path.join(dir, ".mpy-workbench", "synced.json"), '{"/a.py":["0",1]}');
    writeSyncedFile(dir, "b1", { "/b.py": ["2", 2] }, []);
    assert.deepEqual(readSyncedFile(dir), { boards: { b1: { "/a.py": ["0", 1], "/b.py": ["2", 2] } } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keeps a copy of each recorded file's bytes, and only of the ones still recorded", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mpywb-synced-"));
  try {
    mkdirSync(path.join(dir, ".mpy-workbench"));
    const f = path.join(dir, "a.py");
    writeFileSync(f, "v1");
    writeSyncedFile(dir, "b1", { "/a.py": [sha("v1"), 2] }, [], { "/a.py": f });
    assert.equal(readBase(dir, sha("v1"))?.toString(), "v1");
    writeFileSync(f, "v22");
    writeSyncedFile(dir, "b1", { "/a.py": [sha("v1"), 2] }, [], { "/a.py": f });
    assert.equal(readBase(dir, sha("v1"))?.toString(), "v1", "a file that changed since is not kept under the old hash");
    writeSyncedFile(dir, "b1", { "/a.py": [sha("v22"), 3] }, [], { "/a.py": f });
    assert.deepEqual(readdirSync(path.join(dir, ".mpy-workbench", "base")), [sha("v22")]);
    writeSyncedFile(dir, "b1", {}, ["/a.py"]);
    assert.equal(existsSync(path.join(dir, ".mpy-workbench", "base", sha("v22"))), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
