
import * as vscode from "vscode";
import { FilesTree, FileNode, LocalFileNode } from "./filesView";
import { SyncSummary, planOnConnect } from "./fileStatus";
import { ActionsTree } from "./actions";
import { SyncTree } from "./syncView";
import { Esp32Node } from "./types";
import * as mp from "./mpremote";
import { runMpremote } from "./mpremote";
import * as path from "node:path";
import * as fs from "node:fs/promises";
import { buildManifest, defaultIgnorePatterns, createIgnoreMatcher, entryKind, isSymlink } from "./sync";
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
  setBoardShaStore,
  setCurrentBoard,
  onBoardChanged,
  currentBoardId,
  rememberedBoardSha,
  reloadBoardSha,
  getConfiguredDevice
} from "./mpremoteCommands";
import { RunOnSave } from "./runOnSave";
import { clearPythonCache, checkMpremoteAvailability, choosePythonInterpreter, describePython, installMpremote } from "./pythonInterpreter";
import { log } from "./logger";
import { initBoardTerminal } from "./boardTerminal";
import { syncRelative } from "./syncRoot";
import { PendingUploads, PendingUpload } from "./pendingUploads";
import { SyncIndicator, shortError, uploadFailureMessage } from "./syncIndicator";
import { BoardMode, BoardState, boardMenuItems, boardStatusView, resolveAutoSync } from "./boardStatus";
import { needsDownload, needsUpload } from "./batchTransfer";
import { MIN_COMPRESS_BYTES } from "./compressedUpload";
import { countSuccess, readReviewState, shouldAskForReview, afterReviewAnswer, REVIEW_URL } from "./reviewPrompt";
import { createHash } from "node:crypto";
import { readBase, readSyncedFile, recordOf, writeSyncedFile } from "./syncedRecord";
import { installMicroPython } from "./firmwareInstall";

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

  // Helper for delays in retry logic
  const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

  // Workspace-level config and manifest stored in .mpy-workbench/
  const MPY_WORKBENCH_DIR = '.mpy-workbench';
  const MPY_CONFIG_FILE = 'config.json';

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

  // Auto-sync on save for this project: kept by VS Code (workspaceState); then the
  // .mpy-workbench/config.json of older versions; then the global setting, only in
  // folders that have .mpy-workbench (resolveAutoSync in boardStatus.ts).
  const AUTO_SYNC_KEY = "mpyWorkbench.autoSyncOnSave";
  async function workspaceAutoSyncEnabled(wsPath: string): Promise<boolean> {
    const stored = context.workspaceState.get<boolean>(AUTO_SYNC_KEY);
    if (typeof stored === 'boolean') return stored;
    const cfg = await readWorkspaceConfig(wsPath);
    let hasWorkbenchDir = false;
    try { await fs.access(path.join(wsPath, MPY_WORKBENCH_DIR)); hasWorkbenchDir = true; } catch { /* other project */ }
    return resolveAutoSync({
      stored,
      legacy: typeof cfg.autoSyncOnSave === 'boolean' ? cfg.autoSyncOnSave : undefined,
      global: vscode.workspace.getConfiguration().get<boolean>('mpyWorkbench.autoSyncOnSave', false),
      hasWorkbenchDir,
    });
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
    let mpremoteReady = false;
    try {
      const py = await describePython(vscode.workspace.workspaceFolders?.[0]);
      mpremoteReady = py.runs && !!py.mpremoteVersion;
    } catch { /* no usable Python */ }
    await vscode.commands.executeCommand("setContext", "mpyWorkbench.mpremoteReady", mpremoteReady);
    // Rows at the top of Files: Install mpremote / Choose Python
    tree.setSetupState({ mpremoteReady });
    void refreshAutoSyncStatus();
  }
  context.subscriptions.push(vscode.commands.registerCommand("mpyWorkbench.installMpremote", async () => {
    const py = await describePython(vscode.workspace.workspaceFolders?.[0]);
    await installMpremote(py.path);
    clearPythonCache();
    await updateSetupContext();
  }));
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
  const syncTree = new SyncTree(async () => { const ws = vscode.workspace.workspaceFolders?.[0]; return !!ws && await workspaceAutoSyncEnabled(ws.uri.fsPath); });
  const syncView = vscode.window.createTreeView("mpyWorkbenchSyncView", { treeDataProvider: syncTree });

  let lastLocalOnlyNotice = 0;

  // One status bar item for the board: port, what it is doing and how auto-sync went.
  // Clicking it opens a menu with the usual next actions (boardStatus.ts).
  const boardStatus = vscode.window.createStatusBarItem("mpyWorkbench.board", vscode.StatusBarAlignment.Right, 100);
  boardStatus.name = "MPY Workbench Board";
  boardStatus.command = "mpyWorkbench.boardMenu";
  context.subscriptions.push(boardStatus);
  // Two dots that show whether the last save reached the board (#41)
  const syncIndicator = new SyncIndicator();
  context.subscriptions.push(syncIndicator.onDidChange(() => { void refreshAutoSyncStatus(); }));
  // Operations with the board waiting or running (withAutoSuspend): shown as a spinner
  let opsInFlight = 0;
  // Follow what the board link is doing (idle, running a program, REPL)
  const followLink = (l: { onMode(cb: (m: string) => void): { dispose(): void } }) => {
    context.subscriptions.push(l.onMode(() => { void refreshAutoSyncStatus(); }));
    void refreshAutoSyncStatus();
  };
  context.subscriptions.push(mp.onBoardLinkCreated(l => followLink(l)));
  const openLink = mp.currentBoardLink();
  if (openLink) followLink(openLink);

  // Files whose auto-upload failed (usually because a running program holds the
  // port). They are uploaded before the next "Run file", after "Stop", or with
  // "Upload pending files" (#26). Persisted per workspace.
  const PENDING_KEY = "mpyWorkbench.pendingUploads";
  const pending = new PendingUploads({
    load: () => context.workspaceState.get<PendingUpload[]>(PENDING_KEY),
    save: items => context.workspaceState.update(PENDING_KEY, items)
  });

  // What each board and the project held when they last matched, kept between sessions
  // and shared with the Claude plugin in .mpy-workbench/synced.json: a file that differs
  // shows which side changed. One record per board (its unique id, read with the board's
  // files). Before the project is initialized it lives in the workspace state (older
  // versions kept only the hashes there, for whatever board was plugged in).
  const BOARD_SHA_KEY = "mpyWorkbench.uploadedHashes";
  const LAST_BOARD_KEY = "mpyWorkbench.lastBoardId";
  const wsDir = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  setBoardShaStore({
    load: board => {
      const dir = wsDir();
      const file = dir ? readSyncedFile(dir) : undefined;
      const own = file ? recordOf(file, board) : {};
      if (file && board && file.boards[board]) return own;
      // No record of this board in the file yet: the old workspace-state hashes still count
      const out: Record<string, [string, number]> = {};
      const legacy = context.workspaceState.get<Record<string, string | [string, number]>>(BOARD_SHA_KEY) ?? {};
      for (const [k, v] of Object.entries(legacy)) out[k] = typeof v === "string" ? [v, -1] : v;
      return { ...out, ...own };
    },
    save: (board, updates, removed, all) => {
      const dir = wsDir();
      // Keep the bytes of each recorded file, for merging when both sides change later
      const files: Record<string, string> = {};
      for (const dev of Object.keys(updates)) { const abs = deviceToLocalAbs(dev); if (abs) files[dev] = abs; }
      if (!dir || !writeSyncedFile(dir, board, updates, removed, files)) void context.workspaceState.update(BOARD_SHA_KEY, all);
    }
  }, context.workspaceState.get<string>(LAST_BOARD_KEY));
  context.subscriptions.push(mp.onBoardIdentified(id => setCurrentBoard(id)));
  context.subscriptions.push(onBoardChanged(id => {
    void context.workspaceState.update(LAST_BOARD_KEY, id);
    log.info(`Board ${id} identified: comparing with its own record`);
    tree.refreshMarks();
  }));
  {
    // The plugin writes the same file: take its changes, then redraw the marks
    const ws0 = vscode.workspace.workspaceFolders?.[0];
    if (ws0) {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(ws0, ".mpy-workbench/synced.json"));
      const reload = () => { reloadBoardSha(); tree.refreshMarks(); };
      watcher.onDidChange(reload); watcher.onDidCreate(reload);
      context.subscriptions.push(watcher);
    }
  }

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
    const autoSync = await workspaceAutoSyncEnabled(ws.uri.fsPath);
    const plan = planOnConnect(s, autoSync, rel => { const at = tree.locate(rel); return !!at && pending.has(at.devicePath); });
    if (plan.auto.length > 0) {
      log.info(`Board connected: uploading ${plan.auto.length} file(s) saved while it was away:`, plan.auto);
      const failed = await uploadSaved(toItems(plan.auto), true);
      if (failed.length === 0) vscode.window.setStatusBarMessage(`Board: uploaded ${files(plan.auto.length)} saved while it was away`, 6000);
    }
    void offerBoardOnly(s.boardOnly);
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
  /**
   * Files only on the board that were never synced: usually written by a program running
   * there (logs, data). Each one is mentioned once; it can be brought into the project or
   * left on the board and ignored (.mpyignore), which stops it showing as "only on the board".
   */
  const REPORTED_KEY = "mpyWorkbench.reportedBoardOnly";
  async function offerBoardOnly(rels: string[]): Promise<void> {
    const seen = new Set(context.workspaceState.get<string[]>(REPORTED_KEY) ?? []);
    const fresh = rels.filter(r => !seen.has(r));
    if (fresh.length === 0) return;
    for (const r of fresh) seen.add(r);
    void context.workspaceState.update(REPORTED_KEY, [...seen].slice(-500));
    const names = fresh.slice(0, 3).join(", ") + (fresh.length > 3 ? ` and ${fresh.length - 3} more` : "");
    const one = fresh.length === 1;
    const choice = await vscode.window.showInformationMessage(
      `${one ? "A file" : `${fresh.length} files`} on the board ${one ? "is" : "are"} not in this project (written by a program on the board?): ${names}.`,
      "Download", "Keep Only on Board", "Show Files");
    if (choice === "Download") await downloadBoardFiles(fresh);
    else if (choice === "Keep Only on Board") await ignoreOnBoard(fresh.map(rel => ({ rel, isDir: false })));
    else if (choice === "Show Files") await vscode.commands.executeCommand("mpyWorkbenchFsView.focus");
  }

  /** Copies board files into the project (same paths); each counts as synced. */
  async function downloadBoardFiles(rels: string[]): Promise<void> {
    const done: string[] = [];
    for (const rel of rels) {
      const at = tree.locate(rel);
      if (!at) continue;
      try {
        await fs.mkdir(path.dirname(at.localPath), { recursive: true });
        await withAutoSuspend(() => mp.cpFromDevice(at.devicePath, at.localPath));
        const bytes = await fs.readFile(at.localPath);
        rememberBoardSha(at.devicePath, createHash("sha256").update(bytes).digest("hex"), bytes.length);
        tree.addNode(at.devicePath, false);
        done.push(rel);
      } catch (err: any) {
        vscode.window.showErrorMessage(`Could not download ${at.devicePath}: ${err?.message ?? String(err)}`);
        break;
      }
    }
    if (done.length) vscode.window.setStatusBarMessage(`Board: downloaded ${done.join(", ")}`, 6000);
  }

  /** Adds board files or folders to .mpy-workbench/.mpyignore: they stay on the board and are not reported. */
  async function ignoreOnBoard(items: { rel: string; isDir: boolean }[]): Promise<void> {
    const ws = vscode.workspace.workspaceFolders?.[0];
    if (!ws || items.length === 0) return;
    await ensureWorkbenchIgnoreFile(ws.uri.fsPath);
    const file = path.join(ws.uri.fsPath, MPY_WORKBENCH_DIR, ".mpyignore");
    let text = "";
    try { text = await fs.readFile(file, "utf8"); } catch { /* new */ }
    const have = new Set(text.split(/\r?\n/).map(l => l.trim()));
    const lines = items.map(i => "/" + i.rel + (i.isDir ? "/" : "")).filter(l => !have.has(l));
    if (lines.length === 0) return;
    const head = text && !text.endsWith("\n") ? "\n" : "";
    await fs.appendFile(file, head + "# Kept only on the board (written there)\n" + lines.join("\n") + "\n");
    vscode.window.setStatusBarMessage(`Kept only on the board: ${items.map(i => i.rel).join(", ")} (in .mpyignore)`, 6000);
    tree.refreshAll();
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
  context.subscriptions.push(pending.onDidChange(() => { void refreshAutoSyncStatus(); }));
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
      const bytes = await fs.readFile(item.localPath);
      const sha = createHash("sha256").update(bytes).digest("hex");
      await withAutoSuspend(() => mp.cpToDevice(item.localPath, item.devicePath));
      // Run file can then skip its board check for this file
      rememberBoardSha(item.devicePath, sha, bytes.length);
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

  /** Current state shown by the board item and its menu. */
  async function currentBoardState(): Promise<BoardState> {
    const port = getConfiguredDevice();
    const ws = vscode.workspace.workspaceFolders?.[0];
    const hasFolder = !!ws;
    const autoSync = !!ws && await workspaceAutoSyncEnabled(ws.uri.fsPath);
    const linkEnabled = mp.boardLinkEnabled();
    const link = mp.currentBoardLink();
    const mode: BoardMode = linkEnabled && link && link.port === port ? link.mode : undefined;
    return { port, mode, linkEnabled, hasFolder, autoSync, sync: syncIndicator.view(), busy: opsInFlight, pending: pending.size };
  }

  // Several refreshes can overlap (an upload ends while the mode changes): only the
  // latest one is shown. The Sync utilities row follows auto-sync changes from anywhere.
  let statusRefreshes = 0;
  let shownAutoSync: boolean | undefined;
  async function refreshAutoSyncStatus() {
    const seq = ++statusRefreshes;
    try {
      const st = await currentBoardState();
      if (seq !== statusRefreshes) return;
      if (st.autoSync !== shownAutoSync) {
        if (shownAutoSync !== undefined) syncTree.refreshTree();
        shownAutoSync = st.autoSync;
      }
      if (!st.autoSync) syncIndicator.reset();
      const v = boardStatusView(st);
      boardStatus.text = v.text;
      boardStatus.tooltip = v.tooltip;
      boardStatus.color = v.tone === "syncing" ? new vscode.ThemeColor("charts.yellow")
        : v.tone === "error" ? new vscode.ThemeColor("statusBarItem.errorForeground")
        : v.tone === "warning" ? new vscode.ThemeColor("statusBarItem.warningForeground") : undefined;
      boardStatus.backgroundColor = v.tone === "error" ? new vscode.ThemeColor("statusBarItem.errorBackground")
        : v.tone === "warning" ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
      boardStatus.show();
      void vscode.commands.executeCommand("setContext", "mpyWorkbench.running", st.mode === "run");
      void vscode.commands.executeCommand("setContext", "mpyWorkbench.autoSync", st.autoSync);
    } catch (e) {
      log.warn("Board status refresh failed:", e);
    }
  }

  context.subscriptions.push(vscode.commands.registerCommand("mpyWorkbench.boardMenu", async () => {
    const items = boardMenuItems(await currentBoardState());
    type Pick = vscode.QuickPickItem & { command?: string };
    const picks: Pick[] = items.map(i => "separator" in i
      ? { label: i.separator, kind: vscode.QuickPickItemKind.Separator }
      : { label: i.label, description: i.description, command: i.command });
    const chosen = await vscode.window.showQuickPick(picks, { placeHolder: "MPY Workbench: board actions" });
    if (chosen?.command) await vscode.commands.executeCommand(chosen.command);
  }));
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
    if (e.affectsConfiguration("mpyWorkbench")) void refreshAutoSyncStatus();
  }));

  // An older version's .mpy-workbench/config.json can still set auto-sync
  if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
    const wsPath = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(wsPath, `${MPY_WORKBENCH_DIR}/${MPY_CONFIG_FILE}`));
    watcher.onDidChange(refreshAutoSyncStatus);
    watcher.onDidCreate(refreshAutoSyncStatus);
    watcher.onDidDelete(refreshAutoSyncStatus);
    context.subscriptions.push(watcher);
  }
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => { void refreshAutoSyncStatus(); }));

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
  /** Counts the operation while it waits or runs, for the spinner in the board item. */
  async function trackBusy<T>(fn: () => Promise<T>): Promise<T> {
    opsInFlight++;
    if (opsInFlight === 1) void refreshAutoSyncStatus();
    try {
      return await fn();
    } finally {
      opsInFlight = Math.max(0, opsInFlight - 1);
      if (opsInFlight === 0) void refreshAutoSyncStatus();
    }
  }

  async function withAutoSuspend<T>(fn: () => Promise<T>): Promise<T> {
    const enabled = vscode.workspace.getConfiguration().get<boolean>("mpyWorkbench.serialAutoSuspend", true);
    // Optionally stop a program started with "Run file" so it releases the port
    await autoStopIfEnabled();
    // With auto-suspend disabled, run without ensureIdle/REPL juggling
    if (!enabled) return await trackBusy(fn);
    // A view action skips only the ensureIdle probe: an open REPL holds the port,
    // so it is always disconnected first and reconnected afterwards.
    const skipIdle = skipIdleOnce;
    skipIdleOnce = false;
    const previous = opQueue.catch(() => {});
    const op = trackBusy(() => Promise.race([previous, new Promise(r => setTimeout(r, OP_QUEUE_WAIT_MS))]).then(async () => {
      const wasOpen = isReplOpen();
      if (wasOpen) await disconnectReplTerminal();
      try {
        if (!skipIdle) await ensureIdle();
        return await fn();
      } finally {
        if (wasOpen) await restartReplInExistingTerminal();
      }
    }));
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
    vscode.commands.registerCommand("mpyWorkbench.editMpyIgnore", async () => {
      try {
        const ws = getWorkspaceFolder();
        await ensureWorkbenchIgnoreFile(ws.uri.fsPath);
        await vscode.window.showTextDocument(vscode.Uri.file(path.join(ws.uri.fsPath, MPY_WORKBENCH_DIR, ".mpyignore")));
      } catch (e: any) {
        vscode.window.showErrorMessage(e?.message || "Failed to open .mpyignore");
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.removeWorkspaceFiles", async () => {
      try {
        const ws = getWorkspaceFolder();
        const dir = path.join(ws.uri.fsPath, MPY_WORKBENCH_DIR);
        try { await fs.access(dir); } catch {
          vscode.window.showInformationMessage("This folder has no .mpy-workbench folder.");
          return;
        }
        const choice = await vscode.window.showWarningMessage(
          "Remove the .mpy-workbench folder from this project?",
          { modal: true, detail: "It holds your .mpyignore rules and settings from older versions. Auto-sync is kept by VS Code and is not affected." },
          "Remove"
        );
        if (choice !== "Remove") return;
        await fs.rm(dir, { recursive: true, force: true });
        vscode.window.showInformationMessage("Removed .mpy-workbench.");
        await refreshAutoSyncStatus();
        tree.refreshAll();
      } catch (e: any) {
        vscode.window.showErrorMessage(e?.message || "Failed to remove .mpy-workbench");
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.cancelAllTasks", async () => {
      try {
        log.debug("Canceling all tasks...");

        // Cancel current mpremote process
        mp.cancelAll();

        // Clear the operation queue by resetting it
        opQueue = Promise.resolve();
        opsInFlight = 0;
        void refreshAutoSyncStatus();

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
    vscode.commands.registerCommand("mpyWorkbench.installMicroPython", () =>
      installMicroPython(context.extensionPath, context.globalStorageUri.fsPath, () => { tree.clearCache(); tree.refreshTree(); })),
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
        tree.refreshTree();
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
        tree.refreshTree();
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

        vscode.window.showInformationMessage(`Board: Sync all files (Local → Board) completed${summary ? ` (${summary})` : ""}`);
        // Clear any diff/local-only markers after successful sync-all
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
      tree.refreshTree();
    }),



    vscode.commands.registerCommand("mpyWorkbench.openSerial", openReplTerminal),
    // Same path as openSerial: interrupt the board through mpremote, then open the REPL
    vscode.commands.registerCommand("mpyWorkbench.openRepl", openReplTerminal),
    vscode.commands.registerCommand("mpyWorkbench.stopSerial", async () => {
      await closeReplTerminal();
      vscode.window.showInformationMessage("Board: ESP32 REPL closed");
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
    vscode.commands.registerCommand("mpyWorkbench.syncFileBoardToLocal", async (node?: Esp32Node) => {
      node = selectedBoardNode(node);
      if (!node) return;
      if (node?.kind !== "file") return;
      const abs = deviceToLocalAbs(node.path);
      if (!abs) { vscode.window.showErrorMessage("No workspace folder open"); return; }
      try {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await withAutoSuspend(() => mp.cpFromDevice(node.path, abs));
        const bytes = await fs.readFile(abs);
        rememberBoardSha(node.path, createHash("sha256").update(bytes).digest("hex"), bytes.length); // a download is a sync too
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
    vscode.commands.registerCommand("mpyWorkbench.mergeWithBoard", async (node?: Esp32Node) => {
      node = selectedBoardNode(node);
      if (!node || node.kind !== "file") return;
      const abs = deviceToLocalAbs(node.path);
      const dir = wsDir();
      if (!abs || !dir) { vscode.window.showErrorMessage("No workspace folder open"); return; }
      // The version both sides started from: kept when the file was last synced
      const last = rememberedBoardSha(node.path);
      const base = last ? readBase(dir, last) : undefined;
      if (!base) {
        vscode.window.showInformationMessage(`No copy of ${node.name} as it was at the last sync, so only the two versions can be compared.`);
        await vscode.commands.executeCommand("mpyWorkbench.compareWithBoard", node);
        return;
      }
      const tmp = (side: string) => vscode.Uri.joinPath(context.globalStorageUri, "merge", `${Date.now()}`, side, path.posix.basename(node!.path));
      const baseUri = tmp("last-sync"), boardUri = tmp("board"), localCopy = tmp("this-computer");
      try {
        for (const u of [baseUri, boardUri, localCopy]) await fs.mkdir(path.dirname(u.fsPath), { recursive: true });
        await fs.writeFile(baseUri.fsPath, base);
        await fs.copyFile(abs, localCopy.fsPath);
        await withAutoSuspend(() => mp.cpFromDevice(node!.path, boardUri.fsPath));
      } catch (err: any) {
        vscode.window.showErrorMessage(`Could not read ${node.path} from the board: ${err?.message ?? String(err)}`);
        return;
      }
      try {
        // VS Code's 3-way merge editor; the result is written to the local file
        await vscode.commands.executeCommand("_open.mergeEditor", {
          base: baseUri,
          input1: { uri: boardUri, title: "Board", description: node.path },
          input2: { uri: localCopy, title: "This computer", description: path.basename(abs) },
          output: vscode.Uri.file(abs),
        });
        vscode.window.setStatusBarMessage(`Merge ${node.name}: accept changes from each side, then Complete Merge and save; upload it after.`, 15000);
      } catch (err: any) {
        log.warn("Merge editor not available, showing two comparisons:", String(err?.message ?? err));
        await vscode.commands.executeCommand("vscode.diff", baseUri, boardUri, `${node.name} (last sync ↔ board)`);
        await vscode.commands.executeCommand("vscode.diff", baseUri, vscode.Uri.file(abs), `${node.name} (last sync ↔ this computer)`,
          { viewColumn: vscode.ViewColumn.Beside });
      }
    }),
    vscode.commands.registerCommand("mpyWorkbench.ignoreBoardFile", async (node?: Esp32Node) => {
      node = selectedBoardNode(node);
      if (!node) return;
      const rel = toLocalRelative(node.path, vscode.workspace.getConfiguration().get<string>("mpyWorkbench.rootPath", "/"));
      if (rel) await ignoreOnBoard([{ rel, isDir: node.kind === "dir" }]);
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
        tree.refreshTree();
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
      tree.refreshTree();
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
        tree.refreshTree();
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
        tree.refreshTree();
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
   * not apply (auto-sync off, outside localRoot, ignored).
   */
  async function autoSyncTarget(doc: vscode.TextDocument, notice = false): Promise<string | undefined> {
    const ws = vscode.workspace.getWorkspaceFolder(doc.uri);
    if (!ws) return undefined;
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

  // Ask for a Marketplace review once, right after an upload worked, to someone who has
  // used it for a while (rules in reviewPrompt.ts). Never while a program is running.
  const REVIEW_KEY = "mpyWorkbench.reviewPrompt";
  let reviewAskedThisSession = false;
  context.subscriptions.push(onBoardShaRemembered(() => {
    const now = Date.now();
    const s = countSuccess(readReviewState(context.globalState.get(REVIEW_KEY)), now);
    void context.globalState.update(REVIEW_KEY, s);
    if (reviewAskedThisSession || context.extensionMode !== vscode.ExtensionMode.Production) return;
    // The link is to the VS Code Marketplace: not for Cursor, VSCodium and the like
    if (!vscode.env.appName.startsWith("Visual Studio Code")) return;
    if (programRunning() || !shouldAskForReview(s, now)) return;
    reviewAskedThisSession = true;
    void askForReview();
  }));
  async function askForReview(): Promise<void> {
    const review = "Leave a Review", later = "Later", never = "Don't Ask Again";
    const pick = await vscode.window.showInformationMessage(
      "Is MPY Workbench working well for you? A review helps other MicroPython users find it.",
      review, later, never
    );
    const answer = pick === review ? "review" : pick === later ? "later" : pick === never ? "never" : "dismissed";
    log.info(`Review prompt answered: ${answer}`);
    await context.globalState.update(REVIEW_KEY, afterReviewAnswer(readReviewState(context.globalState.get(REVIEW_KEY)), answer, Date.now()));
    if (answer === "review") await vscode.env.openExternal(vscode.Uri.parse(REVIEW_URL));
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
      const bytes = await fs.readFile(item.localPath);
      const sha = createHash("sha256").update(bytes).digest("hex");
      await withAutoSuspend(() => mp.cpToDevice(item.localPath, item.devicePath));
      rememberBoardSha(item.devicePath, sha, bytes.length);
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
      const next = !(await workspaceAutoSyncEnabled(ws.uri.fsPath));
      await context.workspaceState.update(AUTO_SYNC_KEY, next);
      vscode.window.setStatusBarMessage(`Board: auto-sync on save ${next ? 'on' : 'off'} for this folder`, 4000);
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
