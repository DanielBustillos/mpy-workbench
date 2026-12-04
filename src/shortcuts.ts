// Keyboard shortcuts shown in the Board Actions tooltips (no vscode import, so it is unit-tested).
// They must match the keybindings in package.json.

/** Tooltip for a Board Actions entry, with its shortcut when one is bound. */
export function actionTooltip(id: string, platform: string, shortcutsEnabled: boolean): string | undefined {
  const mac = platform === "darwin";
  const descriptions: Record<string, string> = {
    runActive: "Run the active file on the board",
    openRepl: "Open the board's REPL in a terminal",
    stop: "Stop the running program",
    softReset: "Soft reset the board (stops the running program)",
    sendCtrlC: "Send Ctrl-C to the board",
  };
  const keys: Record<string, string> = {
    runActive: "F5",
    stop: mac ? "⌘F2" : "Ctrl+F2",
  };
  const text = descriptions[id];
  if (!text) return undefined;
  return shortcutsEnabled && keys[id] ? `${text} — ${keys[id]}` : text;
}
