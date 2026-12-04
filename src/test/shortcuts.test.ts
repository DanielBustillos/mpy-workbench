import { test } from "node:test";
import * as assert from "node:assert/strict";
import { actionTooltip } from "../shortcuts";

test("tooltips show the shortcut for the platform", () => {
  assert.equal(actionTooltip("runActive", "linux", true), "Run the active file on the board — F5");
  assert.equal(actionTooltip("stop", "darwin", true), "Stop the running program — ⌘F2");
  assert.match(actionTooltip("stop", "win32", true)!, /Ctrl\+F2$/);
});

test("no shortcut when they are disabled or the action has none", () => {
  assert.equal(actionTooltip("stop", "darwin", false), "Stop the running program");
  assert.equal(actionTooltip("openRepl", "linux", true), "Open the board's REPL in a terminal");
  assert.equal(actionTooltip("unknown", "linux", true), undefined);
});
