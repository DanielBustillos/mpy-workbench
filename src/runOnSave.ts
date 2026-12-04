// Run on save (like nodemon): saving stops the program, uploads what changed and runs
// the program again. No vscode import, so the order of the steps is unit-tested.

export interface RunOnSaveSteps<T> {
  /** Stops the running program, if any, so the uploads get the board. */
  stop(): Promise<void>;
  /** Uploads the saved files; returns the ones that failed. */
  upload(items: T[]): Promise<T[]>;
  /** Runs the program again (the file last started with Run file). */
  run(): Promise<void>;
  /** Whether there is a program to run again. */
  hasTarget(): boolean;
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

  /** Resolves when these saves were uploaded (and the program started again). */
  saved(items: T[]): Promise<void> {
    this.waiting.push(...items);
    if (!this.running) {
      this.running = this.loop().finally(() => { this.running = undefined; });
    }
    return this.running;
  }

  private async loop(): Promise<void> {
    while (this.waiting.length > 0) {
      const items = this.waiting;
      this.waiting = [];
      const rerun = this.steps.hasTarget();
      if (rerun) await this.steps.stop();
      const failed = await this.steps.upload(items);
      // A failed upload would run old code: leave the board stopped instead
      if (rerun && failed.length === 0 && this.waiting.length === 0) await this.steps.run();
    }
  }
}
