<p align="center">
  <img src="https://github.com/DanielBustillos/mpy-workbench/blob/main/media/logo.png?raw=true" alt="MPY Workbench logo" width="112">
</p>

<h1 align="center">MPY Workbench</h1>

<p align="center">
  <b>Work on your MicroPython board as if it were a local folder.</b><br>
  Edit in VS Code, press <code>Ctrl+S</code>, and the board already has it, with the running program restarted.<br>
  ESP32 and other MicroPython boards, powered by the official <code>mpremote</code>.
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=DanielBucam.mpy-workbench"><img src="https://img.shields.io/visual-studio-marketplace/v/DanielBucam.mpy-workbench?label=Marketplace&color=007ACC" alt="Marketplace version"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=DanielBucam.mpy-workbench"><img src="https://img.shields.io/visual-studio-marketplace/i/DanielBucam.mpy-workbench?label=Installs" alt="Installs"></a>
  <img src="https://img.shields.io/badge/engine-mpremote-orange" alt="mpremote">
  <a href="https://github.com/DanielBustillos/mpy-workbench/blob/main/LICENSE"><img src="https://img.shields.io/github/license/DanielBustillos/mpy-workbench" alt="License"></a>
</p>

<p align="center">
  <img src="https://github.com/DanielBustillos/mpy-workbench/blob/main/assets/run-file.gif?raw=true" alt="Press F5 to run the current file on the board" width="820">
</p>

## Why MPY Workbench?

Most MicroPython tools make you think about two places: your files here, and a copy on the board that you keep sending things to. MPY Workbench keeps them as one. You work on your project like any local folder, and the board follows.

- **🔄 Save is all it takes.** With auto-sync on, every `Ctrl+S` puts the file on the board. If your program is running, it stops, uploads and runs again in about half a second.
- **📂 One view, both places.** The **Files** view shows your project with a mark next to each file: ✓ same on the board, ↑ not uploaded yet, ≠ different, ↓ only on the board. Compare any file with the board's copy in a diff.
- **🔌 Unplugged? Keep working.** Edit without the board. When you connect it again, what you saved meanwhile goes up on its own (with auto-sync on), and anything else is offered, never overwritten.
- **⚡ Press F5, it runs on the board.** Saved, uploaded if it changed, and run as `__main__`. `Cmd+F2` / `Ctrl+F2` stops it. Just like Thonny.
- **🧰 Real VS Code.** Your editor, extensions, Git, Copilot and themes, with no separate IDE to switch to.

| | The usual way | With MPY Workbench |
|---|---|---|
| Change a file | Save, then copy it to the board | Save |
| Try the change | Stop the program, upload, run again | Save (it restarts on its own) |
| Know what's on the board | List the board, compare by hand | Look at the marks in **Files** |
| Worked without the board | Remember what changed and copy it | Plug it in: it catches up |
| Git, extensions, Copilot | On your files, not on the board's | On your files, which are the board's |

<!-- TODO: add a short GIF here: edit, Ctrl+S, the program restarts on the board, the mark turns ✓. -->

## How it compares

Two other VS Code extensions work with MicroPython boards. Both are good at things MPY Workbench doesn't do, so pick the one that fits how you work.

| | MPY Workbench | [MicroPico](https://marketplace.visualstudio.com/items?itemName=paulober.pico-w-go) | [Pymakr 2](https://marketplace.visualstudio.com/items?itemName=pycom.pymakr-preview) |
|---|---|---|---|
| Made for | Any MicroPython board (tested on ESP32-S3) | Raspberry Pi Pico; ESP32 and others experimental | Pycom boards |
| Last update | December 2026 | November 2026 | September 2022 |
| Saving uploads the file | ✅ (auto-sync) | — (upload command) | ✅ (development mode) |
| Saving restarts the running program | ✅ the file you ran with F5 | — | ✅ restarts `main.py` (development mode) |
| Each file marked as same, changed here, different or only on the board | ✅ | — | — |
| Compare a file with the board's copy side by side | ✅ | — | — |
| Catches up when you plug the board back in | ✅ | — | — |
| Browse the board's files | ✅ (Files view) | ✅ (virtual workspace) | ✅ (device file explorer) |
| Auto-completion for MicroPython modules | — (add [micropython-stubs](https://github.com/Josverl/micropython-stubs) yourself) | ✅ built in | — |
| Device manager (Wi-Fi, mip packages) | — | ✅ Pico W, experimental | — |

— means the extension's own documentation doesn't mention it. Based on each extension's README and Marketplace page in December 2026. If something here is wrong or out of date, please [open an issue](https://github.com/DanielBustillos/mpy-workbench/issues).

## Get started in 2 minutes

1. **Install mpremote** (version 1.26 or newer):
   ```bash
   pip install -U mpremote
   ```
2. **Plug in your board** and pick its serial port: click **MPY: Select board** in the status bar, or the **Select port** row in **Files**.
3. **Open your project folder.** There is no setup step and nothing is written to your project.
4. **Open a `.py` file and press `F5`.** 🎉

Prefer a guided tour? Run **`MPY Workbench: Get Started`**. It walks you through each step and checks them off on its own.

## Features

### Run and stop like Thonny

| Shortcut | Action |
|---|---|
| `F5` | Run the active Python file on the board |
| `Cmd+F2` (macOS) / `Ctrl+F2` | Stop the running program |

- If the board copy is missing or differs from your local file, it asks first: **Upload and Run** or **Run Board Version**.
- `if __name__ == "__main__":` blocks run, and tracebacks name your file.
- Starting a new run stops the previous one automatically.
- **Saving restarts a running program**: while a program started with Run file is running, saving (with auto-sync on) stops it, uploads what changed and runs it again, about half a second from Ctrl+S to the new version running. When the program has ended or you stopped it, saving only uploads.
- Shortcuts are active while a serial port is selected. Turn them off with `mpyWorkbench.thonnyShortcuts`.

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

The **Sync utilities** view has auto-sync on save (on or off for this folder), Upload all, Download all, Edit .mpyignore and Clear Device Files. The **Files** view title has Refresh, Select port and a **☰** menu with New file and New folder. Open REPL, Soft Reset and Interrupt are in the editor title and the board item in the status bar.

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
| `mpyWorkbench.autoSyncOnSave` | `false` | Auto-sync in folders where you have not switched it. Keep it off so opening another project never uploads; switch it per folder in Sync utilities or the board menu |
| `mpyWorkbench.localRoot` | `""` | Sync only a subfolder (e.g. `device`) with the board root |
| `mpyWorkbench.rootPath` | `/` | Board folder shown and synced |
| `mpyWorkbench.autoStopBeforeBoardAction` | `false` | Stop a running program (Ctrl-C) before uploads, sync, Run file, Stop and Soft Reset |
| `mpyWorkbench.thonnyShortcuts` | `true` | `F5` / `Cmd+F2` shortcuts |
| `mpyWorkbench.pythonPath` | `""` | Python used to run mpremote. Empty means pick one that has mpremote |
| `mpyWorkbench.boardLink` | `true` | Keep the port open in one process and use the MPY Board terminal |
| `mpyWorkbench.debugLogging` | `false` | Detailed logs in the **MPY Workbench** output channel |

<details>
<summary><b>Project files, subfolders and symlinks</b></summary>

- Nothing is written to your project unless you choose **Edit .mpyignore**, (in Sync utilities), which creates `.mpy-workbench/.mpyignore` (files never uploaded). Auto-sync on save is remembered per folder by VS Code, and is off in every folder until you turn it on there, so opening another project never uploads anything. `.mpy-workbench/config.json` from older versions is still read; **Remove .mpy-workbench Folder from This Project** (Command Palette) deletes the folder.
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

## Contributing

MPY Workbench is in active development and used every day in real projects. Bug reports, ideas and pull requests are welcome: [open an issue](https://github.com/DanielBustillos/mpy-workbench/issues) or see the [changelog](https://github.com/DanielBustillos/mpy-workbench/blob/main/CHANGELOG.md) for what's new.

If it saves you time, a ⭐ on [GitHub](https://github.com/DanielBustillos/mpy-workbench) or a review on the [Marketplace](https://marketplace.visualstudio.com/items?itemName=DanielBucam.mpy-workbench&ssr=false#review-details) helps other people find it.

## License

MIT. See [LICENSE](https://github.com/DanielBustillos/mpy-workbench/blob/main/LICENSE).
