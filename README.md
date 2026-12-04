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
  <img src="https://github.com/DanielBustillos/mpy-workbench/blob/main/assets/run-file.gif?raw=true" alt="Run file runs the current file on the board" width="820">
</p>

## Why MPY Workbench?

Your project and the board stay as one folder. You work locally, and the board follows.

- **🔄 Save is all it takes.** With auto-sync on, `Ctrl+S` puts the file on the board. A running program restarts with the new version in about half a second.
- **📂 See what's on the board.** The **Files** view marks each file: ✓ same, ↑ not uploaded yet, ≠ different, ↓ only on the board.
- **🔌 Work without the board.** Plug it back in and it catches up. Nothing is overwritten without asking.
- **▶ Run file, ■ Stop.** One click at the top of the editor runs the file on the board, and Stop ends it. All in real VS Code, with your extensions and Git.

## Get started

1. Install mpremote 1.26 or newer: `pip install -U mpremote`
2. Plug in your board and click **MPY: Select board** in the status bar.
3. Open your project folder and a `.py` file.
4. Click **▶ Run file** at the top of the editor. 🎉

For a guided tour, run **MPY Workbench: Get Started**.

## How it compares

| | MPY Workbench | [MicroPico](https://marketplace.visualstudio.com/items?itemName=paulober.pico-w-go) | [Pymakr 2](https://marketplace.visualstudio.com/items?itemName=pycom.pymakr-preview) |
|---|---|---|---|
| Made for | Any MicroPython board (tested on ESP32) | Raspberry Pi Pico; ESP32 experimental | Pycom boards |
| Last update | December 2026 | November 2026 | September 2022 |
| Saving uploads and restarts | ✅ | — | ✅ (development mode) |
| Marks and diff against the board | ✅ | — | — |
| Auto-completion built in | — | ✅ | — |

— means its documentation doesn't mention it (December 2026). Something wrong? [Open an issue](https://github.com/DanielBustillos/mpy-workbench/issues).

## Learn more

The [full guide](https://github.com/DanielBustillos/mpy-workbench/blob/main/docs/GUIDE.md) covers the status bar, sync, the MPY Board terminal, [settings](https://github.com/DanielBustillos/mpy-workbench/blob/main/docs/GUIDE.md#configuration) and [troubleshooting](https://github.com/DanielBustillos/mpy-workbench/blob/main/docs/GUIDE.md#troubleshooting). Something not working? Run **MPY Workbench: Show Log** and [open an issue](https://github.com/DanielBustillos/mpy-workbench/issues).

If it saves you time, a ⭐ on [GitHub](https://github.com/DanielBustillos/mpy-workbench) or a [review](https://marketplace.visualstudio.com/items?itemName=DanielBucam.mpy-workbench&ssr=false#review-details) helps others find it. MIT [license](https://github.com/DanielBustillos/mpy-workbench/blob/main/LICENSE).
