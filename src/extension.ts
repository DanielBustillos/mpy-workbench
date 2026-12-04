
import * as vscode from "vscode";
import { FilesTree, FileNode } from "./filesView";
import { SyncSummary, planOnConnect } from "./fileStatus";
import { ActionsTree } from "./actions";
import { SyncTree } from "./syncView";
import { LocalFileNode } from "./localFilesView";
import { Esp32Node } from "./types";
import * as mp from "./mpremote";
import { refreshFileTreeCache, debugTreeParsing, debugFilesystemStatus, runMpremote } from "./mpremote";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import { buildManifest, diffManifests, saveManifest, loadManifest, defaultIgnorePatterns, createIgnoreMatcher, createEmptyManifest, Manifest, entryKind, isSymlink } from "./sync";
import { Esp32DecorationProvider } from "./decorations";
import { listDirPyRaw } from "./pyraw";
import {
  disconnectReplTerminal,
  restartReplInExistingTerminal,
  serialSendCtrlC,
  stop,
  softReset,
  runActiveFile,
  getReplTerminal,
  isReplOpen,
  closeReplTerminal,
  openReplTerminal,
  toLocalRelative,
  toDevicePath,
  getSyncRoot,
  autoStopIfEnabled,
  abortRunFileTerminal,
  clearRunFileTerminalIf,
  rememberBoardSha,
  forgetBoardSha,
  knowsBoardFile,
  getLastRunFile,
  rerunLastFile,
  onBoardShaRemembered,
  setBoardShaStore
} from "./mpremoteCommands";
import { RunOnSave } from "./runOnSave";
import { clearPythonCache, checkMpremoteAvailability, choosePythonInterpreter, describePython } from "./pythonInterpreter";
import { log } from "./logger";
import { initBoardTerminal } from "./boardTerminal";
import { syncRelative } from "./syncRoot";
import { PendingUploads, PendingUpload } from "./pendingUploads";
import { SyncIndicator, shortError, uploadFailureMessage } from "./syncIndicator";
import { needsDownload, needsUpload } from "./batchTransfer";
import { MIN_COMPRESS_BYTES } from "./compressedUpload";
import { createHash } from "node:crypto";

export function activate(context: vscode.ExtensionContext) {
  // Check if mpremote is available
  checkMpremoteAvailability().catch(() => {});
  // Copies of the large files last uploaded, kept per workspace so that after a
  // restart a save still sends only what changed
  mp.setBoardContentStore(path.join((context.storageUri ?? context.globalStorageUri).fsPath, "board-content"));
  // One terminal for Run file and the REPL, fed by the board link
  initBoardTerminal(context);
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
    // Another port, or the link turned off: release the port held now
    if (e.affectsConfiguration("mpyWorkbench.connect") || e.affectsConfiguration("mpyWorkbench.boardLink")) void mp.closeBoardLink();
  }));
  // Helper to get workspace folder or throw error
  function getWorkspaceFolder(): vscode.WorkspaceFolder {
    const ws = vscode.workspace.workspaceFolders?.[0];
    if (!ws) throw new Error("No workspace folder open");
    return ws;
  }

  // Helper to get default ignore patterns as Set for compatibility
  function getDefaultIgnoreSet(): Set<string> {
    return new Set(defaultIgnorePatterns());
  }

  // Helper to validate if the local folder is initialized
  async function isLocalSyncInitialized(): Promise<boolean> {
    try {
      const ws = getWorkspaceFolder();
  const manifestPath = path.join(ws.uri.fsPath, MPY_WORKBENCH_DIR, MPY_MANIFEST_FILE);
      await fs.access(manifestPath);
      return true;
    } catch {
      return false;
    }
  }
  
  /** Creates .mpy-workbench (ignore file and an empty manifest) for this workspace. */
  async function initializeWorkspaceFiles(ws: vscode.WorkspaceFolder): Promise<void> {
    await ensureMpyWorkbenchDir(ws.uri.fsPath);
    await ensureWorkbenchIgnoreFile(ws.uri.fsPath);
    const emptyManifest = createEmptyManifest(getSyncRoot(ws));
    const manifestPath = path.join(ws.uri.fsPath, MPY_WORKBENCH_DIR, MPY_MANIFEST_FILE);
    await saveManifest(manifestPath, emptyManifest);
    vscode.window.showInformationMessage("Workspace initialized for MPY Workbench.");
    await refreshAutoSyncStatus();
    syncTree.refreshTree();
  }

  /**
   * True when the workspace is initialized. Otherwise offers to initialize it right
   * away (instead of telling the user to run another command) and returns whether it was.
   */
  async function ensureInitializedOrAsk(ws: vscode.WorkspaceFolder): Promise<boolean> {
    if (await isLocalSyncInitialized()) return true;
    const init = "Initialize Workspace";
    const choice = await vscode.window.showWarningMessage(
      "This folder is not set up for MPY Workbench yet. Initialize it now?",
      { modal: true, detail: "Creates a .mpy-workbench folder that keeps the sync state and ignore rules." },
      init
    );
    if (choice !== init) return false;
    try {
      await initializeWorkspaceFiles(ws);
      void updateSetupContext();
      return true;
    } catch (e: any) {
      vscode.window.showErrorMessage(e?.message || "Failed to initialize workspace");
      return false;
    }
  }

  // Helper for delays in retry logic
  const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

  // Workspace-level config and manifest stored in .mpy-workbench/
  const MPY_WORKBENCH_DIR = '.mpy-workbench';
  const MPY_CONFIG_FILE = 'config.json';
  const MPY_MANIFEST_FILE = 'esp32sync.json';

  async function ensureMpyWorkbenchDir(wsPath: string) {
    try {
      await fs.mkdir(path.join(wsPath, MPY_WORKBENCH_DIR), { recursive: true });
    } catch { /* ignore */ }
  }

  async function ensureWorkbenchIgnoreFile(wsPath: string) {
    try {
      await ensureMpyWorkbenchDir(wsPath);
      const p = path.join(wsPath, MPY_WORKBENCH_DIR, '.mpyignore');
      await fs.access(p);
    } catch {
      const content = buildDefaultMpyIgnoreContent();
      try { await fs.writeFile(path.join(wsPath, MPY_WORKBENCH_DIR, '.mpyignore'), content, 'utf8'); } catch {}
    }
  }

  function buildDefaultMpyIgnoreContent(): string {
    return [
      '# .mpyignore — default rules (similar to .gitignore). Adjust according to your project.',
      '# Paths are relative to the workspace root.',
      '',
      '# VCS',
      '.git/',
      '.svn/',
      '.hg/',
      '',
      '# IDE/Editor',
      '.vscode/',
      '.idea/',
      '.vs/',
      '',
      '# SO',
      '.DS_Store',
      'Thumbs.db',
      '',
      '# Node/JS',
      'node_modules/',
      'dist/',
      'out/',
      'build/',
      '.cache/',
      'coverage/',
      '.next/',
      '.nuxt/',
      '.svelte-kit/',
      '.turbo/',
      '.parcel-cache/',
      '*.log',
      'npm-debug.log*',
      'yarn-debug.log*',
      'yarn-error.log*',
      'pnpm-debug.log*',
      '',
      '# Python',
      '__pycache__/',
      '*.py[cod]',
      '*.pyo',
      '*.pyd',
      '.venv/',
      'venv/',
      '.env',
      '.env.*',
      '.mypy_cache/',
      '.pytest_cache/',
      '.coverage',
      'coverage.xml',
      '*.egg-info/',
      '.tox/',
      '',
      '# Otros',
      '*.swp',
      '*.swo',
      '',
      '# MPY Workbench',
      '.mpy-workbench/',
      '/.mpy-workbench',
      ''
    ].join('\n');
  }


  async function readWorkspaceConfig(wsPath: string): Promise<any> {
    try {
      const p = path.join(wsPath, MPY_WORKBENCH_DIR, MPY_CONFIG_FILE);
      const txt = await fs.readFile(p, 'utf8');
      return JSON.parse(txt);
    } catch {
      return {};
    }
  }

  async function writeWorkspaceConfig(wsPath: string, obj: any) {
    try {
      await ensureMpyWorkbenchDir(wsPath);
      const p = path.join(wsPath, MPY_WORKBENCH_DIR, MPY_CONFIG_FILE);
      await fs.writeFile(p, JSON.stringify(obj, null, 2), 'utf8');
    } catch (e) {
      log.error('Failed to write .mpy-workbench config', e);
    }
  }

  // Returns true if autosync should run for this workspace (per-workspace override file wins, otherwise global setting)
  async function workspaceAutoSyncEnabled(wsPath: string): Promise<boolean> {
    const cfg = await readWorkspaceConfig(wsPath);
    if (typeof cfg.autoSyncOnSave === 'boolean') return cfg.autoSyncOnSave;
    return vscode.workspace.getConfiguration().get<boolean>('mpyWorkbench.autoSyncOnSave', false);
  }

  // Context key for welcome UI when no port is selected
  const updatePortContext = () => {
    const v = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.connect", "auto");
    const has = !!v && v !== "auto";
    vscode.commands.executeCommand('setContext', 'mpyWorkbench.hasPort', has);
  };
  // No port is selected at startup (the board may be on another port now). Only
  // write the setting when it holds a port, and set the context once it is written.
  const savedPort = vscode.workspace.getConfiguration().inspect<string>("mpyWorkbench.connect")?.globalValue;
  if (savedPort !== undefined && savedPort !== "auto") {
    void Promise.resolve(vscode.workspace.getConfiguration().update("mpyWorkbench.connect", "auto", vscode.ConfigurationTarget.Global))
      .then(updatePortContext, updatePortContext);
  } else {
    updatePortContext();
  }

  // One "Files" view: the project's files and the board's, each marked with how it
  // compares with the board (replaces Board Files and Local Files)
  const tree = new FilesTree({ runBoard: fn => withAutoSuspend(fn) });
  const view = vscode.window.createTreeView<FileNode>("mpyWorkbenchFsView", { treeDataProvider: tree, showCollapseAll: true });
  tree.onRootStatus = (message) => { view.message = message; };
  const filesWatcher = vscode.workspace.createFileSystemWatcher("**/*");
  context.subscriptions.push(
    view,
    vscode.window.registerFileDecorationProvider(tree),
    filesWatcher,
    filesWatcher.onDidCreate(() => tree.localChanged()),
    filesWatcher.onDidChange(() => tree.localChanged()),
    filesWatcher.onDidDelete(() => tree.localChanged()),
    // An upload just put this exact file on the board: mark it at once
    onBoardShaRemembered((devicePath, sha) => tree.boardHas(devicePath, sha)),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (["mpyWorkbench.connect", "mpyWorkbench.rootPath", "mpyWorkbench.localRoot"].some(k => e.affectsConfiguration(k))) tree.refreshAll();
    })
  );

  /** Context keys that check off the "Get Started" walkthrough steps. */
  async function updateSetupContext(): Promise<void> {
    try {
      const py = await describePython(vscode.workspace.workspaceFolders?.[0]);
      await vscode.commands.executeCommand("setContext", "mpyWorkbench.mpremoteReady", py.runs && !!py.mpremoteVersion);
    } catch {
      await vscode.commands.executeCommand("setContext", "mpyWorkbench.mpremoteReady", false);
    }
    await vscode.commands.executeCommand("setContext", "mpyWorkbench.initialized", await isLocalSyncInitialized());
  }
  context.subscriptions.push(
    vscode.commands.registerCommand("mpyWorkbench.showWelcome", () =>
      vscode.commands.executeCommand("workbench.action.openWalkthrough", `${context.extension.id}#gettingStarted`, false)),
    vscode.commands.registerCommand("mpyWorkbench.showChangelog", () =>
      vscode.commands.executeCommand("markdown.showPreview", vscode.Uri.joinPath(context.extensionUri, "CHANGELOG.md"))),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration("mpyWorkbench.pythonPath")) {
        // The other pythonPath listener clears the cache too, but may run after this one
        clearPythonCache();
        void updateSetupContext();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void updateSetupContext())
  );
  void updateSetupContext();

  // Commands run from a view's ☰ menu get no item: they act on the view's selection.
  function selectedBoardNode(node: Esp32Node | undefined, required = true): Esp32Node | undefined {
    const picked = node ?? view.selection[0];
    if (!picked && required) vscode.window.showInformationMessage("Select a file or folder in Files first.");
    return picked;
  }
  function selectedLocalNode(node: LocalFileNode | undefined): LocalFileNode | undefined {
    const picked = node ?? view.selection[0];
    if (!picked) vscode.window.showInformationMessage("Select a file or folder in Files first.");
    else if ((picked as FileNode).onLocal === false) {
      vscode.window.showInformationMessage(`${picked.name} is only on the board. Download it first.`);
      return undefined;
    }
    return picked;
  }
  const actionsTree = new ActionsTree();
  const actionsView = vscode.window.createTreeView("mpyWorkbenchActionsView", { treeDataProvider: actionsTree });
  const syncTree = new SyncTree();
  const syncView = vscode.window.createTreeView("mpyWorkbenchSyncView", { treeDataProvider: syncTree });
  const localFilesTree = tree;
  const decorations = new Esp32DecorationProvider();
  context.subscriptions.push(vscode.window.registerFileDecorationProvider(decorations));
  // Export decorations for use in other modules
  (global as any).esp32Decorations = decorations;

  let lastLocalOnlyNotice = 0;

  // Status bar item to show workspace auto-sync state
  const autoSyncStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  autoSyncStatus.command = 'mpyWorkbench.toggleWorkspaceAutoSync';
  autoSyncStatus.tooltip = 'Toggle workspace Auto-Sync on Save';
  context.subscriptions.push(autoSyncStatus);
  // Two dots that show whether the last save reached the board (#41)
  const syncIndicator = new SyncIndicator();
  context.subscriptions.push(syncIndicator.onDidChange(() => { void refreshAutoSyncStatus(); }));

  // Status bar item for canceling all tasks
  const cancelTasksStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  cancelTasksStatus.command = 'mpyWorkbench.cancelAllTasks';
  cancelTasksStatus.tooltip = 'Cancel all running tasks';
  cancelTasksStatus.text = 'MPY: Cancel';
  cancelTasksStatus.color = new vscode.ThemeColor('statusBarItem.warningForeground');
  context.subscriptions.push(cancelTasksStatus);

  // Files whose auto-upload failed (usually because a running program holds the
  // port). They are uploaded before the next "Run file", after "Stop", or with
  // "Upload pending files" (#26). Persisted per workspace.
  const PENDING_KEY = "mpyWorkbench.pendingUploads";
  const pending = new PendingUploads({
    load: () => context.workspaceState.get<PendingUpload[]>(PENDING_KEY),
    save: items => context.workspaceState.update(PENDING_KEY, items)
  });

  // Hashes of what was uploaded, kept between sessions: a file changed while VS Code
  // was closed still shows as "changed here" (↑) instead of "different" (≠)
  const BOARD_SHA_KEY = "mpyWorkbench.uploadedHashes";
  setBoardShaStore({
    load: () => context.workspaceState.get<Record<string, string>>(BOARD_SHA_KEY),
    save: v => { void context.workspaceState.update(BOARD_SHA_KEY, v); }
  });

  /**
   * The board was just read after connecting: with auto-sync, what was saved here while
   * it was away goes up by itself (files changed since their last upload, and saves that
   * could not be uploaded). Anything else is only offered, never done: for a file that
   * differs we can't tell which side is the good one.
   */
  context.subscriptions.push(tree.onConnected(s => { void onBoardConnected(s); }));
  async function onBoardConnected(s: SyncSummary): Promise<void> {
    const ws = vscode.workspace.workspaceFolders?.[0];
    if (!ws) return;
    const toItems = (rels: string[]): PendingUpload[] => rels.flatMap(rel => {
      const at = tree.locate(rel);
      return at ? [{ localPath: at.localPath, devicePath: at.devicePath, rel }] : [];
    });
    const files = (n: number) => n === 1 ? "1 file" : `${n} files`;
    const autoSync = await isLocalSyncInitialized() && await workspaceAutoSyncEnabled(ws.uri.fsPath);
    const plan = planOnConnect(s, autoSync, rel => { const at = tree.locate(rel); return !!at && pending.has(at.devicePath); });
    if (plan.auto.length > 0) {
      log.info(`Board connected: uploading ${plan.auto.length} file(s) saved while it was away:`, plan.auto);
      const failed = await uploadSaved(toItems(plan.auto), true);
      if (failed.length === 0) vscode.window.setStatusBarMessage(`Board: uploaded ${files(plan.auto.length)} saved while it was away`, 6000);
    }
    const { changedHere, onlyHere } = plan.offer;
    const parts: string[] = [];
    if (changedHere.length) parts.push(`${files(changedHere.length)} changed here`);
    if (onlyHere.length) parts.push(`${files(onlyHere.length)} not on the board yet`);
    if (s.differs.length) parts.push(`${files(s.differs.length)} different on the board`);
    if (parts.length === 0) return;
    const uploadable = [...changedHere, ...onlyHere];
    const upload = `Upload ${files(uploadable.length)}`;
    const choice = await vscode.window.showInformationMessage(`Board connected: ${parts.join(", ")}.`, ...(uploadable.length ? [upload] : []), "Show Files");
    if (choice === upload) {
      const failed = await uploadSaved(toItems(uploadable), false);
      if (failed.length === 0) vscode.window.setStatusBarMessage(`Board: uploaded ${files(uploadable.length)}`, 5000);
    } else if (choice === "Show Files") {
      await vscode.commands.executeCommand("mpyWorkbenchFsView.focus");
    }
  }
  const pendingStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 95);
  pendingStatus.command = "mpyWorkbench.uploadPending";
  context.subscriptions.push(pendingStatus);
  const refreshPendingStatus = () => {
    if (pending.size === 0) { pendingStatus.hide(); return; }
    pendingStatus.text = `$(cloud-upload) MPY: ${pending.size} pending`;
    pendingStatus.tooltip = `Not on the board yet (click to upload):\n${pending.list().map(i => i.rel).join("\n")}`;
    pendingStatus.show();
  };
  context.subscriptions.push(pending.onDidChange(refreshPendingStatus));
  refreshPendingStatus();

  /** Upload pending files. `manual` reports failures; automatic flushes stay quiet about them. */
  async function flushPendingUploads(manual: boolean): Promise<void> {
    if (pending.size === 0) {
      if (manual) vscode.window.showInformationMessage("Board: no pending uploads");
      return;
    }
    syncIndicator.begin();
    const result = await pending.flush(async (item) => {
      try {
        await fs.access(item.localPath);
      } catch {
        return; // deleted locally since: nothing left to upload
      }
      const sha = createHash("sha256").update(await fs.readFile(item.localPath)).digest("hex");
      await withAutoSuspend(() => mp.cpToDevice(item.localPath, item.devicePath));
      // Run file can then skip its board check for this file
      rememberBoardSha(item.devicePath, sha);
      tree.addNode(item.devicePath, false);
    });
    // Pending files are saves that auto-sync could not upload: show the outcome too
    if (result.failed.length > 0) syncIndicator.end(result.failed[0].rel, shortError(result.failed[0].error));
    else if (result.uploaded.length > 0) syncIndicator.end(`${result.uploaded.length} pending file(s)`);
    else syncIndicator.abort(); // another flush was already running
    if (result.uploaded.length > 0) {
      vscode.window.showInformationMessage(`Board: uploaded ${result.uploaded.length} pending file(s): ${result.uploaded.join(", ")}`);
    }
    if (result.failed.length > 0) {
      log.warn("Pending uploads still failing:", result.failed);
      if (manual) {
        vscode.window.showWarningMessage(`Board: ${result.failed.length} file(s) still pending (is a program running?): ${result.failed[0].error}`);
      }
    }
  }

  async function refreshAutoSyncStatus() {
    try {
      const ws = vscode.workspace.workspaceFolders?.[0];
      if (!ws) {
        autoSyncStatus.hide();
        cancelTasksStatus.hide();
        return;
      }
      if (!(await isLocalSyncInitialized())) {
        autoSyncStatus.hide();
        cancelTasksStatus.hide();
        return;
      }
      const enabled = await workspaceAutoSyncEnabled(ws.uri.fsPath);
      if (enabled) {
        const v = syncIndicator.view();
        autoSyncStatus.text = `${v.dots} MPY: AutoSync ON`;
        autoSyncStatus.tooltip = `${v.detail}\nClick to turn Auto-Sync on Save off.`;
        autoSyncStatus.color = v.state === 'syncing' ? new vscode.ThemeColor('charts.yellow')
          : v.state === 'error' ? new vscode.ThemeColor('statusBarItem.errorForeground') : undefined;
        autoSyncStatus.backgroundColor = v.state === 'error' ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
      } else {
        syncIndicator.reset();
        autoSyncStatus.text = 'MPY: AutoSync OFF';
        autoSyncStatus.tooltip = 'Click to turn Auto-Sync on Save on.';
        autoSyncStatus.color = new vscode.ThemeColor('statusBarItem.warningForeground');
        autoSyncStatus.backgroundColor = undefined;
      }
      autoSyncStatus.show();
      cancelTasksStatus.show();
    } catch (e) {
      autoSyncStatus.hide();
      cancelTasksStatus.hide();
    }
  }

  // Watch for workspace config changes in .mpystudio/config.json to update the status
  if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
    const wsPath = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const cfgGlob = new vscode.RelativePattern(wsPath, '.mpystudio/config.json');
    const watcher = vscode.workspace.createFileSystemWatcher(cfgGlob);
    watcher.onDidChange(refreshAutoSyncStatus);
    watcher.onDidCreate(refreshAutoSyncStatus);
    watcher.onDidDelete(refreshAutoSyncStatus);
    context.subscriptions.push(watcher);
    const manifestGlob = new vscode.RelativePattern(wsPath, `${MPY_WORKBENCH_DIR}/${MPY_MANIFEST_FILE}`);
    const manifestWatcher = vscode.workspace.createFileSystemWatcher(manifestGlob);
    manifestWatcher.onDidCreate(refreshAutoSyncStatus);
    manifestWatcher.onDidChange(refreshAutoSyncStatus);
    manifestWatcher.onDidDelete(refreshAutoSyncStatus);
    context.subscriptions.push(manifestWatcher);
  }

  // Initialize status bar on activation
  refreshAutoSyncStatus();

  let opQueue: Promise<any> = Promise.resolve();
  const OP_QUEUE_WAIT_MS = 60_000;
  let listingInProgress = false;
  // Set by the view wrappers (*FromView) for the command they run. It must be
  // cleared when that command ends: a flag left set by a command that never calls
  // withAutoSuspend (Open REPL) leaked into the next, unrelated board operation.
  let skipIdleOnce = false;
  // Files saved by "Run file" itself: it uploads them before running, so the save
  // handler must not start a second, concurrent upload on the same port.
  const savedByRun = new Set<string>();
  async function runSkippingIdle(fn: () => Thenable<unknown>): Promise<void> {
    skipIdleOnce = true;
    try { await fn(); } finally { skipIdleOnce = false; }
  }
  async function ensureIdle(): Promise<void> {
    // Keep this lightweight: do not chain kill/ctrl-c automatically.
    // It used to "nudge" the connection with ls("/"), but that ran `mpremote fs tree`
    // of the whole board before every operation (each upload clears the tree cache):
    // ~0.9 s per save on an ESP32-S3, growing with the number of files. The
    // operation itself reports a busy or missing port.
    if (listingInProgress) {
      const d = vscode.workspace.getConfiguration().get<number>("mpyWorkbench.preListDelayMs", 150);
      if (d > 0) await new Promise(r => setTimeout(r, d));
    }
  }
  /**
   * Runs a board operation after the previous ones, so two mpremote processes never
   * open the port at the same time (Save All with auto-sync started them in parallel).
   * An operation that hangs only holds the queue for OP_QUEUE_WAIT_MS.
   */
  async function withAutoSuspend<T>(fn: () => Promise<T>): Promise<T> {
    const enabled = vscode.workspace.getConfiguration().get<boolean>("mpyWorkbench.serialAutoSuspend", true);
    // Optionally stop a program started with "Run file" so it releases the port
    await autoStopIfEnabled();
    // With auto-suspend disabled, run without ensureIdle/REPL juggling
    if (!enabled) return await fn();
    // A view action skips only the ensureIdle probe: an open REPL holds the port,
    // so it is always disconnected first and reconnected afterwards.
    const skipIdle = skipIdleOnce;
    skipIdleOnce = false;
    const previous = opQueue.catch(() => {});
    const op = Promise.race([previous, new Promise(r => setTimeout(r, OP_QUEUE_WAIT_MS))]).then(async () => {
      const wasOpen = isReplOpen();
      if (wasOpen) await disconnectReplTerminal();
      try {
        if (!skipIdle) await ensureIdle();
        return await fn();
      } finally {
        if (wasOpen) await restartReplInExistingTerminal();
      }
    });
    opQueue = op;
    return op as Promise<T>;
  }

  /** Reject empty names, trailing slashes and any ".." segment (would escape the workspace). */
  function validateRelativeName(v: string): string | undefined {
    if (!v || !v.trim()) return "Name cannot be empty";
    if (/[\\/]$/.test(v)) return "Name must not end with / or \\";
    if (v.split(/[\\/]/).some(seg => seg === "..")) return "Name must not contain '..'";
    return undefined;
  }

  function normalizeRelativeName(v: string): string {
    return v.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  }

  /** Absolute local path that mirrors a board path, honoring mpyWorkbench.rootPath. */
  function deviceToLocalAbs(devicePath: string): string | undefined {
    const ws = vscode.workspace.workspaceFolders?.[0];
    if (!ws) return undefined;
    const rootPath = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.rootPath", "/");
    const rel = toLocalRelative(devicePath, rootPath);
    return path.join(getSyncRoot(ws), ...rel.split("/").filter(Boolean));
  }

  /** True if `rel` (relative to `root`) or any of its parent folders is a symlink. */
  async function pathHasSymlink(root: string, rel: string): Promise<boolean> {
    let current = root;
    for (const part of rel.split("/").filter(Boolean)) {
      current = path.join(current, part);
      if (await isSymlink(current)) return true;
    }
    return false;
  }

  /** Delete a board file/folder with a progress notification. Returns true on success. */
  async function deleteFromBoardWithProgress(node: Esp32Node): Promise<boolean> {
    return vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: `Deleting ${node.path}...`,
      cancellable: false
    }, async () => {
      try {
        await withAutoSuspend(() => mp.deleteAny(node.path));
        tree.removeNode(node.path);
        forgetBoardSha(node.path);
        vscode.window.showInformationMessage(`Successfully deleted ${node.path} from board`);
        return true;
      } catch (err: any) {
        vscode.window.showErrorMessage(`Failed to delete ${node.path} from board: ${err?.message ?? String(err)}`);
        return false;
      }
    });
  }

  async function uploadLocalFolderToDevice(localDirPath: string, deviceBasePath: string): Promise<void> {
    const folderName = path.basename(localDirPath);
    const deviceDirPath = deviceBasePath === "/" || !deviceBasePath
      ? `/${folderName}`
      : `${deviceBasePath.replace(/\/$/, "")}/${folderName}`;
    try {
      await withAutoSuspend(() => mp.mkdir(deviceDirPath));
    } catch (err: any) {
      const msg = String(err?.message ?? err).toLowerCase();
      if (!msg.includes("file exists") && !msg.includes("directory exists")) throw err;
    }
    tree.addNode(deviceDirPath, true);
    const entries = await fs.readdir(localDirPath, { withFileTypes: true });
    for (const e of entries) {
      const entryAbs = path.join(localDirPath, e.name);
      const deviceChildPath = deviceDirPath === "/" ? `/${e.name}` : `${deviceDirPath}/${e.name}`;
      const kind = await entryKind(entryAbs, e); // follows symlinks (#34)
      if (kind === "dir") {
        await uploadLocalFolderToDevice(entryAbs, deviceDirPath);
      } else if (kind === "file") {
        await withAutoSuspend(() => mp.cpToDevice(entryAbs, deviceChildPath));
        tree.addNode(deviceChildPath, false);
      }
    }
  }

  context.subscriptions.push(
    view,
    actionsView,
    syncView,
    vscode.commands.registerCommand("mpyWorkbench.showLog", () => log.show()),
    vscode.commands.registerCommand("mpyWorkbench.selectPython", async () => {
      await choosePythonInterpreter();
      void updateSetupContext();
    }),
    // Workspace settings become effective once the folder is trusted
    vscode.workspace.onDidGrantWorkspaceTrust(() => clearPythonCache()),
    vscode.commands.registerCommand("mpyWorkbench.refresh", () => {
      // Clear cache and force next listing to come from device
      tree.refreshAll();
    }),
    vscode.commands.registerCommand("mpyWorkbench.refreshFileTreeCache", async () => {
      try {
        log.debug("Starting manual file tree cache refresh...");
        await mp.refreshFileTreeCache();
        log.debug("File tree cache refresh completed");
        vscode.window.showInformationMessage("File tree cache refreshed successfully");
      } catch (error: any) {
        log.error("File tree cache refresh failed:", error);
        vscode.window.showErrorMessage(`File tree cache refresh failed: ${error?.message || error}`);
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.initializeWorkspace", async () => {
      try {
        const ws = getWorkspaceFolder();
        const initialized = await isLocalSyncInitialized();
        if (initialized) {
          const choice = await vscode.window.showWarningMessage(
            "De-initialize will remove the .mpy-workbench folder and sync state. Continue?",
            { modal: true },
            "De-initialize",
            "Cancel"
          );
          if (choice !== "De-initialize") return;
          await fs.rm(path.join(ws.uri.fsPath, MPY_WORKBENCH_DIR), { recursive: true, force: true });
          vscode.window.showInformationMessage("Workspace de-initialized.");
          await refreshAutoSyncStatus();
          syncTree.refreshTree();
          void updateSetupContext();
          return;
        }
        await initializeWorkspaceFiles(ws);
        void updateSetupContext();
      } catch (e: any) {
        vscode.window.showErrorMessage(e?.message || "Failed to initialize workspace");
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.rebuildManifest", async () => {
      try {
        log.debug("Starting manual manifest rebuild...");
        const ws = vscode.workspace.workspaceFolders?.[0];
        if (!ws) {
          vscode.window.showErrorMessage("No workspace folder open");
          return;
        }
        if (!(await ensureInitializedOrAsk(ws))) return;

        // Ensure directories exist
        await ensureWorkbenchIgnoreFile(ws.uri.fsPath);

        // Rebuild manifest
        const matcher = await createIgnoreMatcher(ws.uri.fsPath);
        const newManifest = await buildManifest(getSyncRoot(ws), matcher);
        const manifestPath = path.join(ws.uri.fsPath, MPY_WORKBENCH_DIR, MPY_MANIFEST_FILE);
        await saveManifest(manifestPath, newManifest);

        log.debug("Manifest rebuild completed");
        vscode.window.showInformationMessage(`Manifest rebuilt successfully (${Object.keys(newManifest.files).length} files)`);
      } catch (error: any) {
        log.error("Manifest rebuild failed:", error);
        vscode.window.showErrorMessage(`Manifest rebuild failed: ${error?.message || error}`);
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.debugTreeParsing", async () => {
      try {
        log.debug("Starting tree parsing debug...");
        await debugTreeParsing();
        log.debug("Tree parsing debug completed");
        vscode.window.showInformationMessage("Tree parsing debug completed - check console for details");
      } catch (error: any) {
        log.error("Tree parsing debug failed:", error);
        vscode.window.showErrorMessage(`Tree parsing debug failed: ${error?.message || error}`);
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.debugFilesystemStatus", async () => {
      try {
        log.debug("Starting filesystem status debug...");
        await debugFilesystemStatus();
        log.debug("Filesystem status debug completed");
        vscode.window.showInformationMessage("Filesystem status debug completed - check console for details");
      } catch (error: any) {
        log.error("Filesystem status debug failed:", error);
        vscode.window.showErrorMessage(`Filesystem status debug failed: ${error?.message || error}`);
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.cancelAllTasks", async () => {
      try {
        log.debug("Canceling all tasks...");

        // Cancel current mpremote process
        mp.cancelAll();

        // Clear the operation queue by resetting it
        opQueue = Promise.resolve();

        vscode.window.showInformationMessage("All tasks have been canceled");
        log.debug("All tasks canceled successfully");
      } catch (error: any) {
        log.error("Failed to cancel tasks:", error);
        vscode.window.showErrorMessage(`Failed to cancel tasks: ${error?.message || error}`);
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.pickPort", async () => {
      // Always get the most recent port list before showing the selector
      const devices = await mp.listSerialPorts();
      const items: vscode.QuickPickItem[] = [
        { label: "auto", description: "Auto-detect device" },
        ...devices.map(d => ({ label: d.port, description: d.name || "serial port" }))
      ];
      const picked = await vscode.window.showQuickPick(items, { placeHolder: "Select Board serial port" });
      if (!picked) return;
      const value = picked.label === "auto" ? "auto" : picked.label;
   await vscode.workspace.getConfiguration().update("mpyWorkbench.connect", value, vscode.ConfigurationTarget.Global);
   updatePortContext();
   vscode.window.showInformationMessage(`Board connect set to ${value}`);
   tree.clearCache();
   tree.refreshTree();
   // (no prompt) just refresh the tree after selecting port
    }),
    vscode.commands.registerCommand("mpyWorkbench.serialSendCtrlC", serialSendCtrlC),
    vscode.commands.registerCommand("mpyWorkbench.stop", async () => {
      await stop();
      // The port is free now: upload what auto-sync could not
      await flushPendingUploads(false);
    }),
    vscode.commands.registerCommand("mpyWorkbench.uploadPending", () => flushPendingUploads(true)),
    vscode.commands.registerCommand("mpyWorkbench.releasePort", async () => {
      await mp.closeBoardLink();
      vscode.window.setStatusBarMessage("Board: serial port released (it reconnects on the next action)", 4000);
    }),
    vscode.commands.registerCommand("mpyWorkbench.softReset", softReset),

    vscode.commands.registerCommand("mpyWorkbench.uploadToBoard", async (node?: LocalFileNode) => {
      node = selectedLocalNode(node);
      if (!node) return;
      const ws = vscode.workspace.workspaceFolders?.[0];
      if (!ws) {
        vscode.window.showErrorMessage("No workspace folder open");
        return;
      }
      const rootPath = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.rootPath", "/");
      const relToSync = syncRelative(getSyncRoot(ws), node.fsPath);
      if (!relToSync) {
        vscode.window.showWarningMessage(`${node.relPath} is outside mpyWorkbench.localRoot, so it has no place on the board.`);
        return;
      }
      const devicePath = toDevicePath(relToSync, rootPath);
      try {
        if (node.kind === "file") {
          await withAutoSuspend(() => mp.cpToDevice(node.fsPath, devicePath));
          tree.addNode(devicePath, false);
          vscode.window.showInformationMessage(`Uploaded to board: ${node.relPath}`);
        } else {
          const deviceParent = path.posix.dirname(devicePath);
          await uploadLocalFolderToDevice(node.fsPath, deviceParent);
          vscode.window.showInformationMessage(`Uploaded folder to board: ${node.relPath}`);
        }
        tree.refreshTree();
      } catch (err: any) {
        vscode.window.showErrorMessage(`Upload failed: ${err?.message ?? String(err)}`);
      }
    }),

    vscode.commands.registerCommand("mpyWorkbench.localOpen", async (node?: LocalFileNode) => {
      node = selectedLocalNode(node);
      if (!node) return;
      const uri = vscode.Uri.file(node.fsPath);
      if (node.kind === "file") {
        await vscode.commands.executeCommand("vscode.open", uri);
      } else {
        await vscode.commands.executeCommand("revealFileInOS", uri);
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.localCut", async (node?: LocalFileNode) => {
      node = selectedLocalNode(node);
      if (!node) return;
      await vscode.commands.executeCommand("filesExplorer.cut", vscode.Uri.file(node.fsPath));
    }),
    vscode.commands.registerCommand("mpyWorkbench.localCopy", async (node?: LocalFileNode) => {
      node = selectedLocalNode(node);
      if (!node) return;
      await vscode.commands.executeCommand("filesExplorer.copy", vscode.Uri.file(node.fsPath));
    }),
    vscode.commands.registerCommand("mpyWorkbench.localCopyPath", async (node?: LocalFileNode) => {
      node = selectedLocalNode(node);
      if (!node) return;
      await vscode.env.clipboard.writeText(node.fsPath);
    }),
    vscode.commands.registerCommand("mpyWorkbench.localCopyRelativePath", async (node?: LocalFileNode) => {
      node = selectedLocalNode(node);
      if (!node) return;
      await vscode.env.clipboard.writeText(node.relPath);
    }),
    vscode.commands.registerCommand("mpyWorkbench.localRename", async (node?: LocalFileNode) => {
      node = selectedLocalNode(node);
      if (!node) return;
      const uri = vscode.Uri.file(node.fsPath);
      const newName = await vscode.window.showInputBox({
        prompt: "New name",
        value: node.name,
        validateInput: (v) => (!v || v.includes("/") || v.includes("\\") ? "Invalid name" : undefined),
      });
      if (!newName || newName === node.name) return;
      const parentPath = path.dirname(node.fsPath);
      const newPath = path.join(parentPath, newName);
      const newUri = vscode.Uri.file(newPath);
      try {
        await vscode.workspace.fs.rename(uri, newUri, { overwrite: false });
        localFilesTree.refreshTree();
      } catch (err: any) {
        vscode.window.showErrorMessage(`Rename failed: ${err?.message ?? String(err)}`);
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.localDelete", async (node?: LocalFileNode) => {
      node = selectedLocalNode(node);
      if (!node) return;
      const confirm = await vscode.window.showWarningMessage(
        `Delete ${node.name}?`,
        { modal: true },
        "Delete",
        "Cancel"
      );
      if (confirm !== "Delete") return;
      const uri = vscode.Uri.file(node.fsPath);
      try {
        await vscode.workspace.fs.delete(uri, { recursive: node.kind === "dir", useTrash: true });
        localFilesTree.refreshTree();
      } catch (err: any) {
        vscode.window.showErrorMessage(`Delete failed: ${err?.message ?? String(err)}`);
      }
    }),

    vscode.commands.registerCommand("mpyWorkbench.setPort", async (port: string) => {
  await vscode.workspace.getConfiguration().update("mpyWorkbench.connect", port, vscode.ConfigurationTarget.Global);
  updatePortContext();
  vscode.window.showInformationMessage(`ESP32 connect set to ${port}`);
  tree.clearCache();
  tree.refreshTree();
  // (no prompt) just refresh the tree after setting port
    }),

    vscode.commands.registerCommand("mpyWorkbench.syncBaseline", async () => {
      try {
        // Close the REPL terminal if open to avoid port conflicts
        if (isReplOpen()) {
          await disconnectReplTerminal();
          await new Promise(r => setTimeout(r, 400));
        }
        const ws = vscode.workspace.workspaceFolders?.[0];
        if (!ws) { vscode.window.showErrorMessage("No workspace folder open"); return; }
        if (!(await ensureInitializedOrAsk(ws))) return;

        const rootPath = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.rootPath", "/");
        const matcher2 = await createIgnoreMatcher(ws.uri.fsPath);
        const syncRoot = getSyncRoot(ws);
        const man = await buildManifest(syncRoot, matcher2);

        // Upload all files with progress, many files per mpremote process
        let summary = "";
        await vscode.window.withProgress({
          location: vscode.ProgressLocation.Notification,
          title: "Uploading all files to board...",
          cancellable: false
        }, async (progress, token) => {
          const files = Object.keys(man.files);
          const total = files.length;

          if (total === 0) {
            progress.report({ increment: 100, message: "No files to upload" });
            return;
          }

          progress.report({ increment: 0, message: `Found ${total} files to upload` });

          await withAutoSuspend(async () => {
            // Skip manifest entries that no longer exist locally
            const validFiles: string[] = [];
            const missingFiles: string[] = [];
            for (const relativePath of files) {
              try {
                await fs.access(path.join(syncRoot, relativePath));
                validFiles.push(relativePath);
              } catch {
                missingFiles.push(relativePath);
              }
            }
            if (missingFiles.length > 0) {
              log.warn(`syncBaseline: Skipping ${missingFiles.length} missing files:`, missingFiles.slice(0, 5));
              vscode.window.showWarningMessage(
                `Found ${missingFiles.length} files in manifest that don't exist locally. These will be skipped. Consider rebuilding the manifest.`
              );
            }
            const items = validFiles.map(rel => ({ local: path.join(syncRoot, rel), device: path.posix.join(rootPath, rel) }));

            // Every board folder in one call (not one mpremote process per folder)
            progress.report({ increment: 5, message: "Creating folders on the board..." });
            const dirs = await mp.makeFoldersFor(items.map(i => i.device));
            for (const d of dirs) tree.addNode(d, true);

            // Only upload what changed: one hash query for many files, instead of
            // mpremote checking each file in its own round trip
            progress.report({ message: `Comparing ${items.length} files with the board...` });
            let toUpload = items;
            let force = false;
            const localShas = new Map<string, string>();
            try {
              const boardSha = await mp.boardHashes(items.map(i => i.device));
              const changedItems: typeof items = [];
              for (const i of items) {
                const sha = createHash("sha256").update(await fs.readFile(i.local)).digest("hex");
                localShas.set(i.device, sha);
                if (needsUpload(sha, boardSha.get(i.device))) changedItems.push(i);
              }
              toUpload = changedItems;
              force = true;
            } catch (e: any) {
              log.warn("Upload all: could not compare hashes, letting mpremote check each file:", e?.message ?? e);
            }

            // Many files per mpremote process
            let last = 5;
            const result = await mp.cpManyToDevice(toUpload, (done, total, current) => {
              const pct = 5 + (total > 0 ? (done / total) * 90 : 90);
              progress.report({ increment: pct - last, message: current ? `Uploading ${current} (${done + 1}/${total})` : `Uploaded ${done}/${total}` });
              last = pct;
            }, force);
            for (const i of items) tree.addNode(i.device, false);
            const failedSet = new Set(result.failed.map(f => f.file));
            for (const [device, sha] of localShas) if (!failedSet.has(device)) rememberBoardSha(device, sha);
            const sameCount = items.length - toUpload.length + result.upToDate;
            summary = `${toUpload.length - result.upToDate - result.failed.length} uploaded, ${sameCount} already up to date`;
            log.info(`Upload all: ${summary}, ${result.failed.length} failed`);
            if (result.failed.length > 0) {
              for (const f of result.failed) log.error(`Upload all: ${f.file}: ${f.error}`);
              throw new Error(`${result.failed.length} file(s) failed (${result.failed.slice(0, 3).map(f => f.file).join(", ")}). See "MPY Workbench: Show Log".`);
            }
            progress.report({ increment: 100 - last, message: summary });
          });
        });

        // Save manifest locally only (no device manifest to avoid .mpy-workbench folder on board)
        const manifestPath = path.join(ws.uri.fsPath, MPY_WORKBENCH_DIR, MPY_MANIFEST_FILE);
        await saveManifest(manifestPath, man);
        log.debug(`syncBaseline: ✓ Manifest saved locally: ${manifestPath}`);

        vscode.window.showInformationMessage(`Board: Sync all files (Local → Board) completed${summary ? ` (${summary})` : ""}`);
        // Clear any diff/local-only markers after successful sync-all
        decorations.clear();
        tree.refreshTree();
      } catch (error: any) {
        vscode.window.showErrorMessage(`Upload failed: ${error?.message ?? String(error)}`);
      }
    }),

    vscode.commands.registerCommand("mpyWorkbench.syncBaselineFromBoard", async () => {
      // Close the REPL terminal if open to avoid port conflicts
      if (isReplOpen()) {
        await disconnectReplTerminal();
        await new Promise(r => setTimeout(r, 400));
      }
      const ws = vscode.workspace.workspaceFolders?.[0];
      if (!ws) { vscode.window.showErrorMessage("No workspace folder open"); return; }
      const rootPath = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.rootPath", "/");
      const deviceStats = await withAutoSuspend(() => mp.listTreeStats(rootPath));
      const matcher = await createIgnoreMatcher(ws.uri.fsPath);
      const syncRoot = getSyncRoot(ws);
      const candidates = deviceStats
        .filter(stat => !stat.isDir)
        .filter(stat => {
          const rel = toLocalRelative(stat.path, rootPath);
          return !matcher(rel, false);
        });
      // Never write through a local symlink: that would overwrite the linked
      // library's original file outside the project (#34).
      const toDownload: typeof candidates = [];
      const skippedLinks: string[] = [];
      for (const stat of candidates) {
        const rel = toLocalRelative(stat.path, rootPath);
        if (await pathHasSymlink(syncRoot, rel)) skippedLinks.push(rel);
        else toDownload.push(stat);
      }
      if (skippedLinks.length > 0) {
        log.info(`Download all: skipped ${skippedLinks.length} file(s) that are symlinks locally:`, skippedLinks);
      }
      let summary = "";
      let failure: string | undefined;
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Board: Sync all files (Board → Local)", cancellable: false }, async (progress) => {
        const items = toDownload.map(stat => {
          const rel = toLocalRelative(stat.path, rootPath);
          return { rel, device: stat.path, local: path.join(syncRoot, ...rel.split("/")) };
        });
        // Only copy what changed: hashing on the board is fast, the serial link is not
        progress.report({ message: `Comparing ${items.length} files with the board...` });
        const localSha = new Map<string, string>();
        for (const it of items) {
          try {
            localSha.set(it.device, createHash("sha256").update(await fs.readFile(it.local)).digest("hex"));
          } catch { /* no local copy */ }
        }
        let boardSha = new Map<string, string | null | undefined>();
        const withLocal = items.filter(it => localSha.has(it.device)).map(it => it.device);
        await withAutoSuspend(async () => {
          if (withLocal.length > 0) {
            try {
              boardSha = await mp.boardHashes(withLocal);
            } catch (e: any) {
              log.warn("Download all: could not compare hashes, downloading every file:", e?.message ?? e);
            }
          }
          const changed = items.filter(it => needsDownload(localSha.get(it.device), boardSha.get(it.device)));
          const same = items.length - changed.length;
          for (const it of changed) await fs.mkdir(path.dirname(it.local), { recursive: true });
          const result = await mp.cpManyFromDevice(changed, (done, total) => {
            progress.report({ message: `Downloading ${Math.min(done + 1, total)}/${total}` });
          });
          for (const it of items) tree.addNode(it.device, false);
          summary = `${changed.length - result.failed.length} downloaded, ${same} already up to date`;
          log.info(`Download all: ${summary}, ${result.failed.length} failed`);
          if (result.failed.length > 0) {
            for (const f of result.failed) log.error(`Download all: ${f.file}: ${f.error}`);
            failure = `${result.failed.length} file(s) failed (${result.failed.slice(0, 3).map(f => path.basename(f.file)).join(", ")}). See "MPY Workbench: Show Log".`;
          }
        });
      });
      if (failure) {
        vscode.window.showErrorMessage(`Download all: ${failure}`);
      } else {
        vscode.window.showInformationMessage(`Board: Sync all files (Board → Local) completed (${summary})`);
      }
      // Clear any diff/local-only markers after successful sync-all
      decorations.clear();
      tree.refreshTree();
    }),



    vscode.commands.registerCommand("mpyWorkbench.openSerial", openReplTerminal),
    // Same path as openSerial: interrupt the board through mpremote, then open the REPL
    vscode.commands.registerCommand("mpyWorkbench.openRepl", openReplTerminal),
    vscode.commands.registerCommand("mpyWorkbench.stopSerial", async () => {
      await closeReplTerminal();
      vscode.window.showInformationMessage("Board: ESP32 REPL closed");
    }),

    vscode.commands.registerCommand("mpyWorkbench.autoSuspendLs", async (pathArg: string) => {
      listingInProgress = true;
      try {
        const usePyRaw = vscode.workspace.getConfiguration().get<boolean>("mpyWorkbench.usePyRawList", false);
        return await withAutoSuspend(() => (usePyRaw ? listDirPyRaw(pathArg) : mp.lsTyped(pathArg)));
      } finally {
        listingInProgress = false;
      }
    }),
    // Keep welcome button visibility in sync if user changes settings directly
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('mpyWorkbench.connect')) updatePortContext();
      if (e.affectsConfiguration('mpyWorkbench.pythonPath')) clearPythonCache();
      if (e.affectsConfiguration('mpyWorkbench.thonnyShortcuts')) actionsTree.refreshTree();
    }),

    vscode.commands.registerCommand("mpyWorkbench.uploadActiveFile", async () => {
      const ed = vscode.window.activeTextEditor;
      if (!ed) { vscode.window.showErrorMessage("No active editor"); return; }
      await ed.document.save();
      const ws = vscode.workspace.getWorkspaceFolder(ed.document.uri);
      const rootPath = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.rootPath", "/");
      let rel: string;
      if (ws) {
        const r = syncRelative(getSyncRoot(ws), ed.document.uri.fsPath);
        if (!r) {
          vscode.window.showWarningMessage("This file is outside mpyWorkbench.localRoot, so it has no place on the board.");
          return;
        }
        rel = r;
        try {
          const matcher = await createIgnoreMatcher(ws.uri.fsPath);
          if (matcher(rel, false)) {
            vscode.window.showInformationMessage(`Upload skipped (ignored): ${rel}`);
            return;
          }
        } catch {}
      } else {
        rel = path.basename(ed.document.uri.fsPath);
      }
      const dest = toDevicePath(rel, rootPath);
      // Use replacing upload to avoid partial writes while code may autostart
      try {
        await withAutoSuspend(() => mp.uploadReplacing(ed.document.uri.fsPath, dest));
        tree.addNode(dest, false);
        pending.remove(dest);
        vscode.window.showInformationMessage(`Uploaded to ${dest}`);
        tree.refreshTree();
      } catch (uploadError: any) {
        log.error(`Failed to upload active file to board:`, uploadError);
        vscode.window.showErrorMessage(`Failed to upload active file to board: ${uploadError?.message || uploadError}`);
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.runActiveFile", async () => {
      // Like Thonny, running again stops the program started by the previous
      // "Run file" first, so the port is free for the pending uploads and the run.
      await abortRunFileTerminal();
      // Save here and upload in this command (with auto-sync on) instead of letting
      // the save handler upload in parallel with the board check below.
      const doc = vscode.window.activeTextEditor?.document;
      let uploadFirst = false;
      if (doc?.isDirty) {
        const key = doc.uri.toString();
        savedByRun.add(key);
        const saved = await doc.save();
        // Normally the save handler already took the mark; never leave it behind
        setTimeout(() => savedByRun.delete(key), 2000);
        // With auto-sync on, upload it in the same mpremote call that runs it (one
        // process instead of two) when the file is already on the board, so its folder
        // exists; the first time, upload it on its own (that creates missing folders).
        if (saved) {
          const dest = await autoSyncTarget(doc);
          // Large files are uploaded compressed by autoUploadSaved, faster than fs cp
          const small = Buffer.byteLength(doc.getText()) < MIN_COMPRESS_BYTES;
          if (dest && small && knowsBoardFile(dest)) uploadFirst = true;
          else if (dest) await autoUploadSaved(doc, true);
        }
      }
      // Make sure the board runs the latest saved code
      await flushPendingUploads(false);
      await runActiveFile({
        uploadFirst,
        onUploaded: (devicePath) => {
          pending.remove(devicePath);
          tree.addNode(devicePath, false);
          tree.refreshTree();
        },
        onSentWithRun: (devicePath) => {
          // The copy runs in the terminal, in front of the user: if it fails, mpremote
          // stops there and prints why, and the next Run file checks the board again
          const ws = vscode.workspace.workspaceFolders?.[0];
          const local = vscode.window.activeTextEditor?.document.uri.fsPath;
          const rel = (ws && local && syncRelative(getSyncRoot(ws), local)) || devicePath;
          syncIndicator.begin();
          syncIndicator.end(`${rel} (with Run file)`);
          pending.remove(devicePath);
        }
      });
    }),
    vscode.commands.registerCommand("mpyWorkbench.openFile", async (node?: Esp32Node) => {
      node = selectedBoardNode(node);
      if (!node) return;
      if (node.kind !== "file") return;
      const ws = vscode.workspace.workspaceFolders?.[0];
      const rootPath = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.rootPath", "/");
      if (ws) {
        const rel = toLocalRelative(node.path, rootPath);
        const abs = path.join(getSyncRoot(ws), ...rel.split("/"));
        await fs.mkdir(path.dirname(abs), { recursive: true });

        // Check if file is local-only (exists locally but not on board)
        const isLocalOnly = (node as any).isLocalOnly;

        if (isLocalOnly) {
          // For local-only files, just open the local file directly
          log.debug(`openFile (extension): Opening local-only file: ${abs}`);
        } else {
          // For files that should exist on board, check if present locally first
          const fileExistsLocally = await fs.access(abs).then(() => true).catch(() => false);
          if (!fileExistsLocally) {
            log.debug(`openFile (extension): File not found locally, copying from board: ${node.path} -> ${abs}`);
            try {
              await withAutoSuspend(() => mp.cpFromDevice(node.path, abs));
              log.debug(`openFile (extension): Successfully copied file from board`);
            } catch (copyError: any) {
              log.error(`openFile (extension): Failed to copy file from board:`, copyError);
              vscode.window.showErrorMessage(`Failed to copy file from board: ${copyError?.message || copyError}`);
              return; // Don't try to open the file if copy failed
            }
          } else {
            log.debug(`openFile (extension): File already exists locally: ${abs}`);
          }
        }
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
        await vscode.window.showTextDocument(doc, { preview: false });
        await context.workspaceState.update("mpyWorkbench.lastOpenedPath", abs);
      } else {
        // Fallback: no workspace, use temp
        const temp = vscode.Uri.joinPath(context.globalStorageUri, node.path.replace(/\//g, "_"));
        await fs.mkdir(path.dirname(temp.fsPath), { recursive: true });
        try {
          await withAutoSuspend(() => mp.cpFromDevice(node.path, temp.fsPath));
          const doc = await vscode.workspace.openTextDocument(temp);
          await vscode.window.showTextDocument(doc, { preview: true });
          await context.workspaceState.update("mpyWorkbench.lastOpenedPath", temp.fsPath);
        } catch (copyError: any) {
          log.error(`openFile (extension fallback): Failed to copy file to temp location:`, copyError);
          vscode.window.showErrorMessage(`Failed to copy file from board to temp location: ${copyError?.message || copyError}`);
        }
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.downloadFileFromBoard", async (node?: Esp32Node) => {
      node = selectedBoardNode(node);
      if (!node) return;
      if (node.kind !== "file") return;
      const ws = vscode.workspace.workspaceFolders?.[0];
      if (!ws) {
        vscode.window.showErrorMessage("No workspace folder open");
        return;
      }
      if (isReplOpen()) {
        await disconnectReplTerminal();
        await new Promise(r => setTimeout(r, 400));
      }
      const rootPath = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.rootPath", "/");
      const rel = toLocalRelative(node.path, rootPath);
      const abs = path.join(getSyncRoot(ws), ...rel.split("/"));
      try {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await withAutoSuspend(() => mp.cpFromDevice(node.path, abs));
        tree.addNode(node.path, false);
        vscode.window.showInformationMessage(`Downloaded to ${rel}`);
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
        await vscode.window.showTextDocument(doc, { preview: false });
      } catch (err: any) {
        vscode.window.showErrorMessage(`Download failed: ${err?.message ?? String(err)}`);
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.mkdir", async (node?: Esp32Node) => {
      const base = node?.kind === "dir" ? node.path : (node ? path.posix.dirname(node.path) : "/");
      const name = await vscode.window.showInputBox({ prompt: "New folder name", validateInput: v => v ? undefined : "Required" });
      if (!name) return;
      const target = base === "/" ? `/${name}` : `${base}/${name}`;
      await withAutoSuspend(() => mp.mkdir(target));
      tree.addNode(target, true);
    }),
    vscode.commands.registerCommand("mpyWorkbench.deleteAllBoard", async () => {
      const rootPath = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.rootPath", "/");
      const warn = await vscode.window.showWarningMessage(
        `This will DELETE ALL files and folders under '${rootPath}' on the board. This cannot be undone.`,
        { modal: true },
        "Delete All"
      );
      if (warn !== "Delete All") return;
      
      // Show detailed progress
      await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: `Deleting all files from ${rootPath}...`,
        cancellable: false
      }, async (progress, token) => {
        progress.report({ increment: 0, message: "Scanning board files..." });
        
        try {
          // Get list of files to show progress
          const items = await withAutoSuspend(() => mp.listTreeStats(rootPath));
          const totalItems = items.length;
          
          if (totalItems === 0) {
            progress.report({ increment: 100, message: "No files to delete!" });
            vscode.window.showInformationMessage(`Board: No files found under ${rootPath}`);
            return;
          }
          
          progress.report({ increment: 20, message: `Found ${totalItems} items to delete...` });
          
          // Delete everything under rootPath
          const result = await withAutoSuspend(() => mp.deleteAllInPath(rootPath));
          forgetBoardSha();
          
          progress.report({ increment: 80, message: "Verifying deletion..." });
          
          // Verificar lo que queda
          const remaining = await withAutoSuspend(() => mp.listTreeStats(rootPath));
          
          progress.report({ increment: 100, message: "Deletion complete!" });
          
          // Reportar resultados
          const deletedCount = (result as any).deleted_count ?? result.deleted.length;
          const errorCount = (result as any).error_count ?? result.errors.length;
          const remainingCount = remaining.length;
          
          if (errorCount > 0) {
            log.warn("Delete errors:", result.errors);
            vscode.window.showWarningMessage(
              `Board: deleted ${deletedCount} items, but ${errorCount} could not be deleted and ${remainingCount} remain. See MPY Workbench: Show Log.`
            );
          } else if (remainingCount > 0) {
            vscode.window.showWarningMessage(
              `Board: Deleted ${deletedCount} items, but ${remainingCount} system files remain (this is normal).`
            );
          } else {
            vscode.window.showInformationMessage(
              `Board: Successfully deleted all ${deletedCount} files and folders under ${rootPath}`
            );
          }
          
        } catch (error: any) {
          progress.report({ increment: 100, message: "Deletion failed!" });
          vscode.window.showErrorMessage(`Failed to delete files from board: ${error?.message ?? String(error)}`);
        }
      });
      // Update tree without relisting: leave root directory empty in cache
      tree.resetDir(rootPath);
    }),
    vscode.commands.registerCommand("mpyWorkbench.deleteAllBoardFromView", async () => {
      await vscode.commands.executeCommand("mpyWorkbench.deleteAllBoard");
    }),
    // View wrappers: run commands without pre-ops (no kill/Ctrl-C)
    vscode.commands.registerCommand("mpyWorkbench.runFromView", async (cmd: string, ...args: any[]) => {
      try { await runSkippingIdle(() => vscode.commands.executeCommand(cmd, ...args)); } catch (e) {
        const msg = (e as any)?.message ?? String(e);
  vscode.window.showErrorMessage(`Board command failed: ${msg}`);
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.syncBaselineFromView", async () => { await runSkippingIdle(() => vscode.commands.executeCommand("mpyWorkbench.syncBaseline")); }),
    vscode.commands.registerCommand("mpyWorkbench.syncBaselineFromBoardFromView", async () => { await runSkippingIdle(() => vscode.commands.executeCommand("mpyWorkbench.syncBaselineFromBoard")); }),
    vscode.commands.registerCommand("mpyWorkbench.runActiveFileFromView", async () => { await runSkippingIdle(() => vscode.commands.executeCommand("mpyWorkbench.runActiveFile")); }),
    vscode.commands.registerCommand("mpyWorkbench.openReplFromView", async () => { await runSkippingIdle(() => vscode.commands.executeCommand("mpyWorkbench.openRepl")); }),

    // Context-menu commands of the board Files view. They are declared in package.json
    // and were unregistered by mistake in fbb4a16, which made the menu entries fail
    // with "command not found".
    vscode.commands.registerCommand("mpyWorkbench.newFileBoardAndLocal", async () => {
      const ws = vscode.workspace.workspaceFolders?.[0];
      if (!ws) { vscode.window.showErrorMessage("No workspace folder open"); return; }
      const rootPath = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.rootPath", "/");
      const filename = await vscode.window.showInputBox({
        prompt: "New file name (relative to project root)",
        placeHolder: "main.py, lib/utils.py, ...",
        validateInput: validateRelativeName
      });
      if (!filename) return;
      const rel = normalizeRelativeName(filename);
      const abs = path.join(getSyncRoot(ws), ...rel.split("/"));
      try {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, "", { flag: "wx" });
      } catch (e: any) {
        if (e.code !== "EEXIST") {
          vscode.window.showErrorMessage("Could not create file: " + e.message);
          return;
        }
      }
      const doc = await vscode.workspace.openTextDocument(abs);
      await vscode.window.showTextDocument(doc, { preview: false });
      // Upload to the board on first save (unless ignored), even with auto-sync off:
      // the file was created in Board Files. With auto-sync on, the save handler
      // uploads it, so this one does not upload it a second time.
      const stopWatching = () => { saveDisposable.dispose(); closeDisposable.dispose(); };
      const closeDisposable = vscode.workspace.onDidCloseTextDocument((closed) => {
        if (closed.uri.fsPath === abs) stopWatching();
      });
      const saveDisposable = vscode.workspace.onDidSaveTextDocument(async (savedDoc) => {
        if (savedDoc.uri.fsPath !== abs) return;
        stopWatching();
        if (await autoSyncTarget(savedDoc)) return;
        const devicePath = toDevicePath(rel, rootPath);
        try {
          const matcher = await createIgnoreMatcher(ws.uri.fsPath);
          if (matcher(rel, false)) {
            vscode.window.showInformationMessage(`File saved (ignored for upload): ${rel}`);
            return;
          }
          await withAutoSuspend(() => mp.cpToDevice(abs, devicePath));
          tree.addNode(devicePath, false);
          vscode.window.showInformationMessage(`File saved locally and uploaded to board: ${rel}`);
        } catch (err: any) {
          vscode.window.showWarningMessage(`File saved locally but upload to board failed: ${err?.message ?? String(err)}`);
        }
      });
      context.subscriptions.push(saveDisposable, closeDisposable);
    }),
    vscode.commands.registerCommand("mpyWorkbench.openFileFromLocal", async (node?: Esp32Node) => {
      node = selectedBoardNode(node);
      if (!node) return;
      if (node?.kind !== "file") return;
      const abs = deviceToLocalAbs(node.path);
      if (!abs) { vscode.window.showErrorMessage("No workspace folder open"); return; }
      try {
        await fs.access(abs);
        const doc = await vscode.workspace.openTextDocument(abs);
        await vscode.window.showTextDocument(doc, { preview: true });
      } catch {
        vscode.window.showErrorMessage(`File not found in local workspace: ${abs}`);
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.syncFileLocalToBoard", async (node?: Esp32Node) => {
      node = selectedBoardNode(node);
      if (!node) return;
      if (node?.kind !== "file") return;
      const abs = deviceToLocalAbs(node.path);
      if (!abs) { vscode.window.showErrorMessage("No workspace folder open"); return; }
      try {
        try {
          await fs.access(abs);
        } catch {
          const pick = await vscode.window.showWarningMessage(`Local file not found: ${abs}. Download from board first?`, { modal: true }, "Download");
          if (pick !== "Download") return;
          await fs.mkdir(path.dirname(abs), { recursive: true });
          await withAutoSuspend(() => mp.cpFromDevice(node.path, abs));
        }
        await withAutoSuspend(() => mp.cpToDevice(abs, node.path));
        tree.addNode(node.path, false);
        vscode.window.showInformationMessage(`Synced local → board: ${node.path}`);
      } catch (err: any) {
        vscode.window.showErrorMessage(`Sync failed: ${err?.message ?? String(err)}`);
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.syncFileBoardToLocal", async (node?: Esp32Node) => {
      node = selectedBoardNode(node);
      if (!node) return;
      if (node?.kind !== "file") return;
      const abs = deviceToLocalAbs(node.path);
      if (!abs) { vscode.window.showErrorMessage("No workspace folder open"); return; }
      try {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await withAutoSuspend(() => mp.cpFromDevice(node.path, abs));
        tree.addNode(node.path, false);
        vscode.window.showInformationMessage(`Synced board → local: ${node.path}`);
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
        await vscode.window.showTextDocument(doc, { preview: false });
      } catch (err: any) {
        vscode.window.showErrorMessage(`Sync failed: ${err?.message ?? String(err)}`);
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.compareWithBoard", async (node?: Esp32Node) => {
      node = selectedBoardNode(node);
      if (!node || node.kind !== "file") return;
      const abs = deviceToLocalAbs(node.path);
      if (!abs) { vscode.window.showErrorMessage("No workspace folder open"); return; }
      // The board copy goes to a temporary file; the diff shows it next to the local one
      const tmp = vscode.Uri.joinPath(context.globalStorageUri, "compare", `${Date.now()}`, path.posix.basename(node.path));
      try {
        await fs.mkdir(path.dirname(tmp.fsPath), { recursive: true });
        await withAutoSuspend(() => mp.cpFromDevice(node!.path, tmp.fsPath));
        await vscode.commands.executeCommand("vscode.diff", tmp, vscode.Uri.file(abs), `${node.name} (board ↔ this computer)`);
      } catch (err: any) {
        vscode.window.showErrorMessage(`Could not read ${node.path} from the board: ${err?.message ?? String(err)}`);
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.delete", async (node?: Esp32Node) => {
      node = selectedBoardNode(node);
      if (!node) return;
      if (!node) return;
      const ok = await vscode.window.showWarningMessage(`Delete ${node.path} from board?`, { modal: true }, "Delete");
      if (ok !== "Delete") return;
      await deleteFromBoardWithProgress(node);
    }),
    vscode.commands.registerCommand("mpyWorkbench.deleteBoardAndLocal", async (node?: Esp32Node) => {
      node = selectedBoardNode(node);
      if (!node) return;
      if (!node) return;
      const ok = await vscode.window.showWarningMessage(`Delete ${node.path} from board AND local workspace?`, { modal: true }, "Delete");
      if (ok !== "Delete") return;
      const deleted = await deleteFromBoardWithProgress(node);
      if (!deleted) return; // keep the local copy if the board delete failed
      const abs = deviceToLocalAbs(node.path);
      if (abs) {
        try {
          await vscode.workspace.fs.delete(vscode.Uri.file(abs), { recursive: true, useTrash: true });
        } catch { /* not present locally */ }
        localFilesTree.refreshTree();
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.newFileInTree", async (node?: Esp32Node) => {
      node = selectedBoardNode(node, false);
      const baseDevice = node ? (node.kind === "dir" ? node.path : path.posix.dirname(node.path)) : "/";
      const newName = await vscode.window.showInputBox({
        prompt: `New file name (in ${baseDevice})`,
        placeHolder: "filename.ext or subfolder/filename.ext",
        validateInput: validateRelativeName
      });
      if (!newName) return;
      const devicePath = path.posix.join(baseDevice, normalizeRelativeName(newName));
      const localPath = deviceToLocalAbs(devicePath);
      if (!localPath) { vscode.window.showErrorMessage("No workspace folder open"); return; }
      try {
        await fs.mkdir(path.dirname(localPath), { recursive: true });
        await fs.writeFile(localPath, "", { flag: "wx" });
      } catch (err: any) {
        if (err?.code !== "EEXIST") {
          vscode.window.showErrorMessage(`Error creating file: ${err?.message ?? err}`);
          return;
        }
      }
      try {
        await withAutoSuspend(() => mp.uploadReplacing(localPath, devicePath));
        tree.addNode(devicePath, false);
        vscode.window.showInformationMessage(`File created: ${devicePath}`);
      } catch (err: any) {
        vscode.window.showWarningMessage(`File created locally but upload to board failed: ${err?.message ?? err}`);
      }
      localFilesTree.refreshTree();
    }),
    vscode.commands.registerCommand("mpyWorkbench.newFolderInTree", async (node?: Esp32Node) => {
      node = selectedBoardNode(node, false);
      const baseDevice = node ? (node.kind === "dir" ? node.path : path.posix.dirname(node.path)) : "/";
      const newName = await vscode.window.showInputBox({
        prompt: `New folder name (in ${baseDevice})`,
        placeHolder: "folder or subfolder/name",
        validateInput: validateRelativeName
      });
      if (!newName) return;
      const devicePath = path.posix.join(baseDevice, normalizeRelativeName(newName));
      try {
        await withAutoSuspend(() => mp.mkdir(devicePath));
        tree.addNode(devicePath, true);
        const localPath = deviceToLocalAbs(devicePath);
        if (localPath) await fs.mkdir(localPath, { recursive: true });
        localFilesTree.refreshTree();
        vscode.window.showInformationMessage(`Folder created: ${devicePath}`);
      } catch (err: any) {
        vscode.window.showErrorMessage(`Error creating folder: ${err?.message ?? err}`);
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.renameNode", async (node?: Esp32Node) => {
      node = selectedBoardNode(node);
      if (!node) return;
      if (!node) return;
      const oldPath = node.path;
      const base = path.posix.dirname(oldPath);
      const oldName = path.posix.basename(oldPath);
      const newName = await vscode.window.showInputBox({
        prompt: `New name for ${oldName}`,
        value: oldName,
        validateInput: v => {
          if (!v || v === oldName) return "Name must be different and not empty";
          if (v.includes("/") || v.includes("\\") || v === "." || v === "..") return "Invalid name";
          return undefined;
        }
      });
      if (!newName || newName === oldName) return;
      const newPath = base === "/" ? `/${newName}` : `${base}/${newName}`;
      try {
        await withAutoSuspend(() => mp.mvOnDevice(oldPath, newPath));
      } catch (err: any) {
        vscode.window.showErrorMessage(`Error renaming on board: ${err?.message ?? err}`);
        return;
      }
      // Rename the local copy too, if there is one
      const localOld = deviceToLocalAbs(oldPath);
      const localNew = deviceToLocalAbs(newPath);
      if (localOld && localNew) {
        try { await fs.rename(localOld, localNew); } catch { /* not present locally */ }
        localFilesTree.refreshTree();
      }
      tree.removeNode(oldPath);
      forgetBoardSha(oldPath);
      tree.addNode(newPath, node.kind === "dir");
      vscode.window.showInformationMessage(`Renamed: ${oldPath} → ${newPath}`);
    })
  );
  /**
   * Auto-upload on save: if the file is inside a workspace, push it to the board path
   * mapped by mpyWorkbench.rootPath. Returns once the upload finished or failed.
   * `quiet` (used by Run file) skips the "Board busy" prompt: Run file checks the
   * board copy itself right after and offers to upload it.
   */
  /**
   * Board path an auto-sync save of `doc` goes to, or undefined when auto-sync does
   * not apply (project not initialized, auto-sync off, outside localRoot, ignored).
   */
  async function autoSyncTarget(doc: vscode.TextDocument, notice = false): Promise<string | undefined> {
    const ws = vscode.workspace.getWorkspaceFolder(doc.uri);
    if (!ws) return undefined;
    // Only create .mpy-workbench directory if workspace is initialized
    const initialized = await isLocalSyncInitialized();
    if (!initialized) return undefined;
    // ensure project config folder exists
    await ensureMpyWorkbenchDir(ws.uri.fsPath);
    const enabled = await workspaceAutoSyncEnabled(ws.uri.fsPath);
    if (!enabled) {
      const now = Date.now();
      if (notice && now - lastLocalOnlyNotice > 5000) {
        vscode.window.setStatusBarMessage("Board: Auto sync disabled — saved locally only (workspace)", 3000);
        lastLocalOnlyNotice = now;
      }
      return undefined; // save locally only
    }
    const rootPath = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.rootPath", "/");
    const rel = syncRelative(getSyncRoot(ws), doc.uri.fsPath);
    if (!rel) return undefined; // outside mpyWorkbench.localRoot: nothing to upload
    try {
      const matcher = await createIgnoreMatcher(ws.uri.fsPath);
      if (matcher(rel, false)) return undefined; // Skip auto-upload for ignored files
    } catch {}
    return toDevicePath(rel, rootPath);
  }

  /** False when the selected port is a device file that is not there (board unplugged). */
  async function selectedPortExists(): Promise<boolean | undefined> {
    const port = vscode.workspace.getConfiguration().get<string>("mpyWorkbench.connect", "auto") || "auto";
    if (!port.startsWith("/dev/")) return undefined; // auto, or a Windows COM port
    try { await fs.access(port); return true; } catch { return false; }
  }

  /** Keeps a save that could not be uploaded, and says why (unless `quiet`). */
  async function reportAutoUploadFailure(failed: PendingUpload[], error: unknown, quiet: boolean): Promise<void> {
    for (const item of failed) pending.add(item);
    if (quiet || failed.length === 0) return;
    const what = failed.length === 1 ? failed[0].rel : `${failed.length} files`;
    const message = uploadFailureMessage(what, error, { plural: failed.length > 1, portExists: await selectedPortExists() });
    const choice = await vscode.window.showWarningMessage(message, "Upload now");
    if (choice === "Upload now") await flushPendingUploads(true);
  }

  /**
   * Saves that arrive together (Save All) are uploaded together: many small files in
   * few mpremote processes instead of one process each. A single save waits only
   * SAVE_BATCH_MS for others before it uploads.
   */
  const SAVE_BATCH_MS = 40;
  type QueuedSave = { doc: vscode.TextDocument; quiet: boolean; done: () => void };
  let saveQueue: QueuedSave[] = [];
  let saveTimer: NodeJS.Timeout | undefined;

  /** Uploads a saved document when auto-sync applies. Resolves once its upload finished or failed. */
  function autoUploadSaved(doc: vscode.TextDocument, quiet = false): Promise<void> {
    return new Promise<void>(done => {
      saveQueue.push({ doc, quiet, done });
      if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = undefined; void drainSaveQueue(); }, SAVE_BATCH_MS);
    });
  }

  async function drainSaveQueue(): Promise<void> {
    const queued = saveQueue;
    saveQueue = [];
    try {
      // The same file saved twice is uploaded once
      const byUri = new Map<string, vscode.TextDocument>();
      for (const q of queued) byUri.set(q.doc.uri.toString(), q.doc);
      const quiet = queued.every(q => q.quiet);
      const items: PendingUpload[] = [];
      for (const doc of byUri.values()) {
        const ws = vscode.workspace.getWorkspaceFolder(doc.uri);
        if (!ws) continue;
        const devicePath = await autoSyncTarget(doc, true);
        if (!devicePath) continue;
        items.push({ localPath: doc.uri.fsPath, devicePath, rel: syncRelative(getSyncRoot(ws), doc.uri.fsPath) ?? devicePath });
      }
      if (items.length > 0) {
        if (programRunning() || runOnSave.busy) await runOnSave.saved(items.map(item => ({ item, quiet })));
        else await uploadSaved(items, quiet);
      }
    } catch (e) {
      log.error("Auto-upload failed:", e);
    } finally {
      for (const q of queued) q.done();
    }
  }

  /** Uploads saved files; returns the ones that failed (kept as pending). */
  function uploadSaved(items: PendingUpload[], quiet: boolean): Promise<PendingUpload[]> {
    return items.length === 1 ? uploadSavedOne(items[0], quiet) : uploadSavedMany(items, quiet);
  }

  // While a program started with Run file is running, saving restarts it with the new
  // code: stop, upload what changed, run it again (needs the board link)
  function programRunning(): boolean {
    return mp.boardLinkEnabled() && mp.currentBoardLink()?.mode === "run" && !!getLastRunFile();
  }
  const runOnSave = new RunOnSave<{ item: PendingUpload; quiet: boolean }>({
    stop: () => abortRunFileTerminal(),
    upload: async saves => {
      const failed = await uploadSaved(saves.map(x => x.item), saves.every(x => x.quiet));
      return saves.filter(x => failed.includes(x.item));
    },
    run: () => rerunLastFile(),
    isRunning: programRunning,
  });

  async function uploadSavedOne(item: PendingUpload, quiet: boolean): Promise<PendingUpload[]> {
    syncIndicator.begin();
    try {
      const sha = createHash("sha256").update(await fs.readFile(item.localPath)).digest("hex");
      await withAutoSuspend(() => mp.cpToDevice(item.localPath, item.devicePath));
      rememberBoardSha(item.devicePath, sha);
      syncIndicator.end(item.rel);
      tree.addNode(item.devicePath, false);
      pending.remove(item.devicePath);
      return [];
    } catch (e) {
      syncIndicator.end(item.rel, shortError(e));
      log.error(`Auto-upload failed for ${item.rel}:`, e);
      // Keep the change so it reaches the board later instead of being lost
      await reportAutoUploadFailure([item], e, quiet);
      return [item];
    }
  }

  async function uploadSavedMany(items: PendingUpload[], quiet: boolean): Promise<PendingUpload[]> {
    for (const _ of items) syncIndicator.begin();
    const shas = new Map<string, string>();
    let result: mp.BatchCopyResult;
    try {
      for (const i of items) shas.set(i.devicePath, createHash("sha256").update(await fs.readFile(i.localPath)).digest("hex"));
      result = await withAutoSuspend(async () => {
        // Files not seen on the board in this session may be in new folders: create
        // them first in one call (a batch with a missing folder fails and is then
        // retried file by file, which took 8.7 s instead of 2.6 s for 6 files)
        const unknown = items.filter(i => !knowsBoardFile(i.devicePath)).map(i => i.devicePath);
        if (unknown.length > 0) await mp.makeFoldersFor(unknown);
        // Large files still go one by one (delta or compressed)
        return mp.cpManyToDevice(items.map(i => ({ local: i.localPath, device: i.devicePath })), undefined, true);
      });
    } catch (e) {
      for (const i of items) syncIndicator.end(i.rel, shortError(e));
      log.error(`Auto-upload of ${items.length} files failed:`, e);
      await reportAutoUploadFailure(items, e, quiet);
      return items;
    }
    const failedErr = new Map(result.failed.map(f => [f.file, f.error]));
    const failed: PendingUpload[] = [];
    for (const i of items) {
      const err = failedErr.get(i.devicePath);
      if (err !== undefined) {
        syncIndicator.end(i.rel, shortError(err));
        log.error(`Auto-upload failed for ${i.rel}: ${err}`);
        failed.push(i);
        continue;
      }
      rememberBoardSha(i.devicePath, shas.get(i.devicePath)!);
      syncIndicator.end(i.rel);
      tree.addNode(i.devicePath, false);
      pending.remove(i.devicePath);
    }
    log.info(`Auto-sync: uploaded ${items.length - failed.length} of ${items.length} saved files together`);
    if (failed.length > 0) await reportAutoUploadFailure(failed, new Error(result.failed[0].error), quiet);
    return failed;
  }
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(async (doc) => {
      if (savedByRun.delete(doc.uri.toString())) return;
      await autoUploadSaved(doc);
    }),
    vscode.window.onDidCloseTerminal((terminal) => {
      if (terminal.name === "ESP32 REPL") {
        // replTerminal is now managed in mpremoteCommands.ts
      }
      clearRunFileTerminalIf(terminal);
    })
  );
  // Command to toggle workspace-level autosync setting
  context.subscriptions.push(vscode.commands.registerCommand('mpyWorkbench.toggleWorkspaceAutoSync', async () => {
    try {
      const ws = getWorkspaceFolder();
      const cfg = await readWorkspaceConfig(ws.uri.fsPath);
      const current = !!cfg.autoSyncOnSave;
      cfg.autoSyncOnSave = !current;
      await writeWorkspaceConfig(ws.uri.fsPath, cfg);
      vscode.window.showInformationMessage(`Workspace auto-sync on save is now ${cfg.autoSyncOnSave ? 'ENABLED' : 'DISABLED'}`);
  try { await refreshAutoSyncStatus(); } catch {}
      setTimeout(() => syncTree.refreshTree(), 0);
    } catch (e) {
      vscode.window.showErrorMessage('Failed to toggle workspace auto-sync: ' + String(e));
    }
  }));
}

export function deactivate() {
  log.dispose();
}
