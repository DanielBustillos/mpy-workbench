// Saving while a program started with Run file is running restarts it (like nodemon):
// stop the program, upload what changed, run it again. Saves while nothing runs are
// just uploaded. No vscode import, so the order of the steps is unit-tested.

export interface RunOnSaveSteps<T> {
  /** Stops the running program, if any, so the uploads get the board. */
  stop(): Promise<void>;
  /** Uploads the saved files; returns the ones that failed. */
  upload(items: T[]): Promise<T[]>;
  /** Runs the program again (the file last started with Run file). */
  run(): Promise<void>;
  /** Whether the program started with Run file is running now. */
  isRunning(): boolean;
}

/**
 * Coordinates save → stop → upload → run. Saves that arrive while a cycle is in
 * progress are uploaded right after it, followed by one more run, so the board always
 * ends up running the latest saved code.
 */
export class RunOnSave<T> {
  private running: Promise<void> | undefined;
  private waiting: T[] = [];

  constructor(private readonly steps: RunOnSaveSteps<T>) {}

  /** A cycle is in progress: later saves must go through saved() too, to keep the order. */
  get busy(): boolean { return !!this.running; }

  /** Resolves when these saves were uploaded (and the program started again). */
  saved(items: T[]): Promise<void> {
    this.waiting.push(...items);
    if (!this.running) {
      this.running = this.loop().finally(() => { this.running = undefined; });
    }
    return this.running;
  }

  private async loop(): Promise<void> {
    // Set once the program was stopped for these saves: it runs again after the last upload
    let rerun = false;
    let failedAny = false;
    while (this.waiting.length > 0) {
      const items = this.waiting;
      this.waiting = [];
      if (this.steps.isRunning()) {
        rerun = true;
        await this.steps.stop();
      }
      const failed = await this.steps.upload(items);
      if (failed.length > 0) failedAny = true;
      if (rerun && this.waiting.length === 0) {
        rerun = false;
        // A failed upload would run old code: leave the board stopped instead
        if (!failedAny) await this.steps.run();
      }
    }
  }
}
