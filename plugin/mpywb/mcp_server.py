"""MCP server (stdio) for MicroPython boards, with no dependency beyond Python itself:
it speaks JSON-RPC over stdin/stdout. mpremote is installed on the first call that
needs the board (deps.py), so the server starts instantly.
"""
import contextlib
import io
import json
import sys
import traceback

from . import __version__
from . import portlock, tools
from .board import BoardError

PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]

PORT = {"type": "string", "description": "Serial port, e.g. /dev/cu.usbmodem101 or COM3. Leave out to use the only board plugged in (or $MPYWB_PORT)."}
TIMEOUT = {"type": "number", "description": "Seconds to wait for the program to end (default 10)."}

TOOLS = [
    {
        "name": "list_ports",
        "description": "List the serial ports on this computer and which ones look like MicroPython boards.",
        "inputSchema": {"type": "object", "properties": {}},
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
    {
        "name": "board_info",
        "description": "MicroPython version, chip, free memory and free flash of the connected board.",
        "inputSchema": {"type": "object", "properties": {"port": PORT}},
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
    {
        "name": "run_file",
        "description": (
            "Run a project file on the board as __main__. First every project file that differs from the board "
            "(the file and the modules it imports) is uploaded, compared by SHA-256; nothing is deleted. Same path "
            "on the board as in the project: lib/x.py -> /lib/x.py. Changed .py files are syntax-checked first: "
            "with a syntax error nothing is uploaded or run and the error names file and line. Returns the printed output "
            "and the traceback if it failed. Programs that loop forever (blink, sensors, servers) keep running "
            "after the timeout unless stop_at_timeout is true. Their output then goes on live to "
            ".mpy-workbench/output.log in the project: to let the user watch it, give them the tail -f command "
            "the result names (don't run mpremote or a serial monitor yourself: it fights for the port and stops "
            "the live log). read_output returns what is new, stop ends the program."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "File on this computer, relative to the project folder."},
                "port": PORT,
                "timeout": TIMEOUT,
                "stop_at_timeout": {"type": "boolean", "description": "Stop the program with Ctrl-C at the timeout instead of leaving it running (default false)."},
                "device_path": {"type": "string", "description": "Board path to upload to and run, if not the project path."},
            },
            "required": ["path"],
        },
        "annotations": {"destructiveHint": False, "openWorldHint": False},
    },
    {
        "name": "run_code",
        "description": "Run a few lines of MicroPython on the board (like typing them in the REPL) and return what they print, e.g. to check a pin, list I2C devices or try an expression.",
        "inputSchema": {
            "type": "object",
            "properties": {"code": {"type": "string", "description": "MicroPython code to run on the board."}, "port": PORT, "timeout": TIMEOUT},
            "required": ["code"],
        },
        "annotations": {"destructiveHint": False, "openWorldHint": False},
    },
    {
        "name": "read_output",
        "description": (
            "Read what a program left running by run_file printed since the last read (from the live log "
            ".mpy-workbench/output.log), or listen on the board for a few seconds, without stopping it."
        ),
        "inputSchema": {"type": "object", "properties": {"port": PORT, "seconds": {"type": "number", "description": "How long to listen (default 3)."}}},
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
    {
        "name": "stop",
        "description": "Stop the program running on the board (Ctrl-C).",
        "inputSchema": {"type": "object", "properties": {"port": PORT}},
        "annotations": {"destructiveHint": False, "idempotentHint": True, "openWorldHint": False},
    },
    {
        "name": "soft_reset",
        "description": "Soft-reset the board: clears memory and imported modules. Use it when a changed module doesn't seem to take effect.",
        "inputSchema": {"type": "object", "properties": {"port": PORT}},
        "annotations": {"destructiveHint": False, "openWorldHint": False},
    },
    {
        "name": "upload",
        "description": "Upload a project file or folder to the board (same path on the board as in the project). Only files whose bytes differ are sent; each one is checked by SHA-256 afterwards. .py files are syntax-checked first: with an error nothing is uploaded.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "File or folder on this computer, relative to the project folder."},
                "port": PORT,
                "device_path": {"type": "string", "description": "Board path, if not the project path."},
            },
            "required": ["path"],
        },
        "annotations": {"destructiveHint": True, "openWorldHint": False},
    },
    {
        "name": "list_files",
        "description": "List the files and folders in a folder on the board.",
        "inputSchema": {"type": "object", "properties": {"path": {"type": "string", "description": "Board folder (default /)."}, "port": PORT}},
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
    {
        "name": "diff",
        "description": (
            "Which files are out of date: compares the project with the board by SHA-256. Without a path: lists files "
            "that differ, are only in the project or only on the board (rules from .mpyignore), and for each one which "
            "side changed since the last time they matched (changed in the project, changed on the board, both, "
            "deleted on one side); each board keeps its own record. With a path: the line diff between the board copy and "
            "the project file; when both sides changed, what each side changed since the last sync, so the two can be merged."
        ),
        "inputSchema": {"type": "object", "properties": {
            "path": {"type": "string", "description": "Project file to diff (optional)."},
            "exact": {"type": "boolean", "description": "Read every board file instead of trusting files whose size is unchanged since the last sync (slower: ~25 ms per file; catches same-size edits made on the board)."},
            "port": PORT}},
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
    {
        "name": "sync",
        "description": (
            "Make the board match the project folder: upload every file that differs or is missing (checked by SHA-256; "
            ".mpyignore and .mpy-workbench/.mpyignore are respected). Board-only files are kept unless delete is true. "
            "Changed .py files are syntax-checked first: with an error nothing is uploaded. Use dry_run first when unsure."
        ),
        "inputSchema": {"type": "object", "properties": {
            "port": PORT,
            "delete": {"type": "boolean", "description": "Also delete board files that are not in the project (default false). Ask the user first."},
            "dry_run": {"type": "boolean", "description": "Only report what would change."},
        }},
        "annotations": {"destructiveHint": True, "openWorldHint": False},
    },
    {
        "name": "install_package",
        "description": (
            "Install MicroPython libraries on the board with mip (like `mpremote mip install`): micropython-lib "
            "packages such as ssd1306, aioble or umqtt.simple, or github:org/repo "
            "and URLs to a package.json or a .py file. This computer downloads them, so the board needs no Wi-Fi. "
            "Installs compiled .mpy files into /lib by default."
        ),
        "inputSchema": {"type": "object", "properties": {
            "packages": {"type": "array", "items": {"type": "string"}, "description": "Package names or URLs, e.g. [\"ssd1306\"], [\"umqtt.simple@latest\"], [\"github:org/repo\"]."},
            "target": {"type": "string", "description": "Board folder to install into (default: the board's /lib)."},
            "index": {"type": "string", "description": "Package index URL (default micropython.org's)."},
            "mpy": {"type": "boolean", "description": "Install compiled .mpy files (default true); false installs the .py sources."},
            "port": PORT,
        }, "required": ["packages"]},
        "annotations": {"destructiveHint": False, "openWorldHint": True},
    },
    {
        "name": "delete_file",
        "description": "Delete one file or folder on the board. A folder that is not empty needs recursive=true (ask the user first).",
        "inputSchema": {"type": "object", "properties": {
            "path": {"type": "string", "description": "File or folder on the board, e.g. /old.py or /data."},
            "recursive": {"type": "boolean", "description": "Delete a folder with everything inside (default false)."},
            "port": PORT,
        }, "required": ["path"]},
        "annotations": {"destructiveHint": True, "openWorldHint": False},
    },
    {
        "name": "download_file",
        "description": (
            "Copy a file from the board into the project (any file: logs, CSV, images, .mpy). It goes to the same path as on the "
            "board (/data/log.csv → data/log.csv) unless local_path says otherwise. An existing different project file is "
            "only replaced with overwrite=true."
        ),
        "inputSchema": {"type": "object", "properties": {
            "path": {"type": "string", "description": "File on the board, e.g. /data/log.csv."},
            "local_path": {"type": "string", "description": "Where to save it, relative to the project folder (file or folder)."},
            "overwrite": {"type": "boolean", "description": "Replace a project file that differs (default false)."},
            "port": PORT,
        }, "required": ["path"]},
        "annotations": {"destructiveHint": False, "openWorldHint": False},
    },
    {
        "name": "hard_reset",
        "description": (
            "Restart the board completely (machine.reset(), like its reset button): unlike soft_reset, boot.py and "
            "main.py run again and the hardware starts fresh. Returns what the board prints while it boots."
        ),
        "inputSchema": {"type": "object", "properties": {
            "seconds": {"type": "number", "description": "How long to show the boot output (default 3)."},
            "port": PORT,
        }},
        "annotations": {"destructiveHint": False, "openWorldHint": False},
    },
    {
        "name": "rescue_board",
        "description": (
            "Get back a board that a program has taken over: main.py in a loop that ignores Ctrl-C, a crash loop, deep "
            "sleep, or tools failing with 'does not answer'. Stops the program (catching it with Ctrl-C as it starts if "
            "needed) and renames /main.py to /main.py.disabled so the board starts at the REPL. On boards with native USB "
            "(ESP32-S3, Pico) it may need the user to press reset while it waits: tell them before calling it."
        ),
        "inputSchema": {"type": "object", "properties": {
            "wait": {"type": "number", "description": "Seconds to keep trying (default 20)."},
            "disable_main": {"type": "boolean", "description": "Rename /main.py once the board is caught (default true)."},
            "port": PORT,
        }},
        "annotations": {"destructiveHint": True, "openWorldHint": False},
    },
    {
        "name": "firmware_info",
        "description": (
            "Read an ESP32 board's chip with esptool (family, model, flash size, PSRAM, USB) and say what runs on it now "
            "and which MicroPython build from micropython.org fits it (newest stable, with its URL and flash address), plus "
            "the other builds for that chip and doubts esptool can't settle (e.g. WROVER PSRAM). Only reads; the board "
            "restarts. Works on boards that don't have MicroPython yet. Raspberry Pi Pico is not supported yet."
        ),
        "inputSchema": {"type": "object", "properties": {"port": PORT}},
        "annotations": {"readOnlyHint": True, "openWorldHint": True},
    },
    {
        "name": "install_firmware",
        "description": (
            "Put MicroPython on an ESP32 board (or update it): erases the whole flash and writes a build from "
            "micropython.org. Without confirm it changes nothing and returns the plan (chip, build, what gets erased): "
            "show it to the user and call again with confirm=true only after they agree. With confirm it copies the "
            "board's files to .mpy-workbench/backups/ in the project, downloads and checks the image, erases, writes, "
            "waits for MicroPython to answer and puts the files back. If esptool can't reach the board it says how to "
            "put it in download mode (BOOT button). Raspberry Pi Pico is not supported yet."
        ),
        "inputSchema": {"type": "object", "properties": {
            "port": PORT,
            "firmware": {"type": "string", "description": "Build to write, e.g. ESP32_GENERIC_S3-SPIRAM_OCT (default: the one firmware_info says fits)."},
            "version": {"type": "string", "description": "MicroPython version, e.g. 1.28.0 (default: newest stable)."},
            "confirm": {"type": "boolean", "description": "Really erase and write (default false: only the plan). Only after the user agreed."},
            "keep_files": {"type": "boolean", "description": "Copy the board's files first and put them back after (default true)."},
        }},
        "annotations": {"destructiveHint": True, "openWorldHint": True},
    },
    {
        "name": "read_file",
        "description": "Read a text file from the board.",
        "inputSchema": {"type": "object", "properties": {"path": {"type": "string", "description": "File on the board, e.g. /main.py (the leading / is optional)."}, "port": PORT}, "required": ["path"]},
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
]


def call_tool(name, a):
    port = a.get("port") or None
    if name == "list_ports":
        return tools.tool_list_ports()
    if name == "board_info":
        return tools.tool_board_info(port)
    if name == "run_file":
        text, r = tools.tool_run_file(a["path"], port, float(a.get("timeout") or 10), bool(a.get("stop_at_timeout")), a.get("device_path"))
        return text, bool(r["error"].strip())  # a traceback marks the call as an error
    if name == "run_code":
        text, r = tools.tool_run_code(a["code"], port, float(a.get("timeout") or 10))
        return text, bool(r["error"].strip())
    if name == "read_output":
        return tools.tool_read_output(port, float(a.get("seconds") or 3))
    if name == "stop":
        return tools.tool_stop(port)
    if name == "soft_reset":
        return tools.tool_soft_reset(port)
    if name == "upload":
        return tools.tool_upload(a["path"], port, a.get("device_path"))
    if name == "list_files":
        return tools.tool_list_files(a.get("path") or "/", port)
    if name == "diff":
        return tools.tool_diff(a.get("path") or None, port, bool(a.get("exact")))
    if name == "sync":
        return tools.tool_sync(port, bool(a.get("delete")), bool(a.get("dry_run")))
    if name == "read_file":
        return tools.tool_read_file(a["path"], port)
    if name == "install_package":
        return tools.tool_install(a["packages"], port, a.get("target") or None, a.get("index") or None,
                                  a.get("mpy") is not False)
    if name == "delete_file":
        return tools.tool_delete(a["path"], port, bool(a.get("recursive")))
    if name == "download_file":
        return tools.tool_download(a["path"], a.get("local_path") or None, port, bool(a.get("overwrite")))
    if name == "hard_reset":
        return tools.tool_hard_reset(port, float(a.get("seconds") or 3))
    if name == "rescue_board":
        return tools.tool_rescue(port, float(a.get("wait") or 20), a.get("disable_main") is not False)
    if name == "firmware_info":
        from . import firmware
        return firmware.tool_firmware_info(port)
    if name == "install_firmware":
        from . import firmware
        return firmware.tool_install_firmware(port, a.get("firmware") or None, a.get("version") or None,
                                              a.get("confirm") is True, a.get("keep_files") is not False)
    raise KeyError(name)


def handle(msg):
    """Answer for one JSON-RPC message, or None for notifications."""
    method = msg.get("method")
    mid = msg.get("id")
    if mid is None:
        return None  # notifications (initialized, cancelled…)
    if method == "initialize":
        asked = (msg.get("params") or {}).get("protocolVersion")
        return {"jsonrpc": "2.0", "id": mid, "result": {
            "protocolVersion": asked if asked in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[0],
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": "mpy-workbench", "title": "MPY Workbench (MicroPython board)", "version": __version__},
            "instructions": (
                "Tools for a MicroPython board on USB (ESP32, Raspberry Pi Pico and others). Edit files in the "
                "project as usual; run_file uploads what changed and runs it, returning output and tracebacks. "
                "The board's port is opened only during each call. A program left running keeps writing its "
                "output live to .mpy-workbench/output.log (tail -f it to watch); use read_output and stop "
                "instead of opening the port with mpremote."
            ),
        }}
    if method == "ping":
        return {"jsonrpc": "2.0", "id": mid, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": mid, "result": {"tools": TOOLS}}
    if method == "tools/call":
        p = msg.get("params") or {}
        name = p.get("name")
        args = p.get("arguments") or {}
        if name not in {t["name"] for t in TOOLS}:
            return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": "Unknown tool: %s" % name}}
        stray = io.StringIO()
        portlock.task = "the %s tool" % name
        try:
            with contextlib.redirect_stdout(stray):  # stdout belongs to the protocol
                text, is_error = call_tool(name, args), False
                if isinstance(text, tuple):
                    text, is_error = text
        except (BoardError, RuntimeError, KeyError, ValueError) as e:
            text, is_error = str(e), True
        except Exception as e:
            text, is_error = "%s: %s\n%s" % (type(e).__name__, e, traceback.format_exc(limit=3)), True
        if stray.getvalue():
            sys.stderr.write(stray.getvalue())
        return {"jsonrpc": "2.0", "id": mid, "result": {"content": [{"type": "text", "text": text}], "isError": is_error}}
    return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "Method not found: %s" % method}}


def serve(stdin=None, stdout=None):
    stdin = stdin or sys.stdin
    stdout = stdout or sys.stdout
    for line in stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}
        else:
            msgs = msg if isinstance(msg, list) else [msg]
            replies = [r for r in (handle(m) for m in msgs) if r is not None]
            reply = replies if isinstance(msg, list) else (replies[0] if replies else None)
        if reply:
            stdout.write(json.dumps(reply) + "\n")
            stdout.flush()


def main():
    serve()


if __name__ == "__main__":
    main()
