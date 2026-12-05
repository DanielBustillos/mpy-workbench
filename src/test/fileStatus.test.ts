import { test } from "node:test";
import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { stateOf, childrenOf, folderState, buildBoardWalkCode, parseBoardId, parseBoardWalk, summarize, planOnConnect, needsBoardHash, LocalEntry, BoardEntry } from "../fileStatus";

const L = (sha: string, size = 3, ignored = false): LocalEntry => ({ isDir: false, size, sha, ignored });
const B = (sha: string | undefined, size = 3): BoardEntry => ({ isDir: false, size, sha });

test("state of a file on each side", () => {
  assert.equal(stateOf(L("a"), B("a"), true), "synced");
  assert.equal(stateOf(L("a"), B("b"), true), "differs");
  // The board still has what we uploaded: the change is on this computer
  assert.equal(stateOf(L("a"), B("b"), true, "b"), "modified");
  assert.equal(stateOf(L("a", 3), B("b", 9), true, "b"), "modified");
  assert.equal(stateOf(L("a"), undefined, true), "localOnly");
  assert.equal(stateOf(undefined, B("a"), true), "boardOnly");
  assert.equal(stateOf(L("a", 3, true), B("b"), true), "ignored");
  assert.equal(stateOf(L("a"), undefined, false), "unknown");
  // Same size and no board hash (firmware without hashlib): can't tell
  assert.equal(stateOf(L("a"), B(undefined), true), "unknown");
  assert.equal(stateOf(L("a", 3), B(undefined, 4), true), "differs");
});

test("which side changed since the last sync", () => {
  const last: [string, number] = ["s", 3];
  assert.equal(stateOf(L("a", 5), B("s", 3), true, last), "modified");
  assert.equal(stateOf(L("s", 3), B("b", 5), true, last), "boardChanged");
  assert.equal(stateOf(L("a", 5), B("b", 7), true, last), "bothChanged");
  // Board not hashed: its size tells whether it moved since the last sync
  assert.equal(stateOf(L("a", 5), B(undefined, 3), true, last), "modified");
  assert.equal(stateOf(L("s", 3), B(undefined, 9), true, last), "boardChanged");
  assert.equal(stateOf(L("a", 5), B(undefined, 9), true, last), "bothChanged");
  // Same size as the last sync and not hashed: taken as unchanged
  assert.equal(stateOf(L("s", 3), B(undefined, 3), true, last), "synced");
  assert.equal(stateOf(L("a", 3), B(undefined, 3), true, last), "modified");
  // Deleted on one side since the last sync
  assert.equal(stateOf(L("s"), undefined, true, last), "deletedOnBoard");
  assert.equal(stateOf(undefined, B("s"), true, last), "deletedHere");
  // No size in the record (older entries): only a hash can tell
  assert.equal(stateOf(L("a", 3), B(undefined, 3), true, ["s", -1]), "unknown");
  assert.equal(stateOf(L("a", 5), B("s", 3), true, ["s", -1]), "modified");
});

test("the board is only read when the size cannot tell", () => {
  const last: [string, number] = ["s", 3];
  assert.equal(needsBoardHash(L("a", 5), B(undefined, 3), last), false, "different sizes differ");
  assert.equal(needsBoardHash(L("a", 3), B(undefined, 3), last), false, "still the last synced size");
  assert.equal(needsBoardHash(L("a", 4), B(undefined, 4), last), true);
  assert.equal(needsBoardHash(L("a", 3), B(undefined, 3)), true, "no record");
  assert.equal(needsBoardHash(L("a", 3), B(undefined, 3), ["s", -1]), true);
  assert.equal(needsBoardHash(undefined, B(undefined, 3), last), false);
});

test("summary: board changes are only reported, deletions on the board are offered", () => {
  const local = new Map<string, LocalEntry>([["a.py", L("a", 5)], ["b.py", L("s", 3)], ["c.py", L("s", 3)]]);
  const board = new Map<string, BoardEntry>([["a.py", B("s", 3)], ["b.py", B("x", 9)]]);
  const s = summarize(local, board, () => ["s", 3]);
  assert.deepEqual(s, { modified: ["a.py"], localOnly: ["c.py"], differs: ["b.py"], boardOnly: [] });
});

test("folders show the most urgent state below them", () => {
  assert.equal(folderState(["synced", "synced"], "synced"), "synced");
  assert.equal(folderState(["synced", "modified", "boardOnly"], "synced"), "modified");
  assert.equal(folderState(["synced", "differs", "modified"], "synced"), "differs");
  assert.equal(folderState(["synced"], "localOnly"), "localOnly");
});

test("children merge both sides, folders first, and skip ignored board-only files", () => {
  const local = new Map<string, LocalEntry>([
    ["main.py", L("m")],
    ["lib", { isDir: true, size: 0, ignored: false }],
    ["lib/util.py", L("u")],
    ["notes.md", L("n", 3, true)],
    ["new.py", L("x")],
  ]);
  const board = new Map<string, BoardEntry>([
    ["main.py", B("m")],
    ["lib", { isDir: true, size: 0 }],
    ["lib/util.py", B("old")],
    ["log.txt", B("l")],
    ["cache.tmp", B("c")],
  ]);
  const ignored = (rel: string) => rel === "notes.md" || rel.endsWith(".tmp");
  const root = childrenOf("", local, board, ignored, rel => rel === "lib/util.py" ? "old" : undefined);
  assert.deepEqual(root.map(e => [e.name, e.state]), [
    ["lib", "modified"],
    ["cache.tmp", "ignored"], // ignored but only on the board: shown greyed, so it can still be downloaded
    ["log.txt", "boardOnly"],
    ["main.py", "synced"],
    ["new.py", "localOnly"],
    ["notes.md", "ignored"],
  ]);
  assert.deepEqual(childrenOf("lib", local, board, ignored).map(e => [e.rel, e.state]), [["lib/util.py", "differs"]]);
});

test("folders that exist only through their files still show up", () => {
  const local = new Map<string, LocalEntry>([["a/b/c.py", L("c")]]);
  const root = childrenOf("", local, new Map(), () => false);
  assert.deepEqual(root.map(e => [e.rel, e.isDir, e.state]), [["a", true, "localOnly"]]);
  assert.deepEqual(childrenOf("a", local, new Map(), () => false).map(e => [e.rel, e.isDir]), [["a/b", true]]);
});

test("board not read: local files are unknown, nothing is board-only", () => {
  const local = new Map<string, LocalEntry>([["main.py", L("m")]]);
  assert.deepEqual(childrenOf("", local, undefined, () => false).map(e => e.state), ["unknown"]);
});

test("parses the board walk", () => {
  const out = "MPYWB_WALK D /lib\r\nMPYWB_WALK F 12 /lib/util.py\r\nMPYWB_WALK F 0 /my file.py\r\nnoise\n";
  assert.deepEqual([...parseBoardWalk(out)], [
    ["/lib", { isDir: true, size: 0 }],
    ["/lib/util.py", { isDir: false, size: 12 }],
    ["/my file.py", { isDir: false, size: 0 }],
  ]);
});

test("the board walk code lists a real folder tree (run in CPython)", (t) => {
  const py = ["python3", "python"].find(c => spawnSync(c, ["--version"]).status === 0);
  if (!py) { t.skip("no Python"); return; }
  const dir = mkdtempSync(path.join(tmpdir(), "mpywb-walk-"));
  try {
    mkdirSync(path.join(dir, "lib", "sub"), { recursive: true });
    writeFileSync(path.join(dir, "main.py"), "abc");
    writeFileSync(path.join(dir, "lib", "sub", "x.py"), "12345");
    // os.ilistdir is MicroPython's: give CPython an equivalent, and walk from `dir`
    const shim = "import os\nos.ilistdir = lambda p: [(e.name, 0x4000 if e.is_dir() else 0x8000, 0, e.stat().st_size) for e in os.scandir(p)]\n";
    const code = shim + buildBoardWalkCode(dir.split(path.sep).join("/"));
    const r = spawnSync(py, ["-c", code], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const base = dir.split(path.sep).join("/");
    const got = [...parseBoardWalk(r.stdout)].map(([p, e]) => [p.slice(base.length), e.isDir, e.size]).sort();
    assert.deepEqual(got, [["/lib", true, 0], ["/lib/sub", true, 0], ["/lib/sub/x.py", false, 5], ["/main.py", false, 3]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("summary of what needs syncing: changed here, only here, different", () => {
  const local = new Map<string, LocalEntry>([
    ["a.py", L("a2")], ["b.py", L("b")], ["c.py", L("c1")], ["d.py", L("d")], ["n.md", L("n", 3, true)],
    ["lib", { isDir: true, size: 0, ignored: false }],
  ]);
  const board = new Map<string, BoardEntry>([["a.py", B("a1")], ["b.py", B("b")], ["c.py", B("c0")], ["x.py", B("x")]]);
  assert.deepEqual(summarize(local, board, (rel: string) => rel === "a.py" ? "a1" : undefined),
    { modified: ["a.py"], localOnly: ["d.py"], differs: ["c.py"], boardOnly: ["x.py"] });
});

test("on connect: auto-sync uploads what was saved here, and only offers the rest", () => {
  const s = { modified: ["a.py"], localOnly: ["new.py", "draft.py"], differs: ["c.py"], boardOnly: [] };
  const pending = (rel: string) => rel === "new.py";
  assert.deepEqual(planOnConnect(s, true, pending), { auto: ["a.py", "new.py"], offer: { changedHere: [], onlyHere: ["draft.py"] }, differs: ["c.py"] });
  assert.deepEqual(planOnConnect(s, false, pending), { auto: [], offer: { changedHere: ["a.py"], onlyHere: ["new.py", "draft.py"] }, differs: ["c.py"] });
});

test("files written on the board: reported unless ignored, and an ignored one is still shown", () => {
  const local = new Map<string, LocalEntry>([["main.py", L("m")]]);
  const board = new Map<string, BoardEntry>([["main.py", B("m")], ["log.csv", B("l")], ["data", { isDir: true, size: 0 }],
    ["data/t.csv", B("t")], ["gone.py", B("g")]]);
  const ignored = (rel: string) => rel === "data" || rel.startsWith("data/");
  const last = (rel: string) => rel === "gone.py" ? "g" : undefined;
  assert.deepEqual(summarize(local, board, last, ignored).boardOnly, ["log.csv"], "gone.py was deleted here, data/ is ignored");
  const kids = childrenOf("", local, board, ignored, last);
  assert.equal(kids.find(k => k.name === "data")?.state, "ignored");
  assert.equal(kids.find(k => k.name === "log.csv")?.state, "boardOnly");
  assert.equal(childrenOf("data", local, board, ignored, last)[0].state, "ignored");
});

test("the walk code ends with the board id, read the same way as the plugin", () => {
  assert.match(buildBoardWalkCode("/"), /machine\.unique_id\(\)/);
  assert.equal(parseBoardId("MPYWB_WALK F 3 /a.py\nMPYWB_UID:A1B2C3\n"), "a1b2c3");
  assert.equal(parseBoardId("MPYWB_UID:unknown"), "unknown");
  assert.equal(parseBoardId("nothing"), undefined);
});
