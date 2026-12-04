import * as vscode from "vscode";
import { execFile } from "node:child_process";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import * as mp from "./mpremote";
import { getMpremoteExecOptions } from "./mpremote";
import { getPythonPath } from "./pythonInterpreter";
import { buildCommandLine, detectShellKind } from "./shellQuote";
import { log } from "./logger";
import { resolveSyncRoot, syncRelative } from "./syncRoot";
import { BoardFileInfo, buildBoardRunCode, decideRun } from "./boardRun";
import { createHash } from "node:crypto";

/** Configured serial port without the optional `serial://` prefix, or undefined for "auto". */
function getConfiguredDevice(): string | undefined {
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
  if (!replTerminal) return;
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
  await autoStopIfEnabled();
  // Use the robust interrupt and reset function
  try {
    await robustInterruptAndReset();
  } catch (error: any) {
    // The robust function already handles errors and shows messages
    log.error(`stop: robustInterruptAndReset failed: ${error}`);
  }
}

export async function softReset(): Promise<void> {
  await autoStopIfEnabled();
  // If REPL terminal is open, prefer sending through it to avoid port conflicts
  if (isReplOpen()) {
    try {
      const term = await getReplTerminal();
      term.sendText("\x03", false); // Ctrl-C
      await new Promise(r => setTimeout(r, 60));
      term.sendText("\x02", false); // Ctrl-B (friendly REPL)
      await new Promise(r => setTimeout(r, 80));
      term.sendText("\x04", false); // Ctrl-D (soft reset)
      vscode.window.showInformationMessage("Board: Soft reset sent via ESP32 REPL");
      return;
    } catch {
      // fall back to mpremote below
    }
  }

  // Use mpremote connect with explicit port
  const device = getConfiguredDevice() ?? "auto";
  const pythonPath = await getPythonPath(vscode.workspace.workspaceFolders?.[0]);
  const opts = getMpremoteExecOptions();
  await new Promise<void>((resolve) => {
    execFile(pythonPath, ["-m", "mpremote", "connect", device, "reset"], opts, (error: any, stdout: any, stderr: any) => {
      if (error) {
        vscode.window.showErrorMessage(`Board: Soft reset failed: ${stderr || error.message}`);
      } else {
        vscode.window.showInformationMessage(`Board: Soft reset sent via mpremote (${device})`);
      }
      resolve();
    });
  });
}

/** Called after "Run file" uploaded the file, so the views can catch up. */
export type RunFileHooks = { onUploaded?: (devicePath: string) => void };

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

  const localSha = createHash("sha256").update(await fs.readFile(filePath)).digest("hex");
  const decision = decideRun(info, localSha);
  if (decision !== "run") {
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
        log.info(`Run file: uploaded ${rel} to ${devicePath}`);
        hooks.onUploaded?.(devicePath);
      } catch (err: any) {
        log.error(`Run file: upload of ${rel} failed:`, err);
        vscode.window.showErrorMessage(`Run file: upload of ${rel} failed: ${err?.message ?? String(err)}`);
        return;
      }
    }
  }

  const cmd = await buildMpremoteTerminalCommand(["connect", device, "exec", buildBoardRunCode(rel, devicePath, rootPath)]);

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
  if (!replTerminal) return false;
  return vscode.window.terminals.some(t => t === replTerminal);
}

export async function closeReplTerminal() {
  if (replTerminal) {
    try {
      replTerminal.dispose();
    } catch {}
    replTerminal = undefined;
    await new Promise(r => setTimeout(r, 300));
  }
}

export async function openReplTerminal() {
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

async function warnIfUnhealthy(devicePort: string): Promise<void> {
  try {
    const health = await mp.healthCheck(devicePort);
    if (!health.healthy) {
      log.warn(`Device at ${devicePort} is not healthy, proceeding anyway`);
      vscode.window.showWarningMessage(`Device at ${devicePort} may not be responding properly.`);
    } else {
      log.debug(`Device at ${devicePort} is healthy (response time: ${health.responseTime}ms)`);
    }
  } catch (error) {
    log.warn(`Health check failed for ${devicePort}, proceeding:`, error);
  }
}

/** Send Ctrl-C twice: direct serial write first, mpremote as fallback. Returns true on success. */
async function sendInterrupt(devicePort: string, throwOnFailure: boolean): Promise<boolean> {
  try {
    await writeRawToSerialPort(devicePort, Buffer.from([0x03, 0x03]));
    log.debug(`Interrupt written directly to ${devicePort}`);
    vscode.window.showInformationMessage(`Board: Interrupt sent to ${devicePort}`);
    return true;
  } catch (error) {
    log.debug(`Direct serial interrupt failed (${error}), trying mpremote`);
    try {
      await mp.runMpremote(["connect", devicePort, "exec", "--no-follow", "import sys; sys.stdin.write(b'\\x03\\x03')"]);
      vscode.window.showInformationMessage(`Board: Interrupt sent via mpremote to ${devicePort}`);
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

/** Send Ctrl-D (soft reset): direct serial write first, `mpremote reset` as fallback. */
async function sendSoftReset(devicePort: string): Promise<void> {
  try {
    await writeRawToSerialPort(devicePort, Buffer.from([0x04]));
    log.debug(`Soft reset written directly to ${devicePort}`);
    vscode.window.showInformationMessage(`Board: Soft reset sent to ${devicePort}`);
  } catch (error) {
    log.debug(`Direct serial reset failed (${error}), trying mpremote reset`);
    try {
      await mp.runMpremote(["connect", devicePort, "reset"]);
      vscode.window.showInformationMessage(`Board: Soft reset sent via mpremote to ${devicePort}`);
    } catch (error2) {
      const msg = `Board: Soft reset failed for ${devicePort}: direct write error: ${error}, mpremote error: ${error2}`;
      log.error(msg);
      vscode.window.showErrorMessage(msg);
      throw new Error(msg);
    }
  }
}

export async function robustInterrupt(port?: string): Promise<void> {
  const devicePort = resolveDevicePort(port);
  await warnIfUnhealthy(devicePort);
  await sendInterrupt(devicePort, true);
}

export async function robustInterruptAndReset(port?: string): Promise<void> {
  const devicePort = resolveDevicePort(port);
  await warnIfUnhealthy(devicePort);
  // Continue to the reset even if the interrupt fails.
  await sendInterrupt(devicePort, false);
  await sendSoftReset(devicePort);
}
