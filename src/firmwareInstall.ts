// "Install MicroPython…": reads the board's chip, offers the build that fits, and after
// the user agrees erases the board and writes it, keeping the board's files. The work
// is done by the Claude plugin's Python code shipped with the extension (see
// firmwarePlan.ts), with esptool installed on first use.
import * as vscode from "vscode";
import * as path from "node:path";
import { spawn } from "node:child_process";
import * as mp from "./mpremote";
import { getPythonPath } from "./pythonInterpreter";
import { log } from "./logger";
import { FirmwareData, buildChoices, chipLine, confirmMessage, errorText, firmwareArgs, flashArgs, mpywbEnv, stepsIn } from "./firmwarePlan";

interface RunResult { code: number; stdout: string; stderr: string }

function runMpywb(python: string, args: string[], env: NodeJS.ProcessEnv, onStep: (s: string) => void): Promise<RunResult> {
  return new Promise(resolve => {
    log.info(`Install MicroPython: ${python} ${args.join(" ")}`);
    const p = spawn(python, args, { env, windowsHide: true });
    let stdout = "", stderr = "";
    p.stdout.on("data", d => { stdout += d.toString(); });
    p.stderr.on("data", d => {
      const text = d.toString();
      stderr += text;
      for (const s of stepsIn(text)) { log.info(`Install MicroPython: ${s}`); onStep(s); }
    });
    p.on("error", e => resolve({ code: -1, stdout, stderr: stderr + String(e) }));
    p.on("close", code => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

export async function installMicroPython(extensionDir: string, storageDir: string, afterwards: () => void): Promise<void> {
  let port = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.connect", "auto");
  if (!port || port === "auto") {
    await vscode.commands.executeCommand("mpyWorkbench.pickPort");
    port = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.connect", "auto");
    if (!port || port === "auto") return;
  }
  const ws = vscode.workspace.workspaceFolders?.[0];
  const project = ws?.uri.fsPath ?? path.join(storageDir, "firmware");
  const backupDir = ws ? path.join(".mpy-workbench", "backups") : path.join(project, ".mpy-workbench", "backups");
  const python = await getPythonPath(ws);
  const env = mpywbEnv(process.env, extensionDir, project);

  // esptool needs the port to itself: close the link and keep every other action off it
  await mp.closeBoardLink();
  let release = mp.reservePort(port, "MicroPython is being installed on the board");
  try {
    const read = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Reading the board on ${port}` },
      progress => runMpywb(python, firmwareArgs(port!), env, s => progress.report({ message: s }))
    );
    if (read.code !== 0) {
      log.error("Install MicroPython: reading the board failed:", read.stderr);
      vscode.window.showErrorMessage(`Could not read the board: ${errorText(read.stderr) || "see the log"}`, "Show Log")
        .then(b => { if (b) log.show(); });
      return;
    }
    let data: FirmwareData;
    try {
      data = JSON.parse(read.stdout.trim().split(/\r?\n/).pop() || "");
    } catch {
      log.error("Install MicroPython: unexpected answer:", read.stdout);
      vscode.window.showErrorMessage("Could not read the board: unexpected answer (see the log).");
      return;
    }
    if (data.unsupported) {
      vscode.window.showWarningMessage(`${chipLine(data)}: ${data.unsupported}.`);
      return;
    }
    const choices = buildChoices(data);
    if (!choices.length) {
      vscode.window.showWarningMessage(`No stable MicroPython build found for ${chipLine(data)}.`);
      return;
    }
    // The quick pick and the dialog wait for the user: the port is free meanwhile
    release();
    const choice = await vscode.window.showQuickPick(choices, {
      title: `Install MicroPython: ${chipLine(data)} (now: ${data.current || "not MicroPython"})`,
      placeHolder: "Build to install (the first one fits this chip)",
      matchOnDescription: true,
    });
    if (!choice) return;
    const ask = confirmMessage(data, choice, backupDir);
    const go = await vscode.window.showWarningMessage(ask.message, { modal: true, detail: ask.detail }, "Erase and Install");
    if (go !== "Erase and Install") return;

    await mp.closeBoardLink();
    release = mp.reservePort(port, "MicroPython is being installed on the board");
    const flash = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Installing MicroPython ${choice.version}`, cancellable: false },
      progress => runMpywb(python, flashArgs(port!, choice.build, choice.version), env, s => progress.report({ message: s }))
    );
    if (flash.code !== 0) {
      log.error("Install MicroPython failed:", flash.stderr);
      vscode.window.showErrorMessage(`Installing MicroPython failed: ${errorText(flash.stderr) || "see the log"}`, "Show Log")
        .then(b => { if (b) log.show(); });
      return;
    }
    log.info("Install MicroPython:\n" + flash.stdout.trim());
    const answers = /The board answers: (.*)/.exec(flash.stdout)?.[1] ?? `MicroPython ${choice.version}`;
    const kept = /Put back the (\d+) file/.exec(flash.stdout)?.[1];
    vscode.window.showInformationMessage(`Installed: ${answers}${kept ? `. ${kept} file(s) put back` : ""}.`, "Show Log")
      .then(b => { if (b) log.show(); });
  } finally {
    release();
    afterwards();
  }
}
