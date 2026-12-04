// Board link: one Python process (python/mpywb_link.py) that keeps the board's serial
// port open, instead of one `mpremote` process per operation. No vscode import, so it
// is unit-tested with a fake link script.
//
// An mpremote command over the link takes ~10-50 ms instead of ~250-500 ms (starting
// Python, opening the port and soft-resetting the board each time), and the port is
// never "in use by another program" because the extension itself holds it.
import { spawn, ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export type LinkMode = "starting" | "idle" | "run" | "repl" | "closed";

export interface ArgsResult { rc: number; stdout: string; stderr: string }
export interface RunResult { rc: number; err: string }

type Pending = { op: string; resolve: (v: any) => void; reject: (e: Error) => void };

/** Thrown when the link process cannot start (no pyserial, old mpremote...): use mpremote instead. */
export class LinkUnavailableError extends Error {}

export class BoardLink {
  private proc: ChildProcess | undefined;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buffer = "";
  private decoder = new StringDecoder("utf8");
  private outputListeners: Array<(text: string) => void> = [];
  private modeListeners: Array<(mode: LinkMode) => void> = [];
  private closeListeners: Array<(reason: string) => void> = [];
  private started: Promise<void> | undefined;
  private _mode: LinkMode = "starting";

  constructor(
    readonly port: string,
    private readonly python: string,
    private readonly script: string,
    private readonly env?: NodeJS.ProcessEnv
  ) {}

  get mode(): LinkMode { return this._mode; }
  get closed(): boolean { return this._mode === "closed"; }

  onOutput(l: (text: string) => void): { dispose(): void } { return this.listen(this.outputListeners, l); }
  onMode(l: (mode: LinkMode) => void): { dispose(): void } { return this.listen(this.modeListeners, l); }
  onClose(l: (reason: string) => void): { dispose(): void } { return this.listen(this.closeListeners, l); }

  /** Starts the process and opens the port. Rejects with the reason it could not. */
  start(timeoutMs = 15000): Promise<void> {
    if (this.started) return this.started;
    this.started = new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err); else resolve();
      };
      const timer = setTimeout(() => {
        done(new Error(`The board link did not start within ${timeoutMs / 1000} s`));
        this.kill("start timeout");
      }, timeoutMs);
      let proc: ChildProcess;
      try {
        proc = spawn(this.python, [this.script, this.port], {
          env: { ...(this.env ?? process.env), PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" },
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true
        });
      } catch (e: any) {
        done(new LinkUnavailableError(String(e?.message ?? e)));
        return;
      }
      this.proc = proc;
      let stderr = "";
      proc.stderr?.on("data", d => { stderr += String(d); });
      proc.stdout?.setEncoding("utf8");
      proc.stdout?.on("data", (chunk: string) => {
        this.buffer += chunk;
        let nl: number;
        while ((nl = this.buffer.indexOf("\n")) >= 0) {
          const line = this.buffer.slice(0, nl).trim();
          this.buffer = this.buffer.slice(nl + 1);
          if (!line) continue;
          let msg: any;
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.ev === "ready") { this.setMode("idle"); done(); continue; }
          if (msg.ev === "closed") {
            const reason = String(msg.reason ?? "closed");
            done(reason.startsWith("import:") ? new LinkUnavailableError(reason) : new Error(`mpremote: ${reason}`));
            this.finish(reason);
            continue;
          }
          this.handle(msg);
        }
      });
      proc.on("error", e => { done(new LinkUnavailableError(String(e.message))); this.finish(String(e.message)); });
      proc.on("exit", code => {
        const reason = stderr.trim().split(/\r?\n/).pop() || `exited with code ${code}`;
        done(code === 2 ? new LinkUnavailableError(reason) : new Error(`mpremote: ${reason}`));
        this.finish(reason);
      });
    });
    return this.started;
  }

  /** Runs an mpremote command line (without "connect <port>") on the open port. */
  args(args: string[], opts: { softReset?: boolean } = {}): Promise<ArgsResult> {
    return this.request({ op: "args", args, soft_reset: !!opts.softReset });
  }

  /**
   * Runs `code` in the board's globals (after a soft reset unless softReset is false),
   * streaming its output to onOutput. Resolves when it ends; with `repl`, the board
   * then waits in the REPL with the program's variables.
   */
  run(code: string, opts: { softReset?: boolean; repl?: boolean } = {}): Promise<RunResult> {
    return this.request({ op: "run", code, soft_reset: opts.softReset !== false, repl: !!opts.repl });
  }

  /** Friendly REPL: what the board prints arrives through onOutput; keys go with input(). */
  repl(banner = false): Promise<void> { return this.request({ op: "repl", banner }).then(() => undefined); }

  /** Leaves the REPL (back to idle). */
  raw(): Promise<void> { return this.request({ op: "raw" }).then(() => undefined); }

  /** Ctrl-C to a running program or the REPL, at once (not queued behind requests). */
  interrupt(): void { this.write({ op: "interrupt" }); }

  /** Keystrokes for the REPL or a running program. */
  input(text: string): void { this.write({ op: "input", data: Buffer.from(text, "utf8").toString("base64") }); }

  /** Releases the port. */
  async close(): Promise<void> {
    if (this.closed || !this.proc) { this.finish("closed"); return; }
    const exited = new Promise<void>(r => this.proc!.once("exit", () => r()));
    this.write({ op: "close" });
    const timer = setTimeout(() => this.kill("close timeout"), 3000);
    await exited;
    clearTimeout(timer);
  }

  private request<T>(msg: Record<string, unknown>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("mpremote: the board link is closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { op: String(msg.op), resolve, reject });
      this.write({ id, ...msg });
    });
  }

  private write(msg: Record<string, unknown>): void {
    try { this.proc?.stdin?.write(JSON.stringify(msg) + "\n"); } catch { /* reported by exit */ }
  }

  private handle(msg: any): void {
    if (msg.ev === "out") {
      const text = this.decoder.write(Buffer.from(String(msg.data), "base64"));
      if (text) for (const l of this.outputListeners) { try { l(text); } catch { /* ignore */ } }
      return;
    }
    if (msg.ev === "mode") { this.setMode(msg.mode); return; }
    if (typeof msg.id !== "number") return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (p.op === "args") p.resolve({ rc: msg.rc ?? 1, stdout: msg.stdout ?? "", stderr: msg.stderr ?? "" });
    // A run that raised resolves (rc 1, traceback in err); "stderr" means it could not run
    else if (p.op === "run" && !("stderr" in msg)) p.resolve({ rc: msg.rc ?? 1, err: msg.err ?? "" });
    else if (msg.rc === 0) p.resolve(undefined);
    else p.reject(new Error(String(msg.stderr || msg.err || "mpremote error").trim()));
  }

  private setMode(mode: LinkMode): void {
    if (mode === this._mode || this._mode === "closed") return;
    this._mode = mode;
    for (const l of this.modeListeners) { try { l(mode); } catch { /* ignore */ } }
  }

  private finish(reason: string): void {
    if (this._mode === "closed") return;
    this.setMode("closed");
    for (const p of this.pending.values()) p.reject(new Error(`mpremote: ${reason}`));
    this.pending.clear();
    for (const l of this.closeListeners) { try { l(reason); } catch { /* ignore */ } }
  }

  private kill(reason: string): void {
    try { this.proc?.kill(); } catch { /* already gone */ }
    this.finish(reason);
  }

  private listen<T>(list: T[], l: T): { dispose(): void } {
    list.push(l);
    return { dispose: () => { const i = list.indexOf(l); if (i >= 0) list.splice(i, 1); } };
  }
}
