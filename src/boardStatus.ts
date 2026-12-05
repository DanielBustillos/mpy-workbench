/**
 * The board item in the status bar and the menu it opens.
 *
 * One item says which port is in use, what the board is doing (idle, running a
 * program, REPL) and how auto-sync went (the two dots of syncIndicator.ts). It
 * replaces the separate "MPY: AutoSync ON/OFF" and "MPY: Cancel" items. Clicking it
 * opens a menu with what is usually needed next.
 *
 * No dependency on `vscode`, so it can be unit-tested with Node.
 */
import type { SyncIndicatorView } from "./syncIndicator";

/** What the board link is doing; undefined when there is no link (or it is off). */
export type BoardMode = "starting" | "idle" | "run" | "repl" | "closed" | undefined;

export interface BoardState {
  /** Selected serial port, or undefined when none (setting is "auto"). */
  port: string | undefined;
  mode: BoardMode;
  /** True when the persistent board link is used (mpyWorkbench.boardLink). */
  linkEnabled: boolean;
  /** A folder is open (auto-sync can be used). */
  hasFolder: boolean;
  autoSync: boolean;
  sync: SyncIndicatorView;
  /** Operations with the board waiting or in progress. */
  busy: number;
  pending: number;
}

export type Tone = "normal" | "warning" | "error" | "syncing";

export interface BoardStatusView {
  text: string;
  tooltip: string;
  tone: Tone;
}

/** "/dev/cu.usbmodem101" → "usbmodem101", "COM3" stays "COM3". */
export function shortPortName(port: string): string {
  const base = port.split(/[\\/]/).pop() || port;
  return base.replace(/^(cu|tty)\./, "");
}

export function boardStatusView(s: BoardState): BoardStatusView {
  if (!s.port) {
    return {
      text: "$(plug) MPY: Select board",
      tooltip: "No serial port selected. Click to choose the board.",
      tone: "warning",
    };
  }
  const parts = [s.busy > 0 ? "$(sync~spin)" : "$(circuit-board)", shortPortName(s.port)];
  const lines = [`MPY Workbench — board on ${s.port}`];
  if (s.mode === "run") { parts.push("$(play) running"); lines.push("A program is running. Saving restarts it with the new code."); }
  else if (s.mode === "repl") { parts.push("REPL"); lines.push("The REPL is open in the MPY Board terminal."); }
  else if (s.linkEnabled && (s.mode === undefined || s.mode === "closed")) lines.push("Port not open yet (it opens on the next action).");
  if (s.busy > 0) lines.push(s.busy === 1 ? "1 operation in progress." : `${s.busy} operations in progress.`);

  let tone: Tone = "normal";
  if (s.hasFolder) {
    if (s.autoSync) {
      parts.push(s.sync.dots);
      lines.push(`Auto-sync on save: on. ${s.sync.detail}`);
      if (s.sync.state === "syncing") tone = "syncing";
      else if (s.sync.state === "error") tone = "error";
    } else {
      parts.push("$(sync-ignored)");
      lines.push("Auto-sync on save: off.");
    }
  }
  lines.push("", "Click for board actions.");
  return { text: parts.join(" "), tooltip: lines.join("\n"), tone };
}

export interface MenuEntry {
  /** Codicon plus text, e.g. "$(play) Run file". */
  label: string;
  description?: string;
  command: string;
}

export type MenuItem = MenuEntry | { separator: string };

/** Entries of the menu opened from the board item, in order. */
export function boardMenuItems(s: BoardState): MenuItem[] {
  if (!s.port) {
    return [
      { label: "$(plug) Select Serial Port", command: "mpyWorkbench.pickPort" },
      { label: "$(rocket) Get Started", command: "mpyWorkbench.showWelcome" },
      { label: "$(output) Show Log", command: "mpyWorkbench.showLog" },
    ];
  }
  const items: MenuItem[] = [{ separator: "Program" }];
  if (s.mode === "run") items.push({ label: "$(debug-stop) Stop", description: "the running program", command: "mpyWorkbench.stop" });
  items.push({ label: "$(play) Run file", description: "the file open in the editor", command: "mpyWorkbench.runActiveFile" });
  items.push({ label: "$(terminal) Open REPL", command: "mpyWorkbench.openRepl" });
  items.push({ label: "$(debug-restart) Soft Reset", command: "mpyWorkbench.softReset" });

  items.push({ separator: "Sync" });
  if (s.hasFolder) {
    items.push(s.autoSync
      ? { label: "$(sync-ignored) Turn auto-sync off", description: "saving won't upload", command: "mpyWorkbench.toggleWorkspaceAutoSync" }
      : { label: "$(sync) Turn auto-sync on", description: "upload on save", command: "mpyWorkbench.toggleWorkspaceAutoSync" });
  } else {
    items.push({ label: "$(folder-opened) Open Folder", description: "to sync a project with the board", command: "workbench.action.files.openFolder" });
  }
  if (s.pending > 0) items.push({ label: "$(cloud-upload) Upload pending files", description: `${s.pending}`, command: "mpyWorkbench.uploadPending" });
  if (s.busy > 0) items.push({ label: "$(stop-circle) Cancel all tasks", description: `${s.busy} in progress`, command: "mpyWorkbench.cancelAllTasks" });

  items.push({ separator: "Connection" });
  items.push({ label: "$(plug) Select Serial Port", description: s.port, command: "mpyWorkbench.pickPort" });
  if (s.linkEnabled && s.mode !== undefined && s.mode !== "closed") {
    items.push({ label: "$(debug-disconnect) Release Serial Port", description: "for Thonny or another monitor", command: "mpyWorkbench.releasePort" });
  }
  items.push({ label: "$(chip) Install MicroPython…", description: "ESP32: erase the board and write MicroPython", command: "mpyWorkbench.installMicroPython" });
  items.push({ label: "$(symbol-namespace) Select Python Interpreter", command: "mpyWorkbench.selectPython" });
  items.push({ label: "$(output) Show Log", command: "mpyWorkbench.showLog" });
  return items;
}

/**
 * Whether saving uploads in a folder. The folder's own choice (kept by VS Code) wins,
 * then the .mpy-workbench/config.json of older versions. The global setting only
 * applies to folders that already use MPY Workbench (they have .mpy-workbench/), so
 * opening any other project never uploads anything by itself.
 */
export function resolveAutoSync(o: { stored?: boolean; legacy?: boolean; global: boolean; hasWorkbenchDir: boolean }): boolean {
  if (typeof o.stored === "boolean") return o.stored;
  if (typeof o.legacy === "boolean") return o.legacy;
  return o.hasWorkbenchDir && o.global;
}
