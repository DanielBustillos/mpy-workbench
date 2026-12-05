---
name: micropython-board
description: Run, upload and debug MicroPython code on a real board connected by USB (ESP32, ESP32-S3/C3, ESP8266, Raspberry Pi Pico/RP2040 and others). Use it whenever the user wants code to run "on the board", "on the ESP32", "on the Pico" or "on the microcontroller", wants to blink an LED, read a sensor, test a pin, see what the board prints, fix a traceback from the board, upload files, or check what is on the board — even if they don't say MicroPython.
---

# MicroPython board

The **board** MCP tools of this plugin talk to the board over USB. Work on the files in the
project as usual; the board mirrors the project: `lib/util.py` here is `/lib/util.py` on the board.

## The loop

1. Write or edit the file in the project (for a program meant to start on power-up, that's `main.py`).
2. `run_file` with its path: it uploads every project file that changed (the file and the modules it
   imports; nothing on the board is deleted), runs the file and returns the output and the traceback.
   Tracebacks name the project file and line, so fix that line and run again.
3. Changed `.py` files are syntax-checked on this computer first: with a syntax error nothing is
   uploaded or run, and the error names the file and line. Fix it and run again.
4. Programs that loop forever (blink, sensors, web servers) keep running after the timeout. Use
   `read_output` to see what they printed since and `stop` before doing something else.

## Showing output live

`run_file` returns when the program ends or at its timeout. A program left running keeps writing
what it prints, live, to `.mpy-workbench/output.log` in the project; the result of `run_file`
gives the exact command to watch it.

Whenever `run_file` leaves a program running, show its output to the user live without being asked:
- If you have a tool that runs a command in a terminal the user can see (for example the Terminal
  panel of the Claude desktop app), run the watch command from the `run_file` result there right away
  and say where to look. Reuse the same terminal tab for later runs instead of opening a new one.
- Otherwise give the user the command (`tail -f .mpy-workbench/output.log`) to run in a terminal.
- Running it with your own shell tool doesn't count: the user doesn't see that output.

Keep using `read_output` yourself to read what the program printed.

Never run `mpremote`, `screen` or a serial monitor on the port yourself to show output: only one
program can hold the port, so it fights with these tools and ends the live log.

## Keeping the board in step

- In a MicroPython project (`.mpy-workbench/` or `.mpyignore` present) every file you write or
  edit is uploaded right away by a hook; its note tells you if an upload failed.
- `diff` shows which files are out of date and which side changed since they last matched (each
  board has its own record). With a path: a line diff; when both sides changed, what each side
  changed since the last sync, so you can apply the board's changes to the project file and upload it.
- Files `diff` lists as only on the board and never synced are usually written by the program (logs,
  data). Offer `download_file`, or listing them in `.mpy-workbench/.mpyignore` so they stop being reported.
- `sync` uploads everything that differs. Use `dry_run` first; only use `delete` after the user
  agrees, since it removes files that are only on the board. A file `diff` says was changed on the
  board would be overwritten: show the user its line diff first, and `download_file` it if they
  want to keep the board's version.

## Good to know

- `board_info` first when you don't know the board: chip, MicroPython version, free memory.
- `run_code` is for quick checks, like the REPL: `import machine; print(machine.freq())`,
  scanning I2C (`machine.I2C(0).scan()`), reading a pin.
- If a changed module doesn't take effect, `soft_reset` clears what was imported. `hard_reset` restarts
  the board like its reset button (main.py runs again) and shows what it prints while booting.
- A missing driver (`ImportError: no module named 'ssd1306'`): `install_package` installs it from
  micropython-lib or `github:org/repo` into /lib. Don't copy library code into the project by hand.
- `download_file` copies a board file (a log, a CSV the program wrote) into the project; `delete_file`
  removes one file or folder (ask before deleting what you didn't create).
- If every tool says the board does not answer, or a main.py keeps restarting or sleeping,
  `rescue_board` stops it and renames /main.py to /main.py.disabled. On native USB boards (ESP32-S3,
  Pico) ask the user first to be ready to press the reset button while it waits.
- A board without MicroPython (new, or with Arduino or factory firmware), or one the user wants on a newer
  MicroPython: `firmware_info` says the chip and the build that fits. `install_firmware` without `confirm`
  returns the plan: show it, say that erasing can't be undone (the board's files are copied to
  .mpy-workbench/backups/ and put back), and only after the user agrees call it with `confirm=true`. If
  firmware_info notes a doubt (WROVER PSRAM, N8R8 modules), ask the user which board they have. If
  esptool can't reach the board, ask the user to hold BOOT, press RESET, let go of BOOT. Pico: not yet.
- If the port is busy, the error names the program that has it open (on macOS and Linux). VS Code with
  MPY Workbench 0.4.5 or newer shares the board (the tools work through it); with an older version, ask
  the user to update it or to run "MPY Workbench: Release Serial Port" there.
- Two Claude Code sessions on one board take turns: a command waits up to 20 s for the other session's
  command to end, then says the board is busy. Don't retry in a loop; tell the user.
- "Port … not found" means that port doesn't exist; the error lists the ports there are.
- Several boards plugged in: pass `port` (see `list_ports`).
- Don't delete or overwrite files on the board the user didn't ask about, and don't replace
  `main.py` or `boot.py` unless that is the task: they run at every power-up.

## Without the MCP tools

The same actions work from the shell:

```bash
python3 "${CLAUDE_PLUGIN_ROOT}/bin/mpywb" run main.py --timeout 10
python3 "${CLAUDE_PLUGIN_ROOT}/bin/mpywb" follow    # a running program's output, live
python3 "${CLAUDE_PLUGIN_ROOT}/bin/mpywb" --help
```
