// "Files" view: the project's files and the board's in one tree, each with a mark that
// says how it compares with the board (✓ same, ↑ to upload, ≠ different, ↓ only on the
// board), like Git's marks in the Explorer. It replaces the Board Files and Local Files
// views. The comparison logic is in fileStatus.ts (unit-tested).
import * as vscode from "vscode";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import { createHash } from "node:crypto";
import * as mp from "./mpremote";
import { createIgnoreMatcher, IgnoreMatcher } from "./sync";
import { getSyncRoot, rememberedBoardSha, rememberedBoardSize, toDevicePath, toLocalRelative } from "./mpremoteCommands";
import { BoardEntry, FileState, LastSynced, LocalEntry, STATE_LABELS, SyncSummary, TreeEntry, childrenOf, needsBoardHash, summarize } from "./fileStatus";
import { log } from "./logger";

/** What the commands that act on a file of this computer need from a row. */
export type LocalFileNode = Pick<FileNode, "kind" | "name" | "relPath" | "fsPath">;

/** A row of the view. It works with the commands of both old views: `path` is the board path, `fsPath`/`relPath` the local file. */
export interface FileNode {
  kind: "file" | "dir";
  name: string;
  /** Board path (absolute), e.g. /lib/util.py */
  path: string;
  /** Local path (absolute); the file may not exist on this computer. */
  fsPath: string;
  /** Path relative to the workspace folder (posix). */
  relPath: string;
  /** Path relative to the sync root and to rootPath on the board. */
  rel: string;
  state: FileState;
  onBoard: boolean;
  onLocal: boolean;
  /** The old Board Files flag: open the local copy instead of downloading. */
  isLocalOnly?: boolean;
  /** A row with a next step shown at the top of the view (see notices). */
  notice?: NoticeKind;
}

/** Rows shown above the files when something has to be set up first. */
export type NoticeKind = "selectPort" | "installMpremote" | "choosePython" | "uploadAll";
const NOTICES: Record<NoticeKind, { label: string; description: string; tooltip: string; icon: string; color?: string; command: string }> = {
  installMpremote: { label: "Install mpremote", description: "needed to talk to the board", tooltip: "mpremote was not found in the Python in use. Click to install it with pip.", icon: "warning", color: "list.warningForeground", command: "mpyWorkbench.installMpremote" },
  choosePython: { label: "Choose Python", description: "one that has mpremote", tooltip: "Pick another Python interpreter", icon: "symbol-namespace", command: "mpyWorkbench.selectPython" },
  selectPort: { label: "Select port", description: "to compare with the board", tooltip: "Choose the board's serial port", icon: "plug", command: "mpyWorkbench.pickPort" },
  uploadAll: { label: "Upload all files", description: "the board is empty", tooltip: "Copy this project to the board", icon: "cloud-upload", command: "mpyWorkbench.syncBaseline" },
};

/** Never shown (like the Explorer's defaults). */
const HIDDEN = new Set([".git", ".mpy-workbench", "node_modules", "__pycache__", ".vscode", ".idea", ".DS_Store"]);
/** Local files larger than this are compared by size only (hashing them on each change costs). */
const MAX_HASH_BYTES = 4 * 1024 * 1024;
export const FILES_SCHEME = "mpywb-file";

export interface FilesTreeDeps {
  /** Runs a board operation in the extension's queue (never two at once on the port). */
  runBoard<T>(fn: () => Promise<T>): Promise<T>;
}

export class FilesTree implements vscode.TreeDataProvider<FileNode>, vscode.FileDecorationProvider {
  private readonly changed = new vscode.EventEmitter<FileNode | undefined | void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly decorationsChanged = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.decorationsChanged.event;

  private readonly connected = new vscode.EventEmitter<SyncSummary>();
  /**
   * Fired after the board is read for the first time since a port was chosen (or since
   * it could not be read): what changed while it was away. Paths are relative (rel).
   */
  readonly onConnected = this.connected.event;
  /** The next successful board read is a (re)connection. */
  private connectPending = true;

  /** Set by extension.ts: a line at the top of the view (board state). */
  onRootStatus?: (message: string | undefined) => void;

  private local = new Map<string, LocalEntry>();
  private localRead = false;
  private localScan: Promise<void> | undefined;
  private localTimer: NodeJS.Timeout | undefined;
  private hashCache = new Map<string, { mtime: number; size: number; sha: string }>();
  private matcher: IgnoreMatcher = () => false;

  /** Board files by rel path; undefined while the board was never read. */
  private board: Map<string, BoardEntry> | undefined;
  private boardStale = true;
  private boardScan: Promise<void> | undefined;
  private verify = new Set<string>();
  private verifyTimer: NodeJS.Timeout | undefined;

  /** State of every row shown, for the marks. */
  private states = new Map<string, FileState>();

  constructor(private readonly deps: FilesTreeDeps) {}

  // ---- Interface the extension already used with Board Files ----

  /** Shows the view again; files on this computer are read again. */
  refreshTree(): void { this.scheduleLocalScan(0); }
  /** The next refresh reads the board again. */
  clearCache(): void { this.boardStale = true; }
  enableRawListForNext(): void { this.boardStale = true; }
  /** Board path and local path of a rel path (for uploading what onConnected reports). */
  locate(rel: string): { devicePath: string; localPath: string } | undefined {
    const ws = vscode.workspace.workspaceFolders?.[0];
    const root = ws ? safeSyncRoot(ws) : undefined;
    if (!root) return undefined;
    return { devicePath: toDevicePath(rel, boardRoot()), localPath: path.join(root, ...rel.split("/")) };
  }

  /** Reads the computer and the board again now (the Refresh button). */
  refreshAll(): void {
    this.boardStale = true;
    this.connectPending = true;
    this.scheduleLocalScan(0);
  }

  /** A file or folder now exists on the board (uploaded, created, downloaded). */
  addNode(devicePath: string, isDir: boolean): void {
    const rel = this.relOf(devicePath);
    if (rel === undefined || !this.board) { this.fire(); return; }
    this.addParents(rel);
    if (isDir) this.board.set(rel, { isDir: true, size: 0 });
    else {
      const known = this.board.get(rel);
      const local = this.local.get(rel);
      // A hash remembered just now (after the upload) settles it; otherwise ask the board
      if (!(known?.sha && local?.sha && known.sha === local.sha)) {
        this.board.set(rel, { isDir: false, size: local?.size ?? known?.size ?? 0, sha: known?.sha });
        this.verify.add(devicePath);
        this.scheduleVerify();
      }
    }
    this.fire();
  }

  /** A board file or folder is gone. */
  removeNode(devicePath: string): void {
    const rel = this.relOf(devicePath);
    if (rel !== undefined && this.board) {
      for (const k of [...this.board.keys()]) if (k === rel || k.startsWith(rel + "/")) this.board.delete(k);
    }
    this.fire();
  }

  /** A board folder was emptied. */
  resetDir(devicePath: string): void {
    const rel = this.relOf(devicePath);
    if (this.board) {
      for (const k of [...this.board.keys()]) if (rel === "" || k.startsWith(rel + "/")) this.board.delete(k);
    }
    this.fire();
  }

  /** The board copy of `devicePath` has this hash (an upload just finished). */
  boardHas(devicePath: string, sha256: string): void {
    const rel = this.relOf(devicePath);
    if (rel === undefined || !this.board) return;
    this.addParents(rel);
    this.board.set(rel, { isDir: false, size: this.local.get(rel)?.size ?? 0, sha: sha256 });
    this.verify.delete(devicePath);
    this.fire();
  }

  // ---- TreeDataProvider ----

  async getChildren(element?: FileNode): Promise<FileNode[]> {
    if (!element) {
      if (!this.localRead) await this.scanLocal();
      if (this.boardStale) void this.scanBoard();
    }
    const ws = vscode.workspace.workspaceFolders?.[0];
    const syncRoot = ws ? safeSyncRoot(ws) : undefined;
    const rootPath = boardRoot();
    const entries = childrenOf(element?.rel ?? "", this.local, this.board, (rel, isDir) => this.matcher(rel, isDir),
      rel => this.uploadedSha(toDevicePath(rel, rootPath)));
    const nodes = entries.map(e => this.toNode(e, ws, syncRoot, rootPath));
    // Button-like rows at the top for what has to be set up first
    if (!element) {
      const kinds: NoticeKind[] = [];
      if (this.setup.mpremoteReady === false) kinds.push("installMpremote", "choosePython");
      if (!selectedPort()) kinds.push("selectPort");
      if (selectedPort() && this.board && this.board.size === 0 && this.local.size > 0) kinds.push("uploadAll");
      nodes.unshift(...kinds.map(k => ({ kind: "file" as const, name: NOTICES[k].label, path: "", fsPath: "", relPath: "", rel: "", state: "unknown" as FileState, onBoard: false, onLocal: false, notice: k })));
    }
    return nodes;
  }

  getParent(element: FileNode): FileNode | undefined {
    const parent = path.posix.dirname(element.rel);
    if (!parent || parent === ".") return undefined;
    const ws = vscode.workspace.workspaceFolders?.[0];
    const rootPath = boardRoot();
    return this.toNode({ rel: parent, name: path.posix.basename(parent), isDir: true, state: this.states.get(parent) ?? "synced" },
      ws, ws ? safeSyncRoot(ws) : undefined, rootPath);
  }

  getTreeItem(node: FileNode): vscode.TreeItem {
    if (node.notice) {
      const n = NOTICES[node.notice];
      const row = new vscode.TreeItem(n.label, vscode.TreeItemCollapsibleState.None);
      row.id = `mpywb-notice-${node.notice}`;
      row.iconPath = new vscode.ThemeIcon(n.icon, n.color ? new vscode.ThemeColor(n.color) : undefined);
      row.description = n.description;
      row.tooltip = n.tooltip;
      row.contextValue = "notice";
      row.command = { command: n.command, title: n.label };
      return row;
    }
    const item = new vscode.TreeItem(node.name, node.kind === "dir" ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    item.id = node.rel;
    item.resourceUri = vscode.Uri.from({ scheme: FILES_SCHEME, path: "/" + node.rel });
    // File-type icons from the icon theme (picked by the name in resourceUri)
    item.iconPath = node.kind === "dir" ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
    item.contextValue = [node.kind, node.state, node.onLocal ? "local" : "", node.onBoard ? "board" : ""].filter(Boolean).join(" ");
    // The state's words come from the mark (FileDecoration tooltip): VS Code adds them to the hover
    item.tooltip = `${node.relPath || node.name}${node.onBoard ? `\nBoard: ${node.path}` : ""}`;
    if (node.kind === "file") {
      item.command = node.onLocal
        ? { command: "vscode.open", title: "Open", arguments: [vscode.Uri.file(node.fsPath)] }
        : { command: "mpyWorkbench.openFile", title: "Open from board", arguments: [node] };
    }
    return item;
  }

  // ---- FileDecorationProvider (the marks) ----

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== FILES_SCHEME) return undefined;
    const state = this.states.get(uri.path.replace(/^\//, ""));
    if (!state) return undefined;
    const isDir = this.isDirRel(uri.path.replace(/^\//, ""));
    const label = STATE_LABELS[state];
    const color = COLORS[state];
    // Folders only take the color: a badge on every folder is noise
    return {
      badge: isDir ? undefined : label.badge,
      tooltip: label.tooltip,
      color: color ? new vscode.ThemeColor(color) : undefined,
    };
  }

  // ---- Reading the computer ----

  private scheduleLocalScan(ms = 250): void {
    if (this.localTimer) clearTimeout(this.localTimer);
    this.localTimer = setTimeout(() => {
      this.localTimer = undefined;
      void this.scanLocal().then(() => {
        if (this.boardStale) void this.scanBoard();
        this.fire();
      });
    }, ms);
  }

  /** Files changed on disk: call for any change under the sync root. */
  localChanged(): void { this.scheduleLocalScan(); }

  private scanLocal(): Promise<void> {
    if (this.localScan) return this.localScan;
    this.localScan = (async () => {
      const ws = vscode.workspace.workspaceFolders?.[0];
      const next = new Map<string, LocalEntry>();
      if (ws) {
        const root = safeSyncRoot(ws);
        try { this.matcher = await createIgnoreMatcher(ws.uri.fsPath); } catch { this.matcher = () => false; }
        if (root) await this.walk(root, "", next, false);
      }
      this.local = next;
      this.localRead = true;
    })().finally(() => { this.localScan = undefined; });
    return this.localScan;
  }

  private async walk(dir: string, relBase: string, out: Map<string, LocalEntry>, parentIgnored: boolean): Promise<void> {
    let entries: import("node:fs").Dirent[];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (HIDDEN.has(e.name)) continue;
      const abs = path.join(dir, e.name);
      const rel = relBase ? `${relBase}/${e.name}` : e.name;
      let isDir = e.isDirectory();
      if (e.isSymbolicLink()) {
        try { isDir = (await fs.stat(abs)).isDirectory(); } catch { continue; }
      } else if (!isDir && !e.isFile()) continue;
      const ignored = parentIgnored || this.matcher(rel, isDir);
      if (isDir) {
        out.set(rel, { isDir: true, size: 0, ignored });
        await this.walk(abs, rel, out, ignored);
        continue;
      }
      try {
        const st = await fs.stat(abs);
        out.set(rel, { isDir: false, size: st.size, ignored, sha: ignored ? undefined : await this.hashOf(abs, st.mtimeMs, st.size) });
      } catch { /* vanished */ }
    }
  }

  private async hashOf(abs: string, mtime: number, size: number): Promise<string | undefined> {
    const cached = this.hashCache.get(abs);
    if (cached && cached.mtime === mtime && cached.size === size) return cached.sha;
    if (size > MAX_HASH_BYTES) return undefined;
    try {
      const sha = createHash("sha256").update(await fs.readFile(abs)).digest("hex");
      this.hashCache.set(abs, { mtime, size, sha });
      return sha;
    } catch {
      return undefined;
    }
  }

  // ---- Reading the board ----

  private scanBoard(): Promise<void> {
    if (this.boardScan) return this.boardScan;
    const port = selectedPort();
    if (!port) {
      this.board = undefined;
      this.boardStale = true;
      this.setMessage(undefined); // the "Select port" row says it
      return Promise.resolve();
    }
    this.boardStale = false;
    if (!this.board) this.setMessage(`Reading files from ${port}…`);
    const started = Date.now();
    this.boardScan = (async () => {
      try {
        const rootPath = boardRoot();
        const found = await this.deps.runBoard(async () => {
          const walked = await mp.boardWalk(rootPath);
          const board = new Map<string, BoardEntry>();
          for (const [p, e] of walked) {
            const rel = toLocalRelative(p, rootPath);
            if (rel) board.set(rel, e);
          }
          // Hash only the files whose state depends on it: on both sides with the same size,
          // and not still the size they had at the last sync (opening a file on the board's
          // flash costs ~25 ms)
          const both = [...board].filter(([rel, e]) => needsBoardHash(this.local.get(rel), e, this.uploadedSha(toDevicePath(rel, rootPath)))).map(([rel]) => rel);
          if (both.length > 0) {
            const hashes = await mp.boardHashes(both.map(rel => toDevicePath(rel, rootPath)));
            for (const rel of both) {
              const h = hashes.get(toDevicePath(rel, rootPath));
              if (typeof h === "string") board.get(rel)!.sha = h;
            }
          }
          return board;
        });
        this.board = found;
        if (this.connectPending) {
          this.connectPending = false;
          const rootPath = boardRoot();
          this.connected.fire(summarize(this.local, found, rel => this.uploadedSha(toDevicePath(rel, rootPath)), (rel, isDir) => this.matcher(rel, isDir)));
        }
        this.setMessage(found.size === 0 && this.local.size === 0 ? "No files here or on the board." : undefined);
        log.debug(`Files view: read ${found.size} board entries in ${Date.now() - started} ms`);
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        log.warn("Files view: could not read the board:", msg);
        this.boardStale = true;
        this.connectPending = true;
        this.setMessage(/busy/i.test(msg)
          ? "A program is running on the board, so the marks may be out of date. Stop it, then Refresh."
          : `Can't read the board on ${port}. Check that it is plugged in, then Refresh.`);
      }
      this.fire();
    })().finally(() => { this.boardScan = undefined; });
    return this.boardScan;
  }

  private scheduleVerify(): void {
    if (this.verifyTimer) clearTimeout(this.verifyTimer);
    this.verifyTimer = setTimeout(() => {
      this.verifyTimer = undefined;
      const paths = [...this.verify];
      this.verify.clear();
      if (paths.length === 0 || !this.board) return;
      void this.deps.runBoard(() => mp.boardHashes(paths)).then(hashes => {
        for (const p of paths) {
          const rel = this.relOf(p);
          if (rel === undefined || !this.board) continue;
          const h = hashes.get(p);
          if (h === null) this.board.delete(rel);
          else if (typeof h === "string") {
            const prev = this.board.get(rel);
            this.board.set(rel, { isDir: false, size: this.local.get(rel)?.sha === h ? this.local.get(rel)!.size : prev?.size ?? 0, sha: h });
          }
        }
        this.fire();
      }, () => { /* busy or unplugged: the marks stay as they are */ });
    }, 400);
  }

  // ---- Helpers ----

  private toNode(e: Pick<TreeEntry, "rel" | "name" | "isDir" | "state"> & Partial<TreeEntry>, ws: vscode.WorkspaceFolder | undefined, syncRoot: string | undefined, rootPath: string): FileNode {
    this.states.set(e.rel, e.state);
    const fsPath = syncRoot ? path.join(syncRoot, ...e.rel.split("/")) : "";
    const onLocal = !!e.local;
    return {
      kind: e.isDir ? "dir" : "file",
      name: e.name,
      path: toDevicePath(e.rel, rootPath),
      fsPath,
      relPath: ws && fsPath ? path.relative(ws.uri.fsPath, fsPath).split(path.sep).join("/") : e.rel,
      rel: e.rel,
      state: e.state,
      onBoard: !!e.board,
      onLocal,
      isLocalOnly: onLocal && !e.board,
    };
  }

  private isDirRel(rel: string): boolean {
    return !!(this.local.get(rel)?.isDir || this.board?.get(rel)?.isDir
      || [...this.local.keys()].some(k => k.startsWith(rel + "/")));
  }

  private addParents(rel: string): void {
    if (!this.board) return;
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) {
      const p = parts.slice(0, i).join("/");
      if (!this.board.has(p)) this.board.set(p, { isDir: true, size: 0 });
    }
  }

  private relOf(devicePath: string): string | undefined {
    const rel = toLocalRelative(devicePath, boardRoot());
    return rel || (devicePath === boardRoot() ? "" : undefined);
  }

  private uploadedSha(devicePath: string): LastSynced {
    const sha = rememberedBoardSha(devicePath);
    return sha ? [sha, rememberedBoardSize(devicePath) ?? -1] : undefined;
  }

  /** Redraws the marks (the shared record changed). */
  refreshMarks(): void {
    this.fire();
  }

  private setMessage(message: string | undefined): void {
    this.onRootStatus?.(message);
  }

  private setup: { mpremoteReady?: boolean } = {};
  /** What is set up (from the extension): decides which notice rows are shown. */
  setSetupState(state: { mpremoteReady: boolean }): void {
    if (state.mpremoteReady === this.setup.mpremoteReady) return;
    this.setup = state;
    this.changed.fire();
  }

  private fire(): void {
    this.changed.fire();
    this.decorationsChanged.fire(undefined);
  }
}

const COLORS: Partial<Record<FileState, string>> = {
  modified: "gitDecoration.modifiedResourceForeground",
  boardChanged: "gitDecoration.stageModifiedResourceForeground",
  bothChanged: "gitDecoration.conflictingResourceForeground",
  localOnly: "gitDecoration.untrackedResourceForeground",
  deletedOnBoard: "gitDecoration.untrackedResourceForeground",
  differs: "gitDecoration.conflictingResourceForeground",
  boardOnly: "gitDecoration.ignoredResourceForeground",
  deletedHere: "gitDecoration.deletedResourceForeground",
  ignored: "gitDecoration.ignoredResourceForeground",
};

function selectedPort(): string | undefined {
  const c = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.connect", "auto");
  if (!c || c === "auto") return undefined;
  return c.replace(/^serial:\/\/?/, "");
}

function boardRoot(): string {
  return vscode.workspace.getConfiguration().get<string>("mpyWorkbench.rootPath", "/") || "/";
}

function safeSyncRoot(ws: vscode.WorkspaceFolder): string | undefined {
  try { return getSyncRoot(ws); } catch { return undefined; }
}
