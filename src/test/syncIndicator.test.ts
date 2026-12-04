import { test } from "node:test";
import * as assert from "node:assert/strict";
import { SyncIndicator, shortError, uploadFailureKind, uploadFailureMessage } from "../syncIndicator";

const F = "$(circle-filled)";
const H = "$(circle-outline)";
const clock = () => new Date(2026, 11, 4, 9, 5, 7);

test("starts idle with both dots hollow", () => {
  const s = new SyncIndicator(clock);
  assert.equal(s.view().state, "idle");
  assert.equal(s.view().dots, H + H);
});

test("the filled dot alternates on every successful sync", () => {
  const s = new SyncIndicator(clock);
  s.begin();
  assert.equal(s.view().state, "syncing");
  assert.equal(s.view().dots, F + F);
  s.end("main.py");
  const first = s.view();
  assert.equal(first.state, "ok");
  assert.match(first.detail, /09:05:07: main\.py/);
  s.begin(); s.end("main.py");
  const second = s.view();
  assert.equal(second.state, "ok");
  assert.notEqual(first.dots, second.dots);
  assert.deepEqual([first.dots, second.dots].sort(), [F + H, H + F].sort());
});

test("concurrent uploads stay syncing until all finish; any failure is an error", () => {
  const s = new SyncIndicator(clock);
  let changes = 0;
  s.onDidChange(() => changes++);
  s.begin(); s.begin(); s.begin();
  s.end("a.py");
  s.end("b.py", "port in use");
  assert.equal(s.view().state, "syncing");
  s.end("c.py");
  const v = s.view();
  assert.equal(v.state, "error");
  assert.match(v.detail, /b\.py \(port in use\)/);
  assert.equal(changes, 2); // syncing, then error
});

test("a success after an error goes back to ok", () => {
  const s = new SyncIndicator(clock);
  s.begin(); s.end("a.py", "boom");
  s.begin(); s.end("a.py");
  assert.equal(s.view().state, "ok");
  assert.match(s.view().detail, /a\.py ✓/);
});

test("reset goes back to idle, but not while uploading; extra end() is ignored", () => {
  const s = new SyncIndicator(clock);
  s.end("stray.py");
  assert.equal(s.view().state, "idle");
  s.begin();
  s.reset();
  assert.equal(s.view().state, "syncing");
  s.end("a.py");
  s.reset();
  assert.equal(s.view().state, "idle");
});

test("shortError keeps the first non-empty line, trimmed to 120 chars", () => {
  assert.equal(shortError(new Error("\nmpremote: failed to access COM8\nmore")), "mpremote: failed to access COM8");
  assert.equal(shortError("x".repeat(200)).length, 118);
});

test("abort with nothing uploaded restores the previous state", () => {
  const s = new SyncIndicator(clock);
  s.begin(); s.end("a.py", "boom");
  s.begin();
  s.abort();
  assert.equal(s.view().state, "error");
  s.begin(); s.begin();
  s.end("a.py");
  s.abort();
  assert.equal(s.view().state, "ok");
});

test("upload failure: busy port, unplugged board, other errors", () => {
  const access = new Error("mpremote: failed to access /dev/cu.usbmodem101 (it may be in use by another program)");
  // mpremote says the same for both: the port file tells them apart
  assert.equal(uploadFailureKind(access, true), "busy");
  assert.equal(uploadFailureKind(access), "busy");
  assert.equal(uploadFailureKind(access, false), "disconnected");
  assert.equal(uploadFailureKind(new Error("Select a specific serial port first")), "disconnected");
  assert.equal(uploadFailureKind(new Error("could not enter raw repl")), "busy");
  assert.equal(uploadFailureKind(new Error("OSError: [Errno 28] ENOSPC")), "other");
});

test("upload failure messages name the file and what happens next", () => {
  const access = new Error("mpremote: failed to access /dev/cu.usbmodem101 (it may be in use by another program)");
  assert.equal(
    uploadFailureMessage("lib/a.py", access, { portExists: true }),
    "Board busy: lib/a.py was saved locally and will be uploaded before the next Run file or after Stop."
  );
  assert.match(uploadFailureMessage("3 files", access, { plural: true, portExists: false }), /^Board not connected: 3 files were saved locally/);
  assert.match(uploadFailureMessage("a.py", new Error("OSError: [Errno 28] ENOSPC")), /^Upload failed \(OSError: \[Errno 28\] ENOSPC\): a\.py was saved/);
});
