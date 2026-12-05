import { test } from "node:test";
import * as assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { mergeSynced, parseSynced, readSyncedFile, serializeSynced, writeSyncedFile } from "../syncedRecord";

test("reads the plugin's format and older hash-only entries", () => {
  assert.deepEqual(parseSynced('{"/a.py":["AB",3],"/b.py":"cd","/x":5}'), { "/a.py": ["ab", 3], "/b.py": ["cd", -1] });
  assert.deepEqual(parseSynced("{not json"), {});
  assert.equal(serializeSynced({ "/b": ["2", 1], "/a": ["1", 2] }), '{"/a":["1",2],"/b":["2",1]}');
});

test("removing a folder forgets what is under it", () => {
  const r = mergeSynced({ "/lib/a.py": ["1", 1], "/lib2.py": ["2", 2], "/main.py": ["3", 3] }, { "/new.py": ["4", 4] }, ["/lib"]);
  assert.deepEqual(r, { "/lib2.py": ["2", 2], "/main.py": ["3", 3], "/new.py": ["4", 4] });
});

test("writing keeps what the plugin wrote meanwhile, and only in an initialized project", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mpywb-synced-"));
  try {
    assert.equal(writeSyncedFile(dir, { "/a.py": ["1", 1] }, []), false);
    mkdirSync(path.join(dir, ".mpy-workbench"));
    writeFileSync(path.join(dir, ".mpy-workbench", "synced.json"), '{"/plugin.py":["9",9],"/a.py":["0",0]}');
    assert.equal(writeSyncedFile(dir, { "/a.py": ["1", 1] }, []), true);
    assert.deepEqual(readSyncedFile(dir), { "/a.py": ["1", 1], "/plugin.py": ["9", 9] });
    assert.equal(readFileSync(path.join(dir, ".mpy-workbench", "synced.json"), "utf8"), '{"/a.py":["1",1],"/plugin.py":["9",9]}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
