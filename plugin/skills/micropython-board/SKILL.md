---
name: micropython-board
description: Run, upload and debug MicroPython code on a real board connected by USB (ESP32, ESP32-S3/C3, ESP8266, Raspberry Pi Pico/RP2040 and others). Use it whenever the user wants code to run "on the board", "on the ESP32", "on the Pico" or "on the microcontroller", wants to blink an LED, read a sensor, test a pin, see what the board prints, fix a traceback from the board, upload files, or check what is on the board — even if they don't say MicroPython.
---

# MicroPython board

The **board** MCP tools of this plugin talk to the board over USB. Work on the files in the
project as usual; the board mirrors the project: `lib/util.py` here is `/lib/util.py` on the board.

## The loop

1. Write or edit the file in the project (for a program meant to start on power-up, that's `main.py`).
2. `run_file` with its path: it uploads the file if it changed, runs it and returns the output and
   the traceback. Tracebacks name the project file and line, so fix that line and run again.
3. Upload helper modules the file imports with `upload` (a folder works too) before running it.
   `run_file` only uploads the file it runs.
4. Programs that loop forever (blink, sensors, web servers) keep running after the timeout. Use
   `read_output` to see what they print and `stop` before doing something else.

## Good to know

- `board_info` first when you don't know the board: chip, MicroPython version, free memory.
- `run_code` is for quick checks, like the REPL: `import machine; print(machine.freq())`,
  scanning I2C (`machine.I2C(0).scan()`), reading a pin.
- If a changed module doesn't take effect, `soft_reset` clears what was imported.
- If the port is busy, another program has it open. When it's VS Code with the MPY Workbench
  extension, ask the user to run "MPY Workbench: Release Serial Port" there.
- Several boards plugged in: pass `port` (see `list_ports`).
- Don't delete or overwrite files on the board the user didn't ask about, and don't replace
  `main.py` or `boot.py` unless that is the task: they run at every power-up.

## Without the MCP tools

The same actions work from the shell:

```bash
python3 "${CLAUDE_PLUGIN_ROOT}/bin/mpywb" run main.py --timeout 10
python3 "${CLAUDE_PLUGIN_ROOT}/bin/mpywb" --help
```
