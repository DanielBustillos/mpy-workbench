/**
 * Files whose upload to the board failed (e.g. auto-sync on save while a program
 * holds the serial port) and still have to be uploaded (#26).
 *
 * Keyed by the board path, so saving the same file twice keeps one entry with the
 * latest local path. The list is persisted through the `store` callbacks (the
 * extension uses workspaceState) so it survives a VS Code reload.
 *
 * This module has no dependency on `vscode` so it can be unit-tested with Node.
 */
export interface PendingUpload {
  /** Absolute local path to upload from. */
  localPath: string;
  /** Destination path on the board. */
  devicePath: string;
  /** Path relative to the sync root, for messages. */
  rel: string;
}

export interface PendingStore {
  load(): PendingUpload[] | undefined;
  save(items: PendingUpload[]): void | PromiseLike<void>;
}

export interface FlushResult {
  uploaded: string[];
  failed: { rel: string; error: string }[];
}

export class PendingUploads {
  private items = new Map<string, PendingUpload>();
  private listeners: Array<() => void> = [];
  private flushing = false;

  constructor(private readonly store?: PendingStore) {
    for (const item of store?.load() ?? []) {
      if (item && item.devicePath && item.localPath) this.items.set(item.devicePath, item);
    }
  }

  get size(): number {
    return this.items.size;
  }

  list(): PendingUpload[] {
    return [...this.items.values()].sort((a, b) => a.rel.localeCompare(b.rel));
  }

  has(devicePath: string): boolean {
    return this.items.has(devicePath);
  }

  add(item: PendingUpload): void {
    this.items.set(item.devicePath, item);
    this.changed();
  }

  /** Forget a file, e.g. after it was uploaded some other way. */
  remove(devicePath: string): void {
    if (this.items.delete(devicePath)) this.changed();
  }

  clear(): void {
    if (this.items.size === 0) return;
    this.items.clear();
    this.changed();
  }

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.push(listener);
    return { dispose: () => { this.listeners = this.listeners.filter(l => l !== listener); } };
  }

  /**
   * Upload every pending file with `upload`, in path order. Files that upload are
   * removed from the list; files that fail stay pending. Concurrent calls do not
   * overlap: a call made while a flush is running returns an empty result.
   */
  async flush(upload: (item: PendingUpload) => Promise<void>): Promise<FlushResult> {
    const result: FlushResult = { uploaded: [], failed: [] };
    if (this.flushing || this.items.size === 0) return result;
    this.flushing = true;
    try {
      for (const item of this.list()) {
        try {
          await upload(item);
          // Only drop it if it was not re-queued with a newer local path meanwhile
          if (this.items.get(item.devicePath) === item) this.items.delete(item.devicePath);
          result.uploaded.push(item.rel);
        } catch (err: any) {
          result.failed.push({ rel: item.rel, error: String(err?.message ?? err) });
        }
      }
    } finally {
      this.flushing = false;
      if (result.uploaded.length > 0) this.changed();
    }
    return result;
  }

  private changed(): void {
    void this.store?.save(this.list());
    for (const l of this.listeners) {
      try { l(); } catch { /* ignore listener errors */ }
    }
  }
}
