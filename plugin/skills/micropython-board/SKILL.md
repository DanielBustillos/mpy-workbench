---
name: micropython-board
description: Run, upload and debug MicroPython code on a real board connected by USB (ESP32, ESP32-S3/C3, ESP8266, Raspberry Pi Pico/RP2040 and others). Use it whenever the user wants code to run "on the board", "on the ESP32", "on the Pico" or "on the microcontroller", wants to blink an LED, read a sensor, test a pin, see what the board prints, fix a traceback from the board, upload files, or check what is on the board — even if they don't say MicroPython.
---

# MicroPython board

The **board** MCP tools talk to the board over USB. Edit the project files as usual; the board
mirrors the project (`lib/util.py` here is `/lib/util.py` there). Each tool's description says what it does.

## The loop

1. Edit the file (a program meant to start on power-up is `main.py`).
2. `run_file` with its path: uploads what changed, runs it, returns the output and the traceback,
   which names the project file and line. Fix that line and run again.
3. A program still running at the timeout keeps running: `read_output` to see what it printed, `stop`
   before doing something else.

When `run_file` leaves a program running, show its output to the user live without being asked: if you
have a terminal the user sees (e.g. the Terminal panel of the Claude desktop app), run the watch command
from the result there and reuse that tab; otherwise give them `tail -f .mpy-workbench/output.log`. Your own
shell tool doesn't count. Never run `mpremote`, `screen` or a serial monitor on the port yourself: only one
program can hold it.

## Keeping the board in step

- In a project with `.mpy-workbench/` or `.mpyignore`, a hook uploads every file you write or edit; its
  note says if an upload failed.
- Before overwriting, `diff` says which side changed since they last matched. A file changed on the board
  would be lost by `sync`: show its line diff and offer `download_file`. Files only on the board are usually
  written by the program (logs, data). `sync` deletes only with `delete`, and only after the user agrees.

## Ask the user first

- Before `install_firmware` with `confirm=true` (it erases the board; files are backed up and put back),
  and before deleting files or replacing `main.py`/`boot.py` they didn't ask about.
- Before `rescue_board` on native-USB boards (ESP32-S3/C3, Pico): they may need to press reset.

## Good to know

- `board_info` first when you don't know the board; `run_code` for quick REPL-like checks.
- A missing driver (`ImportError: no module named 'ssd1306'`): `install_package`, not copied code.
- Port busy: the error names who has it. VS Code's MPY Workbench 0.4.5+ shares the board; older: ask the
  user to run "MPY Workbench: Release Serial Port". Another Claude session: don't retry in a loop.
- Several boards: pass `port` (see `list_ports`).

Without the MCP tools, the same actions work from the shell:
`python3 "${CLAUDE_PLUGIN_ROOT}/bin/mpywb" --help` (e.g. `run main.py --timeout 10`, `follow`).
