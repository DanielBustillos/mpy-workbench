// What to send to the board for keys typed (or pasted) in the MPY Board terminal.
// No vscode import, so it is unit-tested.

export type InputMode = "starting" | "idle" | "run" | "repl" | "closed";

export interface InputPlan {
  /** Open the REPL first (nothing is running and the REPL is not open). */
  openRepl: boolean;
  /** Bytes for the board, or "" for none. */
  send: string;
}

/**
 * - While a program runs or the REPL is open, keys go to the board as they are
 *   (Ctrl-C included, which stops the program).
 * - Pasted text with several lines goes through MicroPython's paste mode (Ctrl-E …
 *   Ctrl-D) in the REPL, so its indentation is kept instead of auto-indented twice.
 * - Idle: typing opens the REPL first; a lone Enter only shows the prompt.
 */
export function planInput(data: string, mode: InputMode): InputPlan {
  const openRepl = mode !== "run" && mode !== "repl";
  let send = data;
  const inRepl = mode !== "run";
  const lines = data.replace(/\r\n/g, "\r").replace(/\n/g, "\r");
  if (inRepl && data.length > 1 && /\r./.test(lines)) {
    send = "\x05" + lines + (lines.endsWith("\r") ? "" : "\r") + "\x04";
  } else if (openRepl && data === "\r") {
    send = "";
  }
  return { openRepl, send };
}
