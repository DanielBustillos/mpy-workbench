import * as vscode from "vscode";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import * as fsSync from "node:fs";
import { constants as fsConstants } from "node:fs";
import * as mp from "./mpremote";
import { getPythonPath } from "./pythonInterpreter";
import { buildCommandLine, detectShellKind } from "./shellQuote";
import { log } from "./logger";
import { resolveSyncRoot, syncRelative } from "./syncRoot";
import { BoardFileInfo, buildBoardRunCode, decideRun } from "./boardRun";
import { createHash } from "node:crypto";
import { boardTerminalNote, getBoardTerminal, openBoardRepl } from "./boardTerminal";

/** True when board operations go through the board link (one process holding the port). */
function useLink(): boolean {
  return mp.boardLinkEnabled();
}

/** Stops a program started over the link (Ctrl-C) and waits until the board is free. */
async function interruptLinkProgram(): Promise<void> {
  const link = mp.currentBoardLink();
  if (!link || link.mode !== "run") return;
  for (let i = 0; i < 3 && link.mode === "run"; i++) {
    link.interrupt();
    const until = Date.now() + 700;
    while (link.mode === "run" && Date.now() < until) await new Promise(r => setTimeout(r, 20));
  }
}

/** Configured serial port without the optional `serial://` prefix, or undefined for "auto". */
export function getConfiguredDevice(): string | undefined {
  const connect = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.connect", "auto");
  if (!connect || connect === "auto") return undefined;
  return connect.replace(/^serial:\/\//, "").replace(/^serial:\//, "");
}

/** Command line that opens the mpremote REPL on the configured port. */
async function buildReplCommand(device = getConfiguredDevice()): Promise<string> {
  if (!device) throw new Error("Select a specific serial port first (not 'auto')");
  return buildMpremoteTerminalCommand(["connect", device]);
}

/** Command line for `python -m mpremote <args>`, quoted for the shell used by new terminals. */
async function buildMpremoteTerminalCommand(args: string[]): Promise<string> {
  const ws = vscode.workspace.workspaceFolders?.[0];
  const pythonPath = await getPythonPath(ws);
  const kind = detectShellKind(vscode.env.shell);
  return buildCommandLine(pythonPath, ["-m", "mpremote", ...args], kind);
}

/**
 * Write raw bytes (e.g. Ctrl-C / Ctrl-D) straight to a serial device.
 * Replaces the old `echo -e ... > port` shell command, which allowed command
 * injection through the port name and did not work on Windows or with dash.
 * Only character devices are accepted, so a bad setting cannot overwrite a file.
 */
async function writeRawToSerialPort(port: string, data: Buffer): Promise<void> {
  mp.refuseIfReserved(port);
  if (process.platform === "win32") {
    throw new Error("Direct serial write is not supported on Windows");
  }
  const st = await fs.stat(port);
  if (!st.isCharacterDevice()) {
    throw new Error(`${port} is not a serial device`);
  }
  // O_NONBLOCK: do not hang waiting for carrier detect on macOS /dev/tty.* devices.
  const fh = await fs.open(port, fsConstants.O_WRONLY | fsConstants.O_NOCTTY | fsConstants.O_NONBLOCK);
  try {
    await fh.write(data);
  } finally {
    await fh.close();
  }
}

// Disconnect the ESP32 REPL terminal but leave it open
export async function disconnectReplTerminal() {
  if (useLink()) return; // the link keeps the REPL and the operations on one port
  if (replTerminal) {
    try {
      // For mpremote, send Ctrl-X to exit cleanly
      log.info("Disconnecting the REPL (Ctrl-X) to free the serial port");
      replTerminal.sendText("\x18", false); // Ctrl-X
      await new Promise(r => setTimeout(r, 200));
    } catch {}
  }
}

export async function restartReplInExistingTerminal() {
  if (useLink() || !replTerminal) return;
  try {
    // After Ctrl-X mpremote exits but the terminal's shell stays, so the same
    // terminal is reused; a closed terminal is replaced by a new one.
    if (vscode.window.terminals.some(t => t === replTerminal)) {
      log.info("Reconnecting the REPL in its terminal");
      replTerminal.sendText(await buildReplCommand(), true);
      replTerminal.show(true);
    } else {
      replTerminal = undefined;
      (await getReplTerminal()).show(true);
    }
  } catch (err) {
    log.warn("restartReplInExistingTerminal failed:", err);
  }
}

export async function serialSendCtrlC(): Promise<void> {
  if (useLink()) {
    mp.currentBoardLink()?.interrupt();
    boardNotice("Board: interrupt sent");
    return;
  }
  await autoStopIfEnabled();
  // Use robust interrupt method
  try {
    await robustInterrupt();
  } catch (error: any) {
    // The robust function already handles errors and shows messages
    log.error(`serialSendCtrlC: robustInterrupt failed: ${error}`);
  }
}

export async function stop(): Promise<void> {
  if (useLink()) {
    // A running program: Ctrl-C, and the REPL keeps its variables. Nothing running:
    // soft reset (a clean board, like Thonny's Stop/Restart).
    const link = mp.currentBoardLink();
    try {
      if (link?.mode === "run") {
        await interruptLinkProgram();
        boardNotice("Board: program stopped");
      } else {
        const p = getConfiguredDevice();
        if (!p) { vscode.window.showErrorMessage("Stop: select a specific serial port first (not 'auto')."); return; }
        await mp.runMpremote(["connect", p, "soft-reset"]);
        if (mp.currentBoardLink()?.mode === "repl") boardTerminalNote("[soft reset]");
        boardNotice("Board: stopped (soft reset)");
      }
    } catch (e: any) {
      vscode.window.showErrorMessage(`Stop failed: ${e?.message ?? e}`);
    }
    return;
  }
  // Always free the port held by "Run file" first: on Windows the port is exclusive
  // and there is no direct serial write, so the interrupt below needs it.
  await abortRunFileTerminal();
  // Use the robust interrupt and reset function
  try {
    await robustInterruptAndReset();
  } catch (error: any) {
    // The robust function already handles errors and shows messages
    log.error(`stop: robustInterruptAndReset failed: ${error}`);
  }
}

/**
 * Soft reset (Ctrl-C, Ctrl-D). A reset replaces whatever is running, so the program
 * started by "Run file" is stopped first instead of failing on a busy port.
 */
export async function softReset(): Promise<void> {
  if (useLink()) {
    const p = getConfiguredDevice();
    if (!p) { vscode.window.showErrorMessage("Soft reset: select a specific serial port first (not 'auto')."); return; }
    try {
      await interruptLinkProgram();
      await mp.runMpremote(["connect", p, "soft-reset"]);
      if (mp.currentBoardLink()?.mode === "repl") boardTerminalNote("[soft reset]");
      boardNotice(`Board: soft reset (${p})`);
    } catch (e: any) {
      vscode.window.showErrorMessage(`Soft reset failed: ${e?.message ?? e}`);
    }
    return;
  }
  await abortRunFileTerminal();
  // If REPL terminal is open, prefer sending through it to avoid port conflicts
  if (isReplOpen()) {
    try {
      const term = await getReplTerminal();
      term.sendText("\x03", false); // Ctrl-C
      await new Promise(r => setTimeout(r, 60));
      term.sendText("\x02", false); // Ctrl-B (friendly REPL)
      await new Promise(r => setTimeout(r, 80));
      term.sendText("\x04", false); // Ctrl-D (soft reset)
      boardNotice("Board: soft reset (via REPL)");
      return;
    } catch {
      // fall back to the serial port below
    }
  }
  const devicePort = getConfiguredDevice();
  if (!devicePort) {
    vscode.window.showErrorMessage("Soft reset: select a specific serial port first (not 'auto').");
    return;
  }
  try {
    await sendInterrupt(devicePort, false);
    await sendSoftReset(devicePort);
    boardNotice(`Board: soft reset (${devicePort})`);
  } catch (error: any) {
    // sendSoftReset already showed the error
    log.error(`softReset failed: ${error?.message ?? error}`);
  }
}

/** Short confirmation in the status bar (and the log) instead of a pop-up per step. */
function boardNotice(message: string): void {
  log.info(message);
  vscode.window.setStatusBarMessage(message, 4000);
}

/**
 * onUploaded: called after "Run file" uploaded the file, so the views can catch up.
 * uploadFirst: upload the active file in the same mpremote call that runs it
 * (`fs cp -f … + exec …`), used by F5 on an unsaved file with auto-sync on.
 * onSentWithRun: called when that combined command was sent to the terminal. The
 * extension cannot see whether the copy worked (the terminal runs it), so the file
 * is not marked as confirmed on the board: the run code checks its hash, and the
 * next Run file checks the board again.
 */
export type RunFileHooks = {
  onUploaded?: (devicePath: string) => void;
  uploadFirst?: boolean;
  onSentWithRun?: (devicePath: string) => void;
};

/**
 * SHA-256 of files this session put on the board (board path → hash). When the
 * saved file matches, F5 skips the separate board check (one mpremote process);
 * the run code still checks the hash on the board before running.
 */
const boardSha = new Map<string, string>();
/** Size of those files, when known (the shared record keeps it for a quick check). */
const boardSize = new Map<string, number>();
/** Changes not saved yet: board path → [sha, size], and removed paths. */
let unsavedSha: Record<string, [string, number]> = {};
let unsavedRemoved: string[] = [];
/** Board paths this session uploaded or checked, so their folder exists on the board. */
const boardPaths = new Set<string>();
/** True when this session uploaded (or checked) `devicePath`, so its folder exists on the board. */
export function knowsBoardFile(devicePath: string): boolean { return boardPaths.has(devicePath); }
/** The board copy of `devicePath` is known to have this hash (it was uploaded or checked). */
export function rememberBoardSha(devicePath: string, sha256: string, size?: number): void {
  boardSha.set(devicePath, sha256.toLowerCase());
  if (size !== undefined && size >= 0) boardSize.set(devicePath, size);
  else boardSize.delete(devicePath);
  boardPaths.add(devicePath);
  unsavedSha[devicePath] = [sha256.toLowerCase(), boardSize.get(devicePath) ?? -1];
  saveBoardSha();
  for (const l of boardShaListeners) { try { l(devicePath, sha256.toLowerCase()); } catch { /* ignore */ } }
}
const boardShaListeners: Array<(devicePath: string, sha256: string) => void> = [];
/** Called each time a board file is known to have a hash (after an upload or a check). */
export function onBoardShaRemembered(l: (devicePath: string, sha256: string) => void): { dispose(): void } {
  boardShaListeners.push(l);
  return { dispose: () => { const i = boardShaListeners.indexOf(l); if (i >= 0) boardShaListeners.splice(i, 1); } };
}
/** Hash of what this session last put on the board at `devicePath`, if known. */
export function rememberedBoardSha(devicePath: string): string | undefined { return boardSha.get(devicePath); }
/** Size of that file when it was remembered, if known. */
export function rememberedBoardSize(devicePath: string): number | undefined { return boardSize.get(devicePath); }
/** Forget one board path (and anything under it), or everything when called without a path. */
export function forgetBoardSha(devicePath?: string): void {
  if (devicePath === undefined) {
    unsavedRemoved.push(...boardSha.keys());
    boardSha.clear(); boardSize.clear(); boardPaths.clear();
    saveBoardSha();
    return;
  }
  const under = (k: string) => k === devicePath || k.startsWith(devicePath.replace(/\/$/, "") + "/");
  for (const k of [...boardSha.keys()]) if (under(k)) { boardSha.delete(k); boardSize.delete(k); delete unsavedSha[k]; }
  for (const k of [...boardPaths]) if (under(k)) boardPaths.delete(k);
  unsavedRemoved.push(devicePath);
  saveBoardSha();
}

/**
 * Where the record of what each board and the project last held in common is kept
 * between VS Code sessions (.mpy-workbench/synced.json, shared with the Claude plugin).
 * With it, a file changed while VS Code was closed still shows which side changed. A
 * stale entry is harmless: it only counts when the board still has exactly that hash.
 * Each board (by its unique id) has its own record.
 */
export interface BoardShaStore {
  load(board: string | undefined): Record<string, [string, number]> | undefined;
  /** The changes since the last save, and every entry (for stores that keep the whole map). */
  save(board: string, updates: Record<string, [string, number]>, removed: string[], all: Record<string, [string, number]>): void;
}
let boardShaStore: BoardShaStore | undefined;
let boardShaSaveTimer: NodeJS.Timeout | undefined;
/** Unique id of the board the remembered hashes are about; undefined until a board is read. */
let currentBoard: string | undefined;
const boardChangeListeners: Array<(id: string) => void> = [];
export function setBoardShaStore(store: BoardShaStore | undefined, board?: string): void {
  boardShaStore = store;
  if (board) currentBoard = board;
  reloadBoardSha();
}
export function currentBoardId(): string | undefined { return currentBoard; }
/** Called when a different board is identified (its record was loaded). */
export function onBoardChanged(l: (id: string) => void): { dispose(): void } {
  boardChangeListeners.push(l);
  return { dispose: () => { const i = boardChangeListeners.indexOf(l); if (i >= 0) boardChangeListeners.splice(i, 1); } };
}
/**
 * The board just read has this unique id. Another board than the one the remembered
 * hashes are about: they are saved, then replaced by that board's own record. Changes
 * made before any board was identified count for this one.
 */
export function setCurrentBoard(id: string): void {
  if (!id || id === currentBoard) return;
  const keep = currentBoard === undefined ? { ...unsavedSha } : {};
  if (currentBoard !== undefined) {
    flushBoardShaSave();
    unsavedRemoved = [];
  }
  unsavedSha = {};
  boardSha.clear(); boardSize.clear(); boardPaths.clear();
  currentBoard = id;
  reloadBoardSha();
  for (const [k, [sha, size]] of Object.entries(keep)) {
    boardSha.set(k, sha);
    if (size >= 0) boardSize.set(k, size);
    unsavedSha[k] = [sha, size];
  }
  if (Object.keys(keep).length) saveBoardSha();
  for (const l of boardChangeListeners) { try { l(id); } catch { /* ignore */ } }
}
/**
 * Takes the stored record again (the Claude plugin may have written it): its entries
 * replace what this session remembered, except changes not saved yet.
 */
export function reloadBoardSha(): void {
  for (const [k, [sha, size]] of Object.entries(boardShaStore?.load(currentBoard) ?? {})) {
    if (unsavedSha[k]) continue;
    boardSha.set(k, sha);
    if (size >= 0) boardSize.set(k, size); else boardSize.delete(k);
  }
}
function flushBoardShaSave(): void {
  if (boardShaSaveTimer) { clearTimeout(boardShaSaveTimer); boardShaSaveTimer = undefined; }
  if (!boardShaStore || currentBoard === undefined) return;
  if (Object.keys(unsavedSha).length === 0 && unsavedRemoved.length === 0) return;
  const updates = unsavedSha, removed = unsavedRemoved;
  unsavedSha = {}; unsavedRemoved = [];
  const all: Record<string, [string, number]> = {};
  for (const [k, v] of boardSha) all[k] = [v, boardSize.get(k) ?? -1];
  try { boardShaStore.save(currentBoard, updates, removed, all); } catch { /* only costs a ↑ shown as ≠ */ }
}
function saveBoardSha(): void {
  // Until a board is identified the changes wait (they count for the first board read)
  if (!boardShaStore || boardShaSaveTimer || currentBoard === undefined) return;
  boardShaSaveTimer = setTimeout(() => {
    boardShaSaveTimer = undefined;
    flushBoardShaSave();
  }, 500);
}

function localSize(file: string): number | undefined {
  try { return fsSync.statSync(file).size; } catch { return undefined; }
}

/**
 * Runs the active file's copy on the board; it never runs the local file.
 * If the file is not on the board, or the board copy differs from the saved local
 * file, it asks before uploading.
 */
export async function runActiveFile(hooks: RunFileHooks = {}): Promise<void> {
  const ed = vscode.window.activeTextEditor;
  if (!ed) { vscode.window.showErrorMessage("No active editor"); return; }
  await ed.document.save();

  const device = getConfiguredDevice();
  if (!device) {
    vscode.window.showErrorMessage("Select a specific serial port first (not 'auto').");
    return;
  }

  const filePath = ed.document.uri.fsPath;
  const ws = vscode.workspace.workspaceFolders?.[0];
  const rel = ws ? syncRelative(getSyncRoot(ws), filePath) : undefined;
  if (ws && rel) lastRunFile = filePath;
  if (!ws || !rel) {
    vscode.window.showErrorMessage(
      `Run file: ${path.basename(filePath)} is not in the project folder synced to the board (mpyWorkbench.localRoot), so it has no place on the board.`
    );
    return;
  }
  const rootPath = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.rootPath", "/");
  const devicePath = toDevicePath(rel, rootPath);

  // Stop the program started by a previous "Run file" (always, not only with
  // autoStopBeforeBoardAction): running a file replaces the running program.
  await abortRunFileTerminal();

  // If the REPL terminal is open, close it before executing
  if (isReplOpen()) {
    await closeReplTerminal();
    // Wait for the system to release the port
    await new Promise(r => setTimeout(r, 400));
  }

  const localSha = createHash("sha256").update(await fs.readFile(filePath)).digest("hex");
  // The sha the board copy must have for the run code to run it (undefined: no check)
  let expectedSha: string | undefined = localSha;
  const uploadInRun = !!hooks.uploadFirst;

  if (uploadInRun) {
    // Uploaded below, in the same mpremote call as the run
  } else if (boardSha.get(devicePath) === localSha) {
    // This session uploaded exactly this file: no separate board check
    log.debug(`Run file: ${devicePath} was uploaded in this session, skipping the board check`);
  } else {
    let info: BoardFileInfo;
    try {
      info = await mp.boardFileInfo(devicePath);
    } catch (err: any) {
      log.error(`Run file: could not check ${devicePath} on the board:`, err);
      vscode.window.showErrorMessage(
        `Run file: could not check ${rel} on the board (is a program still running? Stop it first): ${err?.message ?? String(err)}`
      );
      return;
    }

    const decision = decideRun(info, localSha);
    if (decision === "run") {
      if (info.sha256) rememberBoardSha(devicePath, info.sha256, localSize(filePath));
      else expectedSha = undefined; // firmware without hashlib: nothing to compare
    } else {
      const upload = "Upload and Run";
      const options = decision === "differs" ? [upload, "Run Board Version"] : [upload];
      const question = decision === "missing"
        ? `${rel} is not on the board. Upload it and run it?`
        : `${rel} on the board is different from your local file. Upload your version and run it?`;
      const choice = await vscode.window.showWarningMessage(question, { modal: true }, ...options);
      if (!choice) return;
      if (choice === upload) {
        try {
          await mp.cpToDevice(filePath, devicePath);
          rememberBoardSha(devicePath, localSha, localSize(filePath));
          log.info(`Run file: uploaded ${rel} to ${devicePath}`);
          hooks.onUploaded?.(devicePath);
        } catch (err: any) {
          log.error(`Run file: upload of ${rel} failed:`, err);
          vscode.window.showErrorMessage(`Run file: upload of ${rel} failed: ${err?.message ?? String(err)}`);
          return;
        }
      } else {
        expectedSha = undefined; // run the board version as it is
      }
    }
  }

  const traceName = path.relative(ws.uri.fsPath, filePath).split(path.sep).join("/");
  if (useLink()) {
    if (uploadInRun) {
      // Over the link the upload is its own fast request, so it is confirmed before running
      try {
        await mp.cpToDevice(filePath, devicePath);
        rememberBoardSha(devicePath, localSha, localSize(filePath));
        hooks.onUploaded?.(devicePath);
        hooks.onSentWithRun?.(devicePath);
      } catch (err: any) {
        log.error(`Run file: upload of ${rel} failed:`, err);
        vscode.window.showErrorMessage(`Run file: upload of ${rel} failed: ${err?.message ?? String(err)}`);
        return;
      }
    }
    await runOverLink(device, rel, buildBoardRunCode(devicePath, traceName, expectedSha, { shareGlobals: true }));
    return;
  }
  const args = ["connect", device];
  if (uploadInRun) {
    // mpremote stops at the copy if it fails, so the old board copy never runs
    args.push("fs", "cp", "-f", filePath, `:${devicePath}`, "+");
    // Not confirmed: if the copy fails in the terminal, the next Run file checks the board
    boardSha.delete(devicePath);
    log.info(`Run file: uploading ${rel} to ${devicePath} and running it in one call`);
    hooks.onSentWithRun?.(devicePath);
  }
  args.push("exec", buildBoardRunCode(devicePath, traceName, expectedSha));
  const cmd = await buildMpremoteTerminalCommand(args);

  if (runFileTerminal) {
    const alive = vscode.window.terminals.some(t => t === runFileTerminal);
    if (!alive) runFileTerminal = undefined;
  }
  if (!runFileTerminal) {
    runFileTerminal = vscode.window.createTerminal({
      name: "ESP32 Run File",
      cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
    });
  }
  runFileTerminal.sendText(cmd, true);
  runFileTerminal.show(true);
  runFileTerminalBusy = true;
}

/** Local path of the file last started with Run file (run again when a save restarts it). */
let lastRunFile: string | undefined;
export function getLastRunFile(): string | undefined { return lastRunFile; }

/**
 * Runs the file last started with Run file again, over the link, without questions:
 * used when a save restarts the running program, right after uploading. The board copy must match the saved file.
 */
export async function rerunLastFile(): Promise<void> {
  const filePath = lastRunFile;
  const device = getConfiguredDevice();
  const ws = vscode.workspace.workspaceFolders?.[0];
  if (!filePath || !device || !ws) return;
  const rel = syncRelative(getSyncRoot(ws), filePath);
  if (!rel) return;
  let data: Buffer;
  try { data = await fs.readFile(filePath); } catch { lastRunFile = undefined; return; }
  const rootPath = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.rootPath", "/");
  const devicePath = toDevicePath(rel, rootPath);
  const traceName = path.relative(ws.uri.fsPath, filePath).split(path.sep).join("/");
  const sha = createHash("sha256").update(data).digest("hex");
  await runOverLink(device, rel, buildBoardRunCode(devicePath, traceName, sha, { shareGlobals: true }));
}

/**
 * Runs code in the MPY Board terminal over the link: soft reset (fresh modules), the
 * program's output as it comes, then the REPL with the program's variables.
 */
async function runOverLink(device: string, rel: string, code: string): Promise<void> {
  let link;
  try {
    link = await mp.getBoardLink(device);
  } catch (err: any) {
    vscode.window.showErrorMessage(`Run file: could not connect to the board: ${err?.message ?? String(err)}`);
    return;
  }
  getBoardTerminal().show(true);
  boardTerminalNote(`\n▶ Run ${rel}`);
  log.info(`Run file: running ${rel} over the board link`);
  link.run(code, { softReset: true, repl: true }).then(
    r => log.debug(`Run file: ${rel} ended (rc ${r.rc})`),
    (e: any) => boardTerminalNote(`[run failed: ${String(e?.message ?? e).split("\n")[0]}]`)
  );
}

let runFileTerminal: vscode.Terminal | undefined;
/** True after "Run file" started a program that has not been aborted yet. */
let runFileTerminalBusy = false;

function autoStopEnabled(): boolean {
  return vscode.workspace.getConfiguration().get<boolean>("mpyWorkbench.autoStopBeforeBoardAction", false);
}

/**
 * Stop a program started with "Run file" by sending Ctrl-C to its terminal.
 * mpremote exits on Ctrl-C and releases the serial port. Sending it to an idle
 * shell is harmless (it only clears the prompt line).
 */
export async function abortRunFileTerminal(): Promise<void> {
  if (useLink()) { await interruptLinkProgram(); return; }
  if (!runFileTerminal || !runFileTerminalBusy) return;
  runFileTerminalBusy = false;
  if (!vscode.window.terminals.some(t => t === runFileTerminal)) return;
  runFileTerminal.sendText("\x03", false); // Ctrl-C
  // Give mpremote time to exit and the OS time to release the port
  await new Promise(r => setTimeout(r, 500));
  log.debug("Aborted the running 'Run file' program before a board action");
}

/**
 * With mpyWorkbench.autoStopBeforeBoardAction enabled, stop the running program
 * so the next board action (upload, sync, run, stop, reset) gets the serial port.
 * Disabled by default: the user stops the program explicitly (Thonny-style).
 */
export async function autoStopIfEnabled(): Promise<void> {
  if (autoStopEnabled()) await abortRunFileTerminal();
}

/** Called when a terminal is closed; clears runFileTerminal if it was that terminal. */
export function clearRunFileTerminalIf(terminal: vscode.Terminal): void {
  if (terminal === runFileTerminal) {
    runFileTerminal = undefined;
    runFileTerminalBusy = false;
  }
}

let replTerminal: vscode.Terminal | undefined;

export async function getReplTerminal(context?: vscode.ExtensionContext): Promise<vscode.Terminal> {
  if (replTerminal) {
    const alive = vscode.window.terminals.some(t => t === replTerminal);
    if (alive) return replTerminal;
    replTerminal = undefined;
  }

  const device = getConfiguredDevice();
  if (!device) {
    throw new Error("Select a specific serial port first (not 'auto')");
  }

  // Run mpremote inside a normal shell (as "Run file" does) so the command and
  // any connection error stay visible, and the terminal survives mpremote exiting.
  // No keys are sent blindly afterwards: a Ctrl-C that arrived before mpremote had
  // connected aborted it with KeyboardInterrupt (#36). Interrupting the board is
  // done by openReplTerminal() before the terminal opens.
  replTerminal = vscode.window.createTerminal({
    name: "ESP32 REPL",
    cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    env: { PYTHONIOENCODING: "utf-8" }
  });
  replTerminal.sendText(await buildReplCommand(device), true);

  return replTerminal;
}

export function isReplOpen(): boolean {
  if (useLink() || !replTerminal) return false;
  return vscode.window.terminals.some(t => t === replTerminal);
}

export async function closeReplTerminal() {
  if (useLink()) {
    // Leave the REPL; the MPY Board terminal stays for the next run
    const l = mp.currentBoardLink();
    if (l?.mode === "repl") await l.raw().catch(() => {});
    return;
  }
  if (replTerminal) {
    try {
      replTerminal.dispose();
    } catch {}
    replTerminal = undefined;
    await new Promise(r => setTimeout(r, 300));
  }
}

export async function openReplTerminal() {
  if (useLink()) {
    try {
      await openBoardRepl();
    } catch (e: any) {
      vscode.window.showErrorMessage(`Could not open the REPL: ${e?.message ?? e}`);
    }
    return;
  }
  // Start from a fresh terminal: it frees the port for the handshake below and
  // recovers from an earlier mpremote that exited with an error.
  await closeReplTerminal();
  // Strict handshake like Thonny: ensure device is interrupted and responsive before opening REPL
  const cfg = vscode.workspace.getConfiguration();
  const interrupt = cfg.get<boolean>("mpyWorkbench.interruptOnConnect", true);
  const strict = cfg.get<boolean>("mpyWorkbench.strictConnect", true);
  let lastError: any = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      if (strict) {
        await strictConnectHandshake(interrupt);
      } else if (interrupt) {
        try { await mp.reset(); } catch {}
      }
      const term = await getReplTerminal();
      term.show(true);
      // tiny delay to ensure terminal connects before next action
      await new Promise(r => setTimeout(r, 150));
      return;
    } catch (err: any) {
      lastError = err;
      const msg = String(err?.message || err).toLowerCase();
      if (
        msg.includes("device not configured") ||
        msg.includes("serialexception") ||
        msg.includes("serial port not found") ||
        msg.includes("read failed")
      ) {
        // Wait and retry once
        if (attempt === 1) await new Promise(r => setTimeout(r, 1200));
        else throw err;
      } else {
        throw err;
      }
    }
  }
  if (lastError) throw lastError;
}

async function strictConnectHandshake(interrupt: boolean) {
  // Try reset + quick op, retry once if needed
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      if (interrupt) await mp.reset();
      // quick check: ls root; if it returns without throwing, we assume we're good
      await mp.ls("/");
      return;
    } catch (e) {
      if (attempt === 2) break;
      // small backoff then retry
      await new Promise(r => setTimeout(r, 200));
    }
  }
}

/** Absolute local folder that mirrors the board (workspace root or mpyWorkbench.localRoot). */
export function getSyncRoot(ws: vscode.WorkspaceFolder): string {
  const localRoot = vscode.workspace.getConfiguration("mpyWorkbench", ws.uri).get<string>("localRoot", "");
  return resolveSyncRoot(ws.uri.fsPath, localRoot);
}

export function toLocalRelative(devicePath: string, rootPath: string): string {
  const normRoot = rootPath === "/" ? "/" : rootPath.replace(/\/$/, "");
  if (normRoot === "/") return devicePath.replace(/^\//, "");
  if (devicePath.startsWith(normRoot + "/")) return devicePath.slice(normRoot.length + 1);
  if (devicePath === normRoot) return "";
  // Fallback: strip leading slash
  return devicePath.replace(/^\//, "");
}

export function toDevicePath(localRel: string, rootPath: string): string {
  const normRoot = rootPath === "/" ? "/" : rootPath.replace(/\/$/, "");
  if (normRoot === "/") return "/" + localRel;
  return normRoot + "/" + localRel;
}

function resolveDevicePort(port?: string): string {
  if (port) return port;
  const device = getConfiguredDevice();
  if (!device) throw new Error("Select a specific serial port first (not 'auto').");
  return device;
}

/** Send Ctrl-C twice: direct serial write first, mpremote as fallback. Returns true on success. */
async function sendInterrupt(devicePort: string, throwOnFailure: boolean): Promise<boolean> {
  try {
    await writeRawToSerialPort(devicePort, Buffer.from([0x03, 0x03]));
    log.debug(`Interrupt written directly to ${devicePort}`);
    return true;
  } catch (error) {
    log.debug(`Direct serial interrupt failed (${error}), trying mpremote`);
    try {
      await mp.runMpremote(["connect", devicePort, "exec", "--no-follow", "import sys; sys.stdin.write(b'\\x03\\x03')"]);
      log.debug(`Interrupt sent via mpremote to ${devicePort}`);
      return true;
    } catch (error2) {
      const msg = `Board: Interrupt failed for ${devicePort}: direct write error: ${error}, mpremote error: ${error2}`;
      log.error(msg);
      vscode.window.showErrorMessage(msg);
      if (throwOnFailure) throw new Error(msg);
      return false;
    }
  }
}

/** Send Ctrl-D (soft reset): direct serial write first, `mpremote soft-reset` as fallback. */
async function sendSoftReset(devicePort: string): Promise<void> {
  try {
    await writeRawToSerialPort(devicePort, Buffer.from([0x04]));
    log.debug(`Soft reset written directly to ${devicePort}`);
  } catch (error) {
    log.debug(`Direct serial reset failed (${error}), trying mpremote soft-reset`);
    try {
      // `mpremote reset` is a hard reset (machine.reset()); soft-reset is Ctrl-D
      await mp.runMpremote(["connect", devicePort, "soft-reset"]);
      log.debug(`Soft reset sent via mpremote to ${devicePort}`);
    } catch (error2) {
      const msg = `Board: Soft reset failed for ${devicePort}: direct write error: ${error}, mpremote error: ${error2}`;
      log.error(msg);
      vscode.window.showErrorMessage(msg);
      throw new Error(msg);
    }
  }
}

// No health check first: it opened the port with mpremote, which fails while a
// program holds it, and showed "may not be responding properly" on every Stop.
export async function robustInterrupt(port?: string): Promise<void> {
  const devicePort = resolveDevicePort(port);
  await sendInterrupt(devicePort, true);
  boardNotice(`Board: interrupt sent (${devicePort})`);
}

export async function robustInterruptAndReset(port?: string): Promise<void> {
  const devicePort = resolveDevicePort(port);
  // Continue to the reset even if the interrupt fails.
  await sendInterrupt(devicePort, false);
  await sendSoftReset(devicePort);
  boardNotice(`Board: stopped (${devicePort})`);
}
