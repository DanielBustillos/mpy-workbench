# MPY Workbench: MicroPython board tools for Claude and any MCP client

<!-- mcp-name: io.github.DanielBustillos/mpy-workbench -->

Let Claude run, upload and debug MicroPython on your board. Plug in an ESP32, a Raspberry Pi Pico or another MicroPython board, and ask: *"make the LED blink every half second"*. Claude writes the code, runs it on the board, reads the output and the traceback, and fixes it. It also installs MicroPython on an ESP32: it reads the chip, picks the build that fits, keeps a copy of the board's files and puts them back.

Free and open source (MIT): no account, no usage limit. Works in Claude Code, Claude Desktop, Cursor, Codex, VS Code with Copilot, or as the `mpywb` command. No VS Code needed: the only requirement is Python 3.8 or newer; everything else (mpremote, esptool) is installed on first use, in a folder of its own. Website: https://danielbustillos.github.io/mpy-workbench/

## Install

In Claude Code:

```
/plugin marketplace add DanielBustillos/mpy-workbench
/plugin install mpy-workbench@mpy-workbench
```

Or only the 19 board tools, without auto-upload, the status lines or the `/mpy-workbench` commands, in one line (needs [uv](https://docs.astral.sh/uv/getting-started/installation/)):

```bash
claude mcp add mpy-workbench -- uvx mpy-workbench mcp
```

In **Claude Desktop** (the chat app, not Claude Code): download [mpy-workbench-0.4.0.mcpb](https://github.com/DanielBustillos/mpy-workbench/releases/download/plugin-v0.4.0/mpy-workbench-0.4.0.mcpb)
(newer versions: the releases named *Claude plugin x.y.z* on the [Releases page](https://github.com/DanielBustillos/mpy-workbench/releases?q=plugin-v&expanded=true)),
open it, pick your project folder and click **Install**. Then ask Claude, for example, "blink the LED on my ESP32".

Cursor, Codex and VS Code Copilot: see [Other MCP clients](#other-mcp-clients-cursor-codex-vs-code-copilot).

## What you can ask

- "Install MicroPython on this ESP32."
- "Scan the I2C bus and tell me what's connected."
- "Read the DHT22 on GPIO 4 every 2 seconds and log it to a CSV on the board."
- "Connect to my Wi-Fi and publish the temperature to MQTT every minute."
- "Install ssd1306 and show the temperature on the display."
- "main.py crashes after a few minutes. Find out why and fix it."
- "My board is stuck in a boot loop. Get it back."


## What Claude can do

| Tool | What it does |
|---|---|
| `run_file` | Uploads every project file that changed (syntax-checked first), runs the file, returns output and traceback |
| `run_code` | Runs a few lines, like the REPL |
| `read_output` / `stop` | Reads what a program that keeps running printed, or stops it |
| `upload` | Uploads a file or folder; only what changed, checked by SHA-256 |
| `sync` / `diff` | Makes the board match the project folder, or shows which files are out of date and which side changed since they last matched, per board (for one file: a line diff, or what each side changed when both did, to merge them) |
| `list_files` / `read_file` | Looks at the board's files |
| `board_info` / `list_ports` | Chip, MicroPython version, memory, ports |
| `soft_reset` / `hard_reset` | Clears memory and imported modules, or restarts the board completely and shows its boot output |
| `install_package` | Installs libraries with mip (`ssd1306`, `aioble`, `github:org/repo`…); this computer downloads them, no Wi-Fi needed |
| `delete_file` / `download_file` | Deletes one file or folder on the board, or copies a board file (logs, CSV, binaries) into the project |
| `rescue_board` | Gets back a board a program took over (a loop that ignores Ctrl-C, a crash or deep-sleep loop) and renames `/main.py` |
| `firmware_info` | Reads an ESP32's chip with esptool (flash, PSRAM, USB) and says which MicroPython build from micropython.org fits it; works on boards without MicroPython |
| `install_firmware` | Puts MicroPython on an ESP32 or updates it: without `confirm` only the plan; with it, keeps a copy of the board's files in `.mpy-workbench/backups/`, erases, writes, checks and puts the files back. On a Pico it gives the manual steps (hold BOOTSEL, copy the UF2) |

Project files keep their path on the board: `lib/util.py` here is `/lib/util.py` there.

**Live output.** A program that keeps running after `run_file`'s timeout (a blink, a sensor loop, a server)
goes on writing what it prints to `.mpy-workbench/output.log` in the project, live. Watch it with
`tail -f .mpy-workbench/output.log` or `mpywb follow`. A background process holds the port for that, and gives it
up as soon as any command needs the board, the program ends or Claude's session closes.

## Seeing what happens on the board

- **One line per board action:** after each upload Claude makes, and after each board tool, you see a line
  such as `↑ MPY: lib/sensor.py uploaded to the board (/dev/cu.usbmodem101, 0.4 s)`,
  `▶ MPY: Ran /main.py, finished (1.2 s)` or `✗ MPY: main.py not uploaded to the board (syntax error, line 12)`.
  Lookups (listing or reading files) stay quiet; failures are always shown.
- **Commands:** `/mpy-workbench:board` (board, port and which files are out of date), `/mpy-workbench:run [file]`,
  `/mpy-workbench:sync` (shows what would change first, and asks before overwriting changes made on the board) and
  `/mpy-workbench:stop`.

## The board follows the project

- **Auto-upload:** in a MicroPython project (one with a `.mpy-workbench/` folder or a `.mpyignore` file), every file Claude writes or edits goes to the board right away, and Claude is told. Other projects are never touched. Set `MPYWB_AUTO_UPLOAD=1` to do it in any project, or `0` to turn it off.
- **Ignore rules:** `.mpyignore` (or `.mpy-workbench/.mpyignore`, the one the VS Code extension uses) lists what stays off the board, one pattern per line: `*.md`, `docs/`, `/secret.py`, `**/test_*`. `.git`, `node_modules`, `__pycache__` and similar are always skipped.
- **Sync:** `sync` uploads every file that differs; files that are only on the board are kept unless you ask to delete them (`dry_run` shows the plan first).
- **Before running:** `run_file` first uploads every project file that differs from the board (so a changed module it imports is not left stale), never deleting anything.
- **Syntax check:** `run_file`, `upload`, `sync` and auto-upload compile changed `.py` files on your computer first; with a syntax error nothing is uploaded and the error names the file and line. `MPYWB_SYNTAX_CHECK=0` turns it off.
- **Two sessions, one board:** commands from different Claude Code sessions (or the terminal) take turns on a board; one waits up to 20 s (`MPYWB_LOCK_WAIT`) for the other, then says who has it. A busy port names the program holding it (macOS, Linux), and a port that doesn't exist says so and lists the ports there are.

## From the terminal

The same tool works without Claude:

```bash
pip install mpy-workbench   # or run python3 plugin/bin/mpywb without installing
mpywb run main.py
mpywb diff               # what differs between the project and the board
mpywb sync --dry-run     # what sync would upload
mpywb follow             # watch a running program's output live (Ctrl-C quits)
mpywb --help
```

## Other MCP clients (Cursor, Codex, VS Code Copilot)

The board tools are a standard MCP server on stdio. `CLAUDE_PROJECT_DIR` tells it where your project is (otherwise it
uses the folder the client starts it in), so `run_file` and `sync` upload the right files.

**Cursor** (`~/.cursor/mcp.json`):

```json
{ "mcpServers": { "mpy-workbench": { "command": "uvx", "args": ["mpy-workbench", "mcp"], "env": { "CLAUDE_PROJECT_DIR": "${workspaceFolder}" } } } }
```

**VS Code with Copilot** (`.vscode/mcp.json`; note the `servers` key):

```json
{ "servers": { "mpy-workbench": { "command": "uvx", "args": ["mpy-workbench", "mcp"], "env": { "CLAUDE_PROJECT_DIR": "${workspaceFolder}" } } } }
```

**OpenAI Codex:** run `codex mcp add mpy-workbench -- uvx mpy-workbench mcp` once, then start Codex in your project folder.

**Claude Desktop by hand** (`claude_desktop_config.json`): the same as Cursor, with the absolute path of your project in `CLAUDE_PROJECT_DIR`.

Without uv: `pip install mpy-workbench` and use `"command": "mpywb", "args": ["mcp"]`.

## With VS Code

The [MPY Workbench extension](https://marketplace.visualstudio.com/items?itemName=DanielBucam.mpy-workbench) keeps the port open while VS Code works with the board. From version 0.4.5 it shares it: Claude's calls go through VS Code, and what Claude runs shows in the **MPY Board** terminal. With an older version, run **MPY Workbench: Release Serial Port** there first.

## Windows

The plugin starts `python3`. If your Python is called `python` or `py`, set `MPYWB_PYTHON` (for example in the `env` section of Claude Code's `settings.json`: `"MPYWB_PYTHON": "python"`).

## Troubleshooting

- **Port busy:** close Thonny or any serial monitor. If VS Code holds it, update the extension to 0.4.5 or newer (it then shares the port), or run **MPY Workbench: Release Serial Port**.
- **Board not detected:** try another USB cable (many only charge). CH340 and CP210x boards may need the chip's driver on macOS and Windows. On Linux, add yourself to the `dialout` group (`sudo usermod -aG dialout $USER`, then log in again).
- **Installing MicroPython fails to connect:** hold BOOT, press and release RESET (or plug the board in while holding BOOT), release BOOT and try again.
- **`python3` not found on Windows:** set `MPYWB_PYTHON` (see [Windows](#windows)).

## Limits

- Installing MicroPython is automatic on the ESP32 family only; tested on real ESP32-C3 boards. On a Raspberry Pi Pico, hold BOOTSEL while plugging it in and copy the UF2 from micropython.org to the drive that appears.
- MicroPython over USB only: CircuitPython, WebREPL (Wi-Fi) and Bluetooth aren't supported.

- Boards with a USB-serial chip (CP210x, CH340, FTDI: many ESP32 dev boards) open with DTR and RTS low, so opening the port doesn't reset them. If a board needs the old behaviour, set `MPYWB_RESET_ON_OPEN=1`.
- Tested with a board on macOS (ESP32-S3). Windows and Linux are covered by the automatic tests, without a board.
