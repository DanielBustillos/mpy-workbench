// "MPY Board" terminal: one terminal for the programs started with Run file and for the
// REPL, fed by the board link (no mpremote process, so nothing fights for the port).
// Typing goes to the board: to the running program (input()) or to the REPL.
import * as vscode from "vscode";
import * as mp from "./mpremote";
import { BoardLink } from "./boardLink";
import { log } from "./logger";

const NAME = "MPY Board";

class BoardPty implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  readonly onDidWrite = this.writeEmitter.event;
  private readonly closeEmitter = new vscode.EventEmitter<void>();
  readonly onDidClose = this.closeEmitter.event;
  opened = false;
  private backlog: string[] = [];

  constructor(private readonly onInput: (data: string) => void, private readonly onClosed: () => void) {}

  open(): void {
    this.opened = true;
    for (const t of this.backlog) this.writeEmitter.fire(t);
    this.backlog = [];
  }

  close(): void {
    this.opened = false;
    this.onClosed();
  }

  handleInput(data: string): void {
    this.onInput(data);
  }

  write(text: string): void {
    // A terminal needs \r\n; the board already sends it, our own messages use \n
    const t = text.replace(/\r?\n/g, "\r\n");
    if (this.opened) this.writeEmitter.fire(t);
    else this.backlog.push(t);
  }

  dispose(): void {
    this.closeEmitter.fire();
  }
}

let terminal: vscode.Terminal | undefined;
let pty: BoardPty | undefined;
let subscriptions: Array<{ dispose(): void }> = [];
let wired: BoardLink | undefined;

function port(): string | undefined {
  const c = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.connect", "auto");
  if (!c || c === "auto") return undefined;
  return c.replace(/^serial:\/\//, "").replace(/^serial:\//, "");
}

/** Shows the output of `link` in the terminal (each new link after a reconnect too). */
function wire(link: BoardLink): void {
  if (wired === link) return;
  for (const s of subscriptions) s.dispose();
  wired = link;
  subscriptions = [
    link.onOutput(t => pty?.write(t)),
    link.onClose(reason => {
      if (reason !== "closed") pty?.write(`\n[board link closed: ${reason}]\n`);
    }),
  ];
}

/** Starts following new links; call once at activation. */
export function initBoardTerminal(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    mp.onBoardLinkCreated(l => wire(l)),
    { dispose: () => { for (const s of subscriptions) s.dispose(); terminal?.dispose(); } }
  );
}

async function onInput(data: string): Promise<void> {
  const p = port();
  if (!p) { pty?.write("\n[select a serial port first]\n"); return; }
  try {
    const link = await mp.getBoardLink(p);
    wire(link);
    if (link.mode === "run" || link.mode === "repl") {
      link.input(data);
    } else {
      // Idle: typing opens the REPL, then the key goes to it
      await link.repl(false);
      if (data !== "\r") link.input(data);
    }
  } catch (e: any) {
    pty?.write(`\n[${String(e?.message ?? e).split("\n")[0]}]\n`);
  }
}

/** The board terminal, created if needed. */
export function getBoardTerminal(): vscode.Terminal {
  if (terminal && vscode.window.terminals.includes(terminal)) return terminal;
  pty = new BoardPty(d => { void onInput(d); }, () => {
    terminal = undefined;
    // Leave the REPL so nothing waits for keys from a terminal that is gone
    const l = mp.currentBoardLink();
    if (l?.mode === "repl") l.raw().catch(() => {});
  });
  terminal = vscode.window.createTerminal({ name: NAME, pty });
  const l = mp.currentBoardLink();
  if (l) wire(l);
  return terminal;
}

export function isBoardTerminal(t: vscode.Terminal): boolean {
  return t === terminal;
}

/** Writes a line of our own (dim) to the terminal. */
export function boardTerminalNote(text: string): void {
  getBoardTerminal();
  pty?.write(`\x1b[2m${text}\x1b[0m\n`);
}

/** Opens the terminal in the REPL (the board's greeting first). */
export async function openBoardRepl(): Promise<void> {
  const p = port();
  if (!p) throw new Error("Select a specific serial port first (not 'auto')");
  const term = getBoardTerminal();
  term.show(false);
  const link = await mp.getBoardLink(p);
  wire(link);
  if (link.mode === "run") return; // the running program's output is already shown
  if (link.mode !== "repl") await link.repl(true);
  log.info("Board REPL open in the MPY Board terminal");
}
