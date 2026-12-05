// Installing MicroPython from VS Code reuses the Claude plugin's Python code
// (plugin/mpywb/firmware.py, shipped inside the extension): `mpywb firmware --json`
// reads the chip and finds the build that fits, `mpywb flash <build> --yes` erases and
// writes it. This module turns their answers into what the command shows. No vscode
// import, so it is unit-tested.
import * as path from "node:path";

export interface Build { name: string; variant: string; date: string; version: string; url: string }

/** What `mpywb firmware --json` prints (firmware.firmware_data). */
export interface FirmwareData {
  port: string;
  chip: { chip?: string; model?: string; package?: string; revision?: string; features?: string[]; psram_mb?: number; flash_mb?: number | null; usb?: string | null };
  current: string | null;
  files: string[];
  board: string | null;
  name?: string;
  fits: Build | null;
  why: string;
  notes: string[];
  offset: string | null;
  up_to_date: boolean;
  others: Record<string, string>;
  unsupported: string | null;
}

export interface BuildChoice { label: string; description: string; detail?: string; build: string; version: string }

/** The folder that holds the plugin's mpywb package inside the installed extension. */
export function pluginDir(extensionDir: string): string {
  return path.join(extensionDir, "plugin");
}

/** Environment for running mpywb from the extension. */
export function mpywbEnv(base: NodeJS.ProcessEnv, extensionDir: string, projectDir: string): NodeJS.ProcessEnv {
  const sep = process.platform === "win32" ? ";" : ":";
  return {
    ...base,
    PYTHONPATH: pluginDir(extensionDir) + (base.PYTHONPATH ? sep + base.PYTHONPATH : ""),
    PYTHONIOENCODING: "utf-8",
    CLAUDE_PROJECT_DIR: projectDir,
    MPYWB_PROGRESS: "1",
    MPYWB_USE_LINK: "0", // the extension released the port itself
  };
}

export function firmwareArgs(port: string): string[] {
  return ["-m", "mpywb.cli", "--port", port, "firmware", "--json"];
}

export function flashArgs(port: string, build: string, version?: string): string[] {
  return ["-m", "mpywb.cli", "--port", port, "flash", build, ...(version ? ["--version", version] : []), "--yes"];
}

/** The progress line in a chunk of mpywb's stderr ("MPYWB_STEP:Erasing the flash"), if any. */
export function stepsIn(chunk: string): string[] {
  return chunk.split(/\r?\n/).filter(l => l.startsWith("MPYWB_STEP:")).map(l => l.slice("MPYWB_STEP:".length).trim());
}

/** mpywb's error message without progress lines and its "mpywb: " prefix, worded for a person at the board. */
export function errorText(stderr: string): string {
  const lines = stderr.split(/\r?\n/).filter(l => l.trim() && !l.startsWith("MPYWB_STEP:") && !/installing .* \(first use only\)/.test(l));
  return lines.join("\n").replace(/^mpywb: /, "").replace(/Ask the user to /g, "").replace(/\bthe user\b/g, "you").trim();
}

export function chipLine(d: FirmwareData): string {
  const c = d.chip;
  const parts = [c.model || c.chip || "unknown chip"];
  if (c.flash_mb) parts.push(`${c.flash_mb} MB flash`);
  if (c.psram_mb) parts.push(`${c.psram_mb} MB PSRAM`);
  return parts.join(", ");
}

/** The builds to offer: the one that fits first, then the other variants for this chip. */
export function buildChoices(d: FirmwareData): BuildChoice[] {
  const out: BuildChoice[] = [];
  if (d.fits && d.name) {
    out.push({
      label: `$(star-full) ${d.name}`,
      description: d.fits.version + (d.up_to_date ? " · already installed" : " · recommended"),
      detail: d.why + (d.notes.length ? ". " + d.notes.join(" ") : ""),
      build: d.name,
      version: d.fits.version,
    });
  }
  for (const [name, version] of Object.entries(d.others).sort()) {
    out.push({ label: name, description: version, build: name, version });
  }
  return out;
}

/** The text of the confirmation dialog. */
export function confirmMessage(d: FirmwareData, choice: BuildChoice, backupDir: string): { message: string; detail: string } {
  const lines = [`Board: ${chipLine(d)} on ${d.port}.`, `Now running: ${d.current || "not MicroPython"}.`];
  if (d.files.length) {
    lines.push(`Its ${d.files.length} file(s) are copied to ${backupDir} first and put back afterwards.`);
  }
  lines.push("Erasing can't be undone.");
  return { message: `Erase the board and install MicroPython ${choice.version} (${choice.build})?`, detail: lines.join("\n") };
}
