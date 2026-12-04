# MPY Workbench guide

Everything the extension does, in detail. For a quick start, see the [README](../README.md).

## Features

### Run file and Stop

- **▶ Run file** (green, at the top of the editor) runs the active Python file on the board. **■ Stop** takes its place while the program runs. Both are also in the board menu in the status bar.

- If the board copy is missing or differs from your local file, it asks first: **Upload and Run** or **Run Board Version**.
- `if __name__ == "__main__":` blocks run, and tracebacks name your file.
- Starting a new run stops the previous one automatically.
- **Saving restarts a running program**: while a program started with Run file is running, saving (with auto-sync on) stops it, uploads what changed and runs it again, about half a second from Ctrl+S to the new version running. When the program has ended or you stopped it, saving only uploads.
- Keyboard shortcuts, if you want them: `F5` runs and `Cmd+F2` / `Ctrl+F2` stops, while a serial port is selected. Turn them off with `mpyWorkbench.thonnyShortcuts`.

### Auto-sync on save, with a live indicator

<p align="center">
  <img src="https://github.com/DanielBustillos/mpy-workbench/blob/main/assets/sync%20new%20files.gif?raw=true" alt="Saving files uploads them to the board" width="820">
</p>

The board item in the status bar (for example `usbmodem101 ●○`) shows the port, what the board is doing (`▶ running`, `REPL`, a spinner while an operation is in progress) and how auto-sync is going. Click it for a menu with Run file, Stop, Open REPL, Soft Reset, turning auto-sync on or off, the serial port and more. Two dots in it show what happened to your last save:

| Status bar | Meaning |
|---|---|
| `○○` | Auto-sync on, nothing uploaded yet in this session |
| `●●` (yellow) | Uploading… |
| `●○` → `○●` | Uploaded ✓ The filled dot switches sides on every successful save |
| `●●` (red) | Upload failed. Hover for the reason; the file is kept as pending |
| crossed-out sync icon | Auto-sync is off |

With a port selected, Python files also get the board buttons at the top right of the editor: a green **▶ Run file** (the gray ▶ belongs to the Python extension and runs the file on your computer), **Open REPL**, **Soft Reset** and **Interrupt**. While a program runs, ▶ turns into a red **■ Stop**.

**Changes saved while the board is busy** (for example while a program started with **Run file** holds the port) are never lost. They show up as **MPY: N pending** and are uploaded before the next **Run file**, after **Stop**, or when you click the item.

### Files: your project and the board in one view

The **Files** view shows your project's files and the board's in one tree. Each file has a mark that says how it compares with the board, like Git's marks in the Explorer:

| Mark | Meaning |
|---|---|
| `✓` | Same on the board |
| `↑` | Changed here, or not on the board yet |
| `≠` | Different on the board |
| `↓` (gray) | Only on the board |
| dimmed, no mark | Ignored by `.mpyignore` |

- Folders take the color of what needs attention inside them.
- Hover a file for its buttons: **Compare with Board** (side-by-side diff), **Upload**, **Download**, or **Delete from Board** for files that are only there. Right-click for new files and folders, rename and delete.
- Marks follow you as you work: a save turns the file to `↑`, and back to `✓` as soon as the upload finishes.
- Rows at the top show what's missing, with a button: **Install mpremote** / **Choose Python** when mpremote isn't found, **Select port**, and **Upload all files** when the board is empty.
- **When you connect**, the extension compares your project with the board. With auto-sync on, what you saved while the board was away is uploaded; anything else is offered in one notification (*Upload* or *Show Files*). Files that differ are never overwritten by themselves.

### Sync

The **Sync utilities** view has auto-sync on save (on or off for this folder), Upload all, Download all and Clear Device Files. The **Files** view title has Refresh, Select port and a **☰** menu with New file and New folder. Open REPL, Soft Reset and Interrupt are in the editor title and the board item in the status bar.

- **Upload all files (Local → Board)**: uploads every file not listed in `.mpyignore` that differs from the board copy.
- **Download all files (Board → Local)**: copies the board files that differ to your project, overwriting local copies.

Both compare files by hash first and only transfer what changed, so a second sync takes a second or two. Text files of 4 KB or more are sent compressed when the board's firmware has the `deflate` module (MicroPython 1.21+), about 2 to 2.5 times faster. Binary files (images, `.mpy`) are sent as base64, about twice as fast as before, on any firmware.
- **Clear Device Files**: deletes every file on the device.

The same actions are in the **Sync utilities** view. The old **Board Actions** view is hidden; turn it back on with `mpyWorkbench.showActionViews`.

### One terminal, one open connection

The extension keeps the board's serial port open in a single background process (the *board link*) instead of starting `mpremote` for every action. Listing, hashing and checking files take a fraction of the time, and the port is never "in use" by the extension itself.

- **Run file**, its output and the **REPL** share one terminal, **MPY Board**. When the program ends, or you press Ctrl-C, you land in the REPL with the program's variables still there, ready to inspect.
- Type in the terminal at any time: keys go to the running program (`input()` works) or to the REPL. Multi-line pastes keep their indentation.
- Uploads and auto-sync work while the REPL is open, without closing it.
- **MPY Workbench: Release Serial Port** frees the port for another app (Thonny, a serial monitor). The next action opens it again.
- Turn it off with `mpyWorkbench.boardLink` to go back to one `mpremote` process per action.

### Board control

- **Stop**, **Soft Reset** (Ctrl-C + Ctrl-D) and **Interrupt** from the editor title, the Files ☰ menu or the board item in the status bar, with a single status bar message instead of pop-ups.

## Configuration

Settings live under **MPY Workbench** in VS Code settings. The most useful ones:

| Setting | Default | What it does |
|---|---|---|
| `mpyWorkbench.connect` | `auto` | Serial port (`auto`, `/dev/ttyUSB0`, `COM3`…) |
| `mpyWorkbench.autoSyncOnSave` | `false` | Auto-sync in folders that already have `.mpy-workbench/` and where you have not switched it. Other folders always start with it off, so opening another project never uploads; switch it per folder in Sync utilities or the board menu |
| `mpyWorkbench.localRoot` | `""` | Sync only a subfolder (e.g. `device`) with the board root |
| `mpyWorkbench.rootPath` | `/` | Board folder shown and synced |
| `mpyWorkbench.autoStopBeforeBoardAction` | `false` | Stop a running program (Ctrl-C) before uploads, sync, Run file, Stop and Soft Reset |
| `mpyWorkbench.thonnyShortcuts` | `true` | `F5` / `Cmd+F2` shortcuts |
| `mpyWorkbench.pythonPath` | `""` | Python used to run mpremote. Empty means pick one that has mpremote |
| `mpyWorkbench.boardLink` | `true` | Keep the port open in one process and use the MPY Board terminal |
| `mpyWorkbench.debugLogging` | `false` | Detailed logs in the **MPY Workbench** output channel |

<details>
<summary><b>Project files, subfolders and symlinks</b></summary>

- Nothing is written to your project unless you choose **MPY Workbench: Edit .mpyignore** in the Command Palette, which creates `.mpy-workbench/.mpyignore` (files never uploaded). Auto-sync on save is remembered per folder by VS Code, and is off in every folder until you turn it on there, so opening another project never uploads anything. `.mpy-workbench/config.json` from older versions is still read; **Remove .mpy-workbench Folder from This Project** (Command Palette) deletes the folder.
- With `mpyWorkbench.localRoot` set to `device`, only that folder is mirrored to the board. Docs, tests and tooling stay local, and `.mpyignore` patterns are relative to that folder.
- Symlinked files and folders are uploaded as real files, so you can link shared libraries into your project. **Download all** never writes through a local symlink, so the originals stay untouched.

</details>

<details>
<summary><b>Choosing the Python interpreter</b></summary>

The extension looks for a Python that has mpremote, including miniconda, anaconda, miniforge, pyenv and the active conda environment. To pick one yourself, run **`MPY Workbench: Select Python Interpreter`**. It lists the interpreters it found and marks which ones have mpremote.

mpremote older than 1.26 (e.g. 1.24.x) can fail with `path, next_command` on Upload all and Download all. Upgrade with `pip install -U mpremote`.

</details>

<details>
<summary><b>Restricted Mode (untrusted workspaces)</b></summary>

In an untrusted workspace, `mpyWorkbench.pythonPath`, `mpyWorkbench.connect` and `mpyWorkbench.rootPath` are read only from your user settings, never from the workspace's `.vscode/settings.json`. A cloned repository can't choose which executable or device the extension uses. Trust the workspace to use its own settings.

</details>

## Troubleshooting

| Problem | Try this |
|---|---|
| *failed to access … (it may be in use by another program)* | Another app holds the port. Close other serial monitors, or press **Stop**. To let another app use the board, run **MPY Workbench: Release Serial Port**. |
| *the board is busy running a program* | A program started with **Run file** is running. Press **Stop** or Ctrl-C in the **MPY Board** terminal. Saved changes are kept as pending. |
| *mpremote not found* | Run **`MPY Workbench: Select Python Interpreter`** or `pip install -U mpremote`. |
| Files shows no marks, or *Can't read the board* | Check the cable and port, and that no program is running. Then click **Refresh**. |
| Anything else | Open **`MPY Workbench: Show Log`**, enable `mpyWorkbench.debugLogging`, and [open an issue](https://github.com/DanielBustillos/mpy-workbench/issues) with the log. |

## Roadmap

Tested on **ESP32-S3** and **ESP32-C3**.

- [ ] More boards (RP2040, STM32)
- [ ] Firmware flashing from VS Code
- [ ] Full Windows validation (COM ports, file operations and REPL)
