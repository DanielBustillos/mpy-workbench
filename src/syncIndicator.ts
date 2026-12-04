/**
 * State of the auto-sync indicator in the status bar (#41).
 *
 * Two dots next to "AutoSync ON" show what happened to the last save:
 * - `idle`: nothing uploaded yet in this session (both dots hollow);
 * - `syncing`: an upload is in progress (both dots filled, yellow);
 * - `ok`: the last uploads worked; one dot is filled, and it moves to the
 *   other side on every successful sync, so each Ctrl+S that reaches the board
 *   is visible;
 * - `error`: the last upload failed (both dots filled, red background).
 *
 * Several saves can upload at once (e.g. "Save All"): the indicator stays in
 * `syncing` until all of them finish, then shows `error` if any failed.
 *
 * This module has no dependency on `vscode` so it can be unit-tested with Node.
 */
export type SyncState = "idle" | "syncing" | "ok" | "error";

export interface SyncIndicatorView {
  state: SyncState;
  /** Codicon text for the two dots, e.g. "$(circle-filled)$(circle-outline)". */
  dots: string;
  /** Extra tooltip line describing the last sync. */
  detail: string;
}

const FILLED = "$(circle-filled)";
const HOLLOW = "$(circle-outline)";

export class SyncIndicator {
  private active = 0;
  private batchFailed: string[] = [];
  private batchDone: string[] = [];
  private state: SyncState = "idle";
  /** State before the current batch started, restored by abort() if nothing was uploaded. */
  private before: SyncState = "idle";
  /** Which dot is filled in `ok`: flips on every successful sync. */
  private phase = 0;
  private lastFiles: string[] = [];
  private lastError = "";
  private lastTime: Date | undefined;
  private listeners: Array<() => void> = [];

  constructor(private readonly now: () => Date = () => new Date()) {}

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.push(listener);
    return { dispose: () => { this.listeners = this.listeners.filter(l => l !== listener); } };
  }

  /** An upload started. */
  begin(): void {
    this.active++;
    if (this.state !== "syncing") {
      this.before = this.state;
      this.state = "syncing";
      this.emit();
    }
  }

  /** The upload of `rel` finished; `error` is set when it failed. */
  end(rel: string, error?: string): void {
    if (this.active === 0) return;
    this.active--;
    if (error !== undefined) {
      this.batchFailed.push(rel);
      this.lastError = error;
    } else {
      this.batchDone.push(rel);
    }
    if (this.active > 0) return;
    this.finish();
  }

  /** An upload that turned out to have nothing to do: it does not change the result. */
  abort(): void {
    if (this.active === 0) return;
    this.active--;
    if (this.active > 0) return;
    if (this.batchFailed.length === 0 && this.batchDone.length === 0) {
      this.state = this.before;
      this.emit();
      return;
    }
    this.finish();
  }

  private finish(): void {
    this.lastTime = this.now();
    if (this.batchFailed.length > 0) {
      this.state = "error";
      this.lastFiles = this.batchFailed;
    } else {
      this.state = "ok";
      this.phase = 1 - this.phase;
      this.lastFiles = this.batchDone;
      this.lastError = "";
    }
    this.batchFailed = [];
    this.batchDone = [];
    this.emit();
  }

  /** Back to `idle`, e.g. after auto-sync is turned off. Ignored while uploading. */
  reset(): void {
    if (this.active > 0 || this.state === "idle") return;
    this.state = "idle";
    this.lastFiles = [];
    this.lastError = "";
    this.lastTime = undefined;
    this.emit();
  }

  view(): SyncIndicatorView {
    const time = this.lastTime ? ` at ${pad(this.lastTime.getHours())}:${pad(this.lastTime.getMinutes())}:${pad(this.lastTime.getSeconds())}` : "";
    const files = this.lastFiles.length === 1 ? this.lastFiles[0] : `${this.lastFiles.length} files`;
    switch (this.state) {
      case "syncing":
        return { state: "syncing", dots: FILLED + FILLED, detail: "Uploading to the board…" };
      case "ok":
        return {
          state: "ok",
          dots: this.phase === 0 ? FILLED + HOLLOW : HOLLOW + FILLED,
          detail: `Last upload${time}: ${files} ✓`
        };
      case "error":
        return {
          state: "error",
          dots: FILLED + FILLED,
          detail: `Upload failed${time}: ${files}${this.lastError ? ` (${this.lastError})` : ""}`
        };
      default:
        return { state: "idle", dots: HOLLOW + HOLLOW, detail: "Nothing uploaded yet in this session." };
    }
  }

  private emit(): void {
    for (const l of this.listeners) {
      try { l(); } catch { /* a listener must not break the indicator */ }
    }
  }
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** First line of an error message, at most 120 characters, for the tooltip. */
export function shortError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  const line = msg.split(/\r?\n/).map(l => l.trim()).find(l => l.length > 0) ?? "";
  return line.length > 120 ? line.slice(0, 117) + "…" : line;
}
