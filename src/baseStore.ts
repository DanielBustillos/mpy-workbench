// The exact bytes last put on the board for each large file (no vscode import, so it is
// unit-tested). Delta uploads use them as the base: only what changed is sent.
//
// Kept in memory and, when a folder is given, on disk too (VS Code's storage folder for
// the workspace), so the first save after restarting VS Code also sends only the change.
// A stale copy is harmless: the board checks the hash of its file against the base
// before applying a change, and the whole file is sent when they differ.
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";

/** Disk space for stored copies; the least recently used ones go first. */
export const MAX_STORE_BYTES = 20 * 1024 * 1024;

interface IndexEntry { file: string; size: number; used: number }

export class BaseStore {
  private readonly memory = new Map<string, Buffer>();
  private index: Record<string, IndexEntry> | undefined;
  /** Disk writes run one after another, so the index file is never written twice at once. */
  private queue: Promise<void> = Promise.resolve();

  constructor(private dir: string | undefined = undefined, private readonly maxBytes = MAX_STORE_BYTES, private readonly now: () => number = Date.now) {}

  /** Where copies are kept on disk; undefined keeps them in memory only. */
  setDir(dir: string | undefined): void {
    this.dir = dir;
    this.index = undefined;
  }

  /** Waits for pending disk writes (tests, and before reading the index). */
  flush(): Promise<void> {
    return this.queue;
  }

  async get(devicePath: string): Promise<Buffer | undefined> {
    const inMemory = this.memory.get(devicePath);
    if (inMemory || !this.dir) return inMemory;
    await this.flush();
    const entry = (await this.loadIndex())[devicePath];
    if (!entry) return undefined;
    try {
      const data = await fs.promises.readFile(path.join(this.dir, entry.file));
      if (data.length !== entry.size) return undefined;
      this.memory.set(devicePath, data);
      return data;
    } catch {
      return undefined;
    }
  }

  set(devicePath: string, data: Buffer): Promise<void> {
    this.memory.set(devicePath, data);
    return this.enqueue(async (dir, index) => {
      const file = createHash("sha256").update(devicePath).digest("hex").slice(0, 32) + ".bin";
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(path.join(dir, file), data);
      index[devicePath] = { file, size: data.length, used: this.now() };
      // Over the limit: drop the least recently uploaded copies
      let total = Object.values(index).reduce((n, e) => n + e.size, 0);
      for (const [key, e] of Object.entries(index).sort((a, b) => a[1].used - b[1].used)) {
        if (total <= this.maxBytes || key === devicePath) continue;
        await fs.promises.rm(path.join(dir, e.file), { force: true });
        delete index[key];
        this.memory.delete(key);
        total -= e.size;
      }
    });
  }

  /** Forgets one board path and anything under it, or everything without a path. */
  delete(devicePath?: string): Promise<void> {
    const under = (k: string) => devicePath === undefined || k === devicePath || k.startsWith(devicePath.replace(/\/$/, "") + "/");
    for (const k of [...this.memory.keys()]) if (under(k)) this.memory.delete(k);
    return this.enqueue(async (dir, index) => {
      for (const [k, e] of Object.entries(index)) {
        if (!under(k)) continue;
        await fs.promises.rm(path.join(dir, e.file), { force: true });
        delete index[k];
      }
    });
  }

  private enqueue(work: (dir: string, index: Record<string, IndexEntry>) => Promise<void>): Promise<void> {
    const dir = this.dir;
    if (!dir) return Promise.resolve();
    const run = async () => {
      try {
        const index = await this.loadIndex();
        await work(dir, index);
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.writeFile(path.join(dir, "index.json"), JSON.stringify(index));
      } catch {
        // Disk trouble only costs speed: the next save sends the whole file
      }
    };
    this.queue = this.queue.then(run);
    return this.queue;
  }

  private async loadIndex(): Promise<Record<string, IndexEntry>> {
    if (this.index) return this.index;
    let index: Record<string, IndexEntry> = {};
    if (this.dir) {
      try { index = JSON.parse(await fs.promises.readFile(path.join(this.dir, "index.json"), "utf8")); } catch { /* none yet */ }
    }
    this.index = index;
    return index;
  }
}
