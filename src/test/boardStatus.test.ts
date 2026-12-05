import { test } from "node:test";
import * as assert from "node:assert/strict";
import { BoardState, boardMenuItems, boardStatusView, shortPortName, MenuEntry } from "../boardStatus";

const base: BoardState = {
  port: "/dev/cu.usbmodem101",
  mode: "idle",
  linkEnabled: true,
  hasFolder: true,
  autoSync: true,
  sync: { state: "ok", dots: "●○", detail: "Last upload: main.py ✓" },
  busy: 0,
  pending: 0,
};
const commands = (s: BoardState) => boardMenuItems(s).filter((i): i is MenuEntry => "command" in i).map(i => i.command);

test("short port names", () => {
  assert.equal(shortPortName("/dev/cu.usbmodem101"), "usbmodem101");
  assert.equal(shortPortName("/dev/ttyUSB0"), "ttyUSB0");
  assert.equal(shortPortName("COM3"), "COM3");
});

test("no port: asks to select the board, as a warning", () => {
  const v = boardStatusView({ ...base, port: undefined });
  assert.equal(v.tone, "warning");
  assert.match(v.text, /Select board/);
  assert.deepEqual(commands({ ...base, port: undefined })[0], "mpyWorkbench.pickPort");
});

test("idle with auto-sync: port and the two dots", () => {
  const v = boardStatusView(base);
  assert.equal(v.text, "$(circuit-board) usbmodem101 ●○");
  assert.equal(v.tone, "normal");
  assert.match(v.tooltip, /Auto-sync on save: on/);
});

test("running, REPL, busy and auto-sync off", () => {
  assert.match(boardStatusView({ ...base, mode: "run" }).text, /\$\(play\) running/);
  assert.match(boardStatusView({ ...base, mode: "repl" }).text, /REPL/);
  assert.match(boardStatusView({ ...base, busy: 2 }).text, /^\$\(sync~spin\)/);
  assert.match(boardStatusView({ ...base, autoSync: false }).text, /\$\(sync-ignored\)$/);
  assert.doesNotMatch(boardStatusView({ ...base, hasFolder: false }).text, /sync/);
});

test("sync tones follow the indicator", () => {
  assert.equal(boardStatusView({ ...base, sync: { ...base.sync, state: "error" } }).tone, "error");
  assert.equal(boardStatusView({ ...base, sync: { ...base.sync, state: "syncing" } }).tone, "syncing");
  // Off: the last upload result is not shown
  assert.equal(boardStatusView({ ...base, autoSync: false, sync: { ...base.sync, state: "error" } }).tone, "normal");
});

test("menu: Stop only while running, Cancel only while busy, Release only with an open link", () => {
  assert.ok(!commands(base).includes("mpyWorkbench.stop"));
  assert.equal(commands({ ...base, mode: "run" })[0], "mpyWorkbench.stop");
  assert.ok(!commands(base).includes("mpyWorkbench.cancelAllTasks"));
  assert.ok(commands({ ...base, busy: 1 }).includes("mpyWorkbench.cancelAllTasks"));
  assert.ok(commands(base).includes("mpyWorkbench.releasePort"));
  assert.ok(!commands({ ...base, mode: undefined }).includes("mpyWorkbench.releasePort"));
  assert.ok(!commands({ ...base, linkEnabled: false }).includes("mpyWorkbench.releasePort"));
});

test("menu: Open Folder instead of auto-sync without a folder; pending files", () => {
  assert.ok(commands({ ...base, hasFolder: false }).includes("workbench.action.files.openFolder"));
  assert.ok(!commands({ ...base, hasFolder: false }).includes("mpyWorkbench.toggleWorkspaceAutoSync"));
  assert.ok(commands({ ...base, pending: 3 }).includes("mpyWorkbench.uploadPending"));
  const toggle = boardMenuItems({ ...base, autoSync: false }).find(i => "command" in i && i.command === "mpyWorkbench.toggleWorkspaceAutoSync") as MenuEntry;
  assert.match(toggle.label, /on$/);
});

test("auto-sync: the folder's choice, then old config.json, then the global setting only with .mpy-workbench", async () => {
  const { resolveAutoSync } = await import("../boardStatus");
  // Another project: the global setting does not upload anything
  assert.equal(resolveAutoSync({ global: true, hasWorkbenchDir: false }), false);
  assert.equal(resolveAutoSync({ global: true, hasWorkbenchDir: true }), true);
  assert.equal(resolveAutoSync({ global: false, hasWorkbenchDir: true }), false);
  assert.equal(resolveAutoSync({ legacy: true, global: false, hasWorkbenchDir: true }), true);
  assert.equal(resolveAutoSync({ legacy: false, global: true, hasWorkbenchDir: true }), false);
  assert.equal(resolveAutoSync({ stored: false, legacy: true, global: true, hasWorkbenchDir: true }), false);
  assert.equal(resolveAutoSync({ stored: true, global: false, hasWorkbenchDir: false }), true);
});

test("the menu offers Install MicroPython", () => {
  assert.ok(commands(base).includes("mpyWorkbench.installMicroPython"));
});
