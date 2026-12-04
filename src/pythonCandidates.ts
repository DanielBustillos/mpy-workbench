import * as path from "node:path";

/**
 * Pure helpers for choosing a Python interpreter and reading mpremote versions.
 * No dependency on `vscode`, so they can be unit-tested with Node.
 */

export type CandidateSource =
  | "MPY Workbench setting"
  | "Python extension"
  | "python.defaultInterpreterPath"
  | "active conda environment"
  | "common location";

export interface PythonCandidate {
  path: string;
  source: CandidateSource;
}

export const MPREMOTE_MIN_VERSION: readonly [number, number, number] = [1, 26, 0];

export function parseMpremoteVersion(output: string): [number, number, number] | null {
  const match = output.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [parseInt(match[1], 10), parseInt(match[2], 10), parseInt(match[3], 10)];
}

export function isVersionAtLeast(parsed: readonly number[], min: readonly number[]): boolean {
  for (let i = 0; i < min.length; i++) {
    if (parsed[i] !== min[i]) return parsed[i] > min[i];
  }
  return true;
}

/** True when pip refused to install because the interpreter is OS/Homebrew managed (PEP 668). */
export function isExternallyManagedError(output: string): boolean {
  return /externally[- ]managed[- ]environment/i.test(output);
}

/** True when the output says the mpremote module is not installed in that interpreter. */
export function isMissingMpremoteError(output: string): boolean {
  return /No module named ['"]?mpremote/i.test(output);
}

/**
 * Interpreters worth trying when nothing is configured, most likely first.
 * VS Code started from the Dock does not see the shell PATH set up by conda or
 * pyenv, so their usual install locations are listed explicitly.
 */
export function fallbackPythonPaths(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = env.HOME || env.USERPROFILE || ""
): string[] {
  const list: string[] = [];
  const conda = env.CONDA_PREFIX;
  if (platform === "win32") {
    if (conda) list.push(path.win32.join(conda, "python.exe"));
    const local = env.LOCALAPPDATA || "";
    for (const d of ["miniconda3", "anaconda3", "miniforge3"]) {
      if (home) list.push(path.win32.join(home, d, "python.exe"));
    }
    list.push("python", "py", "python3");
    for (const v of ["313", "312", "311", "310", "39"]) {
      if (local) list.push(path.win32.join(local, "Programs", "Python", `Python${v}`, "python.exe"));
    }
  } else {
    if (conda) list.push(path.posix.join(conda, "bin", "python3"));
    for (const d of ["miniconda3", "anaconda3", "miniforge3", "mambaforge"]) {
      if (home) list.push(path.posix.join(home, d, "bin", "python3"));
    }
    if (home) list.push(path.posix.join(home, ".pyenv", "shims", "python3"));
    list.push(
      "python3",
      "python",
      "/opt/homebrew/bin/python3",
      "/usr/local/bin/python3",
      "/usr/bin/python3"
    );
  }
  return list;
}

/** Remove duplicate paths, keeping the first (highest-priority) occurrence. */
export function dedupeCandidates(candidates: PythonCandidate[]): PythonCandidate[] {
  const seen = new Set<string>();
  return candidates.filter(c => {
    const key = c.path.trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
