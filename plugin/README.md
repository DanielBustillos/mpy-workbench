# MPY Workbench for Claude Code

Let Claude run, upload and debug MicroPython on your board. Plug in an ESP32, a Raspberry Pi Pico or another MicroPython board, and ask: *"make the LED blink every half second"*. Claude writes the code, runs it on the board, reads the output and the traceback, and fixes it.

No VS Code needed. The only requirement is Python 3.8 or newer: everything else (mpremote) is installed on first use, in a folder of its own.

## Install

In Claude Code:

```
/plugin marketplace add DanielBustillos/mpy-workbench
/plugin install mpy-workbench@mpy-workbench
```

## What Claude can do

| Tool | What it does |
|---|---|
| `run_file` | Uploads the file if it changed, runs it, returns output and traceback |
| `run_code` | Runs a few lines, like the REPL |
| `read_output` / `stop` | Watches or stops a program that keeps running |
| `upload` | Uploads a file or folder; only what changed, checked by SHA-256 |
| `list_files` / `read_file` | Looks at the board's files |
| `board_info` / `list_ports` | Chip, MicroPython version, memory, ports |
| `soft_reset` | Clears memory and imported modules |

Project files keep their path on the board: `lib/util.py` here is `/lib/util.py` there.

## From the terminal

The same tool works without Claude:

```bash
pip install ./plugin        # or run python3 plugin/bin/mpywb without installing
mpywb run main.py
mpywb --help
```

## With VS Code

If the [MPY Workbench extension](https://marketplace.visualstudio.com/items?itemName=DanielBucam.mpy-workbench) is open, it keeps the port. Run **MPY Workbench: Release Serial Port** there before asking Claude to use the board.

## Limits

- Boards whose USB chip resets the board when the port opens (many ESP32 dev boards with CP210x or CH340) restart `main.py` on every call. Native-USB boards (ESP32-S3, Pico) don't.
- Tested on an ESP32-S3 on macOS.
