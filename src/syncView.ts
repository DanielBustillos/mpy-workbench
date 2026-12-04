import * as vscode from "vscode";

export interface SyncActionNode { id: string; label: string; command: string }

export class SyncTree implements vscode.TreeDataProvider<SyncActionNode> {
  private _onDidChangeTreeData = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  /** `autoSyncEnabled` tells whether saving uploads in this folder (kept by the extension). */
  constructor(private readonly autoSyncEnabled: () => Promise<boolean>) {}

  refreshTree(): void { this._onDidChangeTreeData.fire(); }

  getTreeItem(element: SyncActionNode): vscode.TreeItem {
    return this.getTreeItemForAction(element);
  }

  async getChildren(): Promise<SyncActionNode[]> {
    return this.getActionNodes();
  }

  getTreeItemForAction(element: SyncActionNode): vscode.TreeItem {
    const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.None);
    if (element.id === "autoSyncOn" || element.id === "autoSyncOff") {
      item.command = { command: "mpyWorkbench.toggleWorkspaceAutoSync", title: element.label };
      item.iconPath = new vscode.ThemeIcon(element.id === "autoSyncOn" ? "sync" : "sync-ignored");
      item.tooltip = "Click to switch auto-sync on save for this folder";
    } else {
      item.command = { command: "mpyWorkbench.runFromView", title: element.label, arguments: [element.command] };
      if (element.id === "baseline") item.iconPath = new vscode.ThemeIcon("cloud-upload");
      if (element.id === "baselineFromBoard") item.iconPath = new vscode.ThemeIcon("cloud-download");
      if (element.id === "editMpyIgnore") { item.iconPath = new vscode.ThemeIcon("eye-closed"); item.command = { command: "mpyWorkbench.editMpyIgnore", title: element.label }; }
      if (element.id === "deleteAllBoard") item.iconPath = new vscode.ThemeIcon("trash", new vscode.ThemeColor("charts.red"));
    }
    return item;
  }

  async getActionNodes(): Promise<SyncActionNode[]> {
    let on = false;
    try { on = !!vscode.workspace.workspaceFolders?.length && await this.autoSyncEnabled(); } catch { /* off */ }
    return [
      on
        ? { id: "autoSyncOn", label: "Auto-sync on save: On", command: "mpyWorkbench.toggleWorkspaceAutoSync" }
        : { id: "autoSyncOff", label: "Auto-sync on save: Off", command: "mpyWorkbench.toggleWorkspaceAutoSync" },
      { id: "baseline", label: "Upload all files (Local → Board)", command: "mpyWorkbench.syncBaseline" },
      { id: "baselineFromBoard", label: "Download all files (Board → Local)", command: "mpyWorkbench.syncBaselineFromBoard" },
      { id: "editMpyIgnore", label: "Edit .mpyignore (files not uploaded)", command: "mpyWorkbench.editMpyIgnore" },
      { id: "deleteAllBoard", label: "Clear Device Files", command: "mpyWorkbench.deleteAllBoard" }
    ];
  }
}
