import { test } from "node:test";
import * as assert from "node:assert/strict";
import { planInput } from "../terminalInput";

test("keys go to a running program or the open REPL as they are", () => {
  assert.deepEqual(planInput("a", "run"), { openRepl: false, send: "a" });
  assert.deepEqual(planInput("\x03", "run"), { openRepl: false, send: "\x03" });
  assert.deepEqual(planInput("x = 1\r", "repl"), { openRepl: false, send: "x = 1\r" });
  // A program reading several lines with input() gets them unchanged
  assert.deepEqual(planInput("a\rb\r", "run"), { openRepl: false, send: "a\rb\r" });
});

test("pasting several lines into the REPL uses paste mode", () => {
  assert.deepEqual(planInput("def f():\n    return 1\nprint(f())\n", "repl"),
    { openRepl: false, send: "\x05def f():\r    return 1\rprint(f())\r\x04" });
  assert.deepEqual(planInput("a = 1\r\nb = 2", "repl"), { openRepl: false, send: "\x05a = 1\rb = 2\r\x04" });
});

test("typing while idle opens the REPL first", () => {
  assert.deepEqual(planInput("h", "idle"), { openRepl: true, send: "h" });
  assert.deepEqual(planInput("\r", "idle"), { openRepl: true, send: "" });
  assert.deepEqual(planInput("\r", "closed"), { openRepl: true, send: "" });
});
