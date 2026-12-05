<p align="center">
  <img src="https://github.com/DanielBustillos/mpy-workbench/blob/main/media/logo.png?raw=true" alt="MPY Workbench logo" width="112">
</p>

<h1 align="center">MPY Workbench</h1>

<p align="center">
  <b>Work on your MicroPython board as if it were a local folder.</b><br>
  Edit in VS Code, press <code>Ctrl+S</code>, and the board already has it, with the running program restarted.<br>
  ESP32, Raspberry Pi Pico and other MicroPython boards: Thonny-style Run, REPL and file sync inside VS Code, powered by the official <code>mpremote</code>.<br>
  And a Claude plugin that lets Claude install MicroPython, run your code and fix it. <a href="https://danielbustillos.github.io/mpy-workbench/">Website</a>
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=DanielBucam.mpy-workbench"><img src="https://vsmarketplacebadges.dev/version-short/DanielBucam.mpy-workbench.png?label=Marketplace&color=007ACC" alt="Marketplace version"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=DanielBucam.mpy-workbench"><img src="https://vsmarketplacebadges.dev/installs-short/DanielBucam.mpy-workbench.png?label=Installs" alt="Installs"></a>
  <img src="https://img.shields.io/badge/engine-mpremote-orange" alt="mpremote">
  <a href="https://github.com/DanielBustillos/mpy-workbench/blob/main/LICENSE"><img src="https://img.shields.io/github/license/DanielBustillos/mpy-workbench" alt="License"></a>
</p>

<p align="center">
  <img src="https://github.com/DanielBustillos/mpy-workbench/blob/main/assets/run-file.gif?raw=true" alt="Run file runs the current file on the board" width="820">
</p>

## Why MPY Workbench?

Your project and the board stay as one folder. You work locally, and the board follows.

- **🔄 Save is all it takes.** With auto-sync on, `Ctrl+S` puts the file on the board. A running program restarts with the new version in about half a second.
- **📂 See what's on the board.** The **Files** view marks each file: ✓ same, ↑ changed here (the board copy is out of date), ↓ changed on the board or only there, ≠ changed on both sides. Each board keeps its own record, so plugging in another board compares it with what it really has. For a file changed on both sides, **Merge Board and Local Changes** opens VS Code's merge editor with the version both started from. Files a program wrote on the board (logs, data) can be downloaded or kept only on the board.
- **⚡ Install MicroPython.** **Install MicroPython…** reads an ESP32's chip, picks the micropython.org build that fits it and, after you confirm, erases and writes it, keeping the files that were on the board.
- **🔌 Work without the board.** Plug it back in and it catches up. Nothing is overwritten without asking.
- **▶ Run file, ■ Stop.** One click at the top of the editor runs the file on the board, and Stop ends it. All in real VS Code, with your extensions and Git.

## Get started

1. **Install mpremote** (1.26 or newer): `pip install -U mpremote`
2. **Pick your board:** plug it in, click **MPY: Select board** in the status bar and choose its port.
3. **Open your project folder** in VS Code, then any `.py` file.
4. **Run it:** click **▶ Run file** at the top of the editor. **■ Stop** ends it.
5. **Turn on auto-sync:** click the board in the status bar, then **Turn auto-sync on**. From then on, every save updates the board by itself, and a running program restarts with your change.

For a guided tour, run **MPY Workbench: Get Started**.

## Let Claude do the board work

The same board tools come as a **Claude plugin**: Claude writes the code, runs it on the board, reads the output and the traceback, and fixes it. It can also install MicroPython on an ESP32. No VS Code needed, only Python. It also works in Cursor, Codex and VS Code Copilot as an MCP server. In Claude Code:

```
/plugin marketplace add DanielBustillos/mpy-workbench
/plugin install mpy-workbench@mpy-workbench
```

In Claude Desktop (the chat app) install it in one click with [mpy-workbench-0.4.0.mcpb](https://github.com/DanielBustillos/mpy-workbench/releases/download/plugin-v0.4.0/mpy-workbench-0.4.0.mcpb). See the [plugin's README](https://github.com/DanielBustillos/mpy-workbench/tree/main/plugin) for what it can do.

## Learn more

The [full guide](https://github.com/DanielBustillos/mpy-workbench/blob/main/docs/GUIDE.md) covers the status bar, sync, the MPY Board terminal, [settings](https://github.com/DanielBustillos/mpy-workbench/blob/main/docs/GUIDE.md#configuration) and [troubleshooting](https://github.com/DanielBustillos/mpy-workbench/blob/main/docs/GUIDE.md#troubleshooting). Something not working? Run **MPY Workbench: Show Log** and [open an issue](https://github.com/DanielBustillos/mpy-workbench/issues).

If it saves you time, a ⭐ on [GitHub](https://github.com/DanielBustillos/mpy-workbench) or a [review](https://marketplace.visualstudio.com/items?itemName=DanielBucam.mpy-workbench&ssr=false#review-details) helps others find it. MIT [license](https://github.com/DanielBustillos/mpy-workbench/blob/main/LICENSE).
