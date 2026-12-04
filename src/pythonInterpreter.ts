import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { log } from './logger';
import {
    MPREMOTE_MIN_VERSION,
    PythonCandidate,
    dedupeCandidates,
    fallbackPythonPaths,
    isExternallyManagedError,
    isMissingMpremoteError,
    isVersionAtLeast,
    parseMpremoteVersion
} from './pythonCandidates';

const execFileAsync = promisify(execFile);

/** What we learned by running a candidate interpreter. */
interface Probe {
    /** The interpreter runs at all. */
    runs: boolean;
    /** Real executable (sys.executable), shown to the user. */
    executable?: string;
    /** mpremote version when `python -m mpremote` works. */
    mpremoteVersion?: string;
}

interface Resolution {
    path: string;
    source: string;
    probe: Probe;
}

const CACHE_MS = 30_000;
const NOTIFY_COOLDOWN_MS = 5 * 60_000;

let cached: { at: number; value: Resolution } | undefined;
let lastNotification = 0;

async function probe(pythonPath: string): Promise<Probe> {
    let executable: string;
    try {
        const { stdout } = await execFileAsync(pythonPath, ['-c', 'import sys; print(sys.executable)'], { timeout: 5000 });
        executable = String(stdout).trim() || pythonPath;
    } catch {
        return { runs: false };
    }
    try {
        // The extension always runs `<python> -m mpremote`, so check exactly that.
        const { stdout, stderr } = await execFileAsync(pythonPath, ['-m', 'mpremote', '--version'], { timeout: 10000 });
        const version = parseMpremoteVersion(`${stdout} ${stderr}`);
        return { runs: true, executable, mpremoteVersion: version ? version.join('.') : 'unknown' };
    } catch {
        return { runs: true, executable };
    }
}

async function pythonFromExtension(workspaceFolder?: vscode.WorkspaceFolder): Promise<string | undefined> {
    try {
        const ext = vscode.extensions.getExtension('ms-python.python');
        if (!ext) return undefined;
        if (!ext.isActive) await ext.activate();
        const api: any = ext.exports;
        const details = api?.settings?.getExecutionDetails?.(workspaceFolder?.uri);
        if (details?.execCommand?.length) return details.execCommand[0];
        const interpreter = await api?.getActiveInterpreter?.(workspaceFolder?.uri);
        return interpreter?.path;
    } catch (error) {
        log.debug('Could not read the interpreter from the Python extension:', error);
        return undefined;
    }
}

/** python.* settings, ignoring workspace values in an untrusted workspace. */
function pythonFromSettings(workspaceFolder?: vscode.WorkspaceFolder): string | undefined {
    const config = vscode.workspace.getConfiguration('python', workspaceFolder?.uri);
    for (const key of ['defaultInterpreterPath', 'pythonPath']) {
        let value: string | undefined;
        if (vscode.workspace.isTrusted) {
            value = config.get<string>(key);
        } else {
            const info = config.inspect<string>(key);
            value = info?.globalValue ?? info?.defaultValue;
        }
        // "python" is the Python extension's placeholder default, not a real choice
        if (value && value.trim() && value.trim() !== 'python') return value.trim();
    }
    return undefined;
}

function overrideSetting(workspaceFolder?: vscode.WorkspaceFolder): string | undefined {
    const value = vscode.workspace.getConfiguration('mpyWorkbench', workspaceFolder?.uri).get<string>('pythonPath');
    return value && value.trim() ? value.trim() : undefined;
}

async function candidates(workspaceFolder?: vscode.WorkspaceFolder): Promise<PythonCandidate[]> {
    const list: PythonCandidate[] = [];
    const fromExt = await pythonFromExtension(workspaceFolder);
    if (fromExt) list.push({ path: fromExt, source: 'Python extension' });
    const fromSettings = pythonFromSettings(workspaceFolder);
    if (fromSettings) list.push({ path: fromSettings, source: 'python.defaultInterpreterPath' });
    for (const p of fallbackPythonPaths()) {
        list.push({ path: p, source: process.env.CONDA_PREFIX && p.startsWith(process.env.CONDA_PREFIX) ? 'active conda environment' : 'common location' });
    }
    return dedupeCandidates(list);
}

/**
 * Pick the interpreter used for every mpremote call:
 * 1. mpyWorkbench.pythonPath, if it runs (the user's explicit choice is respected
 *    even without mpremote, so the warning can tell them to install it there);
 * 2. otherwise the first candidate that has mpremote;
 * 3. otherwise the first candidate that runs (the warning then offers to install).
 */
async function resolve(workspaceFolder?: vscode.WorkspaceFolder): Promise<Resolution> {
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.value;

    let result: Resolution | undefined;
    const override = overrideSetting(workspaceFolder);
    if (override) {
        const p = await probe(override);
        if (p.runs) result = { path: override, source: 'MPY Workbench setting', probe: p };
        else log.warn(`mpyWorkbench.pythonPath "${override}" does not run; looking for another Python`);
    }

    if (!result) {
        let firstRunning: Resolution | undefined;
        for (const c of await candidates(workspaceFolder)) {
            const p = await probe(c.path);
            if (!p.runs) continue;
            if (p.mpremoteVersion) { result = { path: c.path, source: c.source, probe: p }; break; }
            if (!firstRunning) firstRunning = { path: c.path, source: c.source, probe: p };
        }
        result = result ?? firstRunning ?? { path: process.platform === 'win32' ? 'python' : 'python3', source: 'common location', probe: { runs: false } };
    }

    log.info(`Using Python ${result.probe.executable ?? result.path} (${result.source}); mpremote ${result.probe.mpremoteVersion ?? 'NOT installed'}`);
    cached = { at: Date.now(), value: result };
    return result;
}

export async function getPythonPath(workspaceFolder?: vscode.WorkspaceFolder): Promise<string> {
    return (await resolve(workspaceFolder)).path;
}

/** Python MPY Workbench uses and its mpremote version, for the welcome page. */
export async function describePython(workspaceFolder?: vscode.WorkspaceFolder): Promise<{ path: string; mpremoteVersion?: string; runs: boolean }> {
    const r = await resolve(workspaceFolder);
    return { path: r.probe.executable ?? r.path, mpremoteVersion: r.probe.mpremoteVersion, runs: r.probe.runs };
}

export function clearPythonCache(): void {
    cached = undefined;
}

/**
 * Check once that the chosen Python has a recent enough mpremote and show a
 * single, actionable warning otherwise. Called on activation, after choosing a
 * Python, and when an mpremote call reports the module missing.
 */
export async function checkMpremoteAvailability(force = false): Promise<boolean> {
    const r = await resolve(vscode.workspace.workspaceFolders?.[0]);
    const shown = r.probe.executable ?? r.path;

    if (!r.probe.runs) {
        notify(force, `MPY Workbench could not find a working Python. Choose one that has mpremote installed.`, r.path, false);
        return false;
    }
    if (!r.probe.mpremoteVersion) {
        notify(force, `mpremote is not installed in the Python MPY Workbench uses: ${shown}`, r.path, true);
        return false;
    }
    const parsed = parseMpremoteVersion(r.probe.mpremoteVersion);
    if (parsed && !isVersionAtLeast(parsed, MPREMOTE_MIN_VERSION)) {
        notify(force, `mpremote ${r.probe.mpremoteVersion} in ${shown} is too old; MPY Workbench needs ${MPREMOTE_MIN_VERSION.join('.')} or newer.`, r.path, true, 'Update mpremote');
        return false;
    }
    return true;
}

/** Called when an mpremote command fails because the module is missing. */
export function reportMissingMpremote(output: string): void {
    if (!isMissingMpremoteError(output)) return;
    clearPythonCache();
    void checkMpremoteAvailability();
}

function notify(force: boolean, message: string, pythonPath: string, canInstall: boolean, installLabel = 'Install mpremote'): void {
    const now = Date.now();
    if (!force && now - lastNotification < NOTIFY_COOLDOWN_MS) return;
    lastNotification = now;
    const buttons = canInstall ? [installLabel, 'Choose Python'] : ['Choose Python'];
    void vscode.window.showWarningMessage(message, ...buttons).then(async choice => {
        if (choice === installLabel) await installMpremote(pythonPath);
        else if (choice === 'Choose Python') await choosePythonInterpreter();
    });
}

export async function installMpremote(pythonPath: string): Promise<void> {
    const args = ['-m', 'pip', 'install', '-U', 'mpremote'];
    const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Installing mpremote into ${pythonPath}...` },
        () => new Promise<{ ok: boolean; output: string }>(done => {
            execFile(pythonPath, args, { timeout: 300_000 }, (err, stdout, stderr) => {
                done({ ok: !err, output: `${stdout ?? ''}\n${stderr ?? ''}` });
            });
        })
    );
    if (result.ok) {
        clearPythonCache();
        vscode.window.showInformationMessage(`mpremote installed in ${pythonPath}.`);
        return;
    }
    log.error(`pip install mpremote failed for ${pythonPath}:\n${result.output}`);
    let message: string;
    if (isExternallyManagedError(result.output)) {
        message = `${pythonPath} is managed by Homebrew or the operating system and does not allow pip installs. ` +
            `Choose a Python you manage (conda, pyenv or a virtual environment) and install mpremote there.`;
    } else {
        const lastLine = result.output.trim().split(/\r?\n/).filter(Boolean).pop() ?? 'unknown error';
        message = `Installing mpremote into ${pythonPath} failed: ${lastLine}`;
    }
    const choice = await vscode.window.showErrorMessage(message, 'Choose Python', 'Show Log');
    if (choice === 'Choose Python') await choosePythonInterpreter();
    else if (choice === 'Show Log') log.show();
}

/** Quick pick of the Pythons found on this machine, marking which have mpremote. Saves mpyWorkbench.pythonPath. */
export async function choosePythonInterpreter(): Promise<void> {
    const ws = vscode.workspace.workspaceFolders?.[0];
    type Item = vscode.QuickPickItem & { pythonPath?: string; browse?: boolean };
    const items = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Looking for Python interpreters...' },
        async () => {
            const found: Item[] = [];
            const seen = new Set<string>();
            for (const c of await candidates(ws)) {
                const p = await probe(c.path);
                if (!p.runs || !p.executable || seen.has(p.executable)) continue;
                seen.add(p.executable);
                found.push({
                    label: `${p.mpremoteVersion ? '$(check)' : '$(circle-slash)'} ${p.executable}`,
                    description: p.mpremoteVersion ? `mpremote ${p.mpremoteVersion}` : 'mpremote not installed',
                    detail: c.source,
                    pythonPath: p.executable
                });
            }
            // Pythons with mpremote first
            found.sort((a, b) => Number(b.label.startsWith('$(check)')) - Number(a.label.startsWith('$(check)')));
            return found;
        }
    );
    items.push({ label: '$(folder-opened) Browse...', browse: true });

    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Python interpreter for MPY Workbench (it needs mpremote)' });
    if (!pick) return;
    let chosen = pick.pythonPath;
    if (pick.browse) {
        const uris = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Use this Python' });
        chosen = uris?.[0]?.fsPath;
    }
    if (!chosen) return;
    await vscode.workspace.getConfiguration('mpyWorkbench').update('pythonPath', chosen, vscode.ConfigurationTarget.Global);
    clearPythonCache();
    if (await checkMpremoteAvailability(true)) {
        vscode.window.showInformationMessage(`MPY Workbench now uses ${chosen}.`);
    }
}
