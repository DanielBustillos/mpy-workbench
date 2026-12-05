"""mpywb: run and sync MicroPython code on a board from the terminal.

  mpywb ports                       serial ports, and which look like boards
  mpywb info                        MicroPython version, chip, free memory and flash
  mpywb run main.py [--timeout 10]  upload if changed, run, print output/traceback
  mpywb exec "print(1+1)"           run a few lines on the board
  mpywb output [--seconds 3]        what a running program prints, without stopping it
  mpywb follow                      watch a running program's output live (Ctrl-C quits, it keeps running)
  mpywb stop | reset                Ctrl-C | soft reset
  mpywb put lib/                    upload changed files (checked by SHA-256)
  mpywb ls [/lib] | cat /boot.py    look at the board's files
  mpywb diff [main.py]              what differs between the project and the board
  mpywb sync [--delete] [--dry-run] make the board match the project (.mpyignore applies)
  mpywb mcp                         MCP server on stdio (for Claude Code and other agents)

--port picks the board (else $MPYWB_PORT, else the only board plugged in).
Exit codes: 0 done, 1 the program raised an error, 2 the tool could not do it.
"""
import argparse
import sys

from . import __version__


def main(argv=None):
    ap = argparse.ArgumentParser(prog="mpywb", description="Run and sync MicroPython code on a board.", epilog=__doc__.split("\n\n", 1)[1], formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", help="serial port (default: $MPYWB_PORT or the only board plugged in)")
    ap.add_argument("--version", action="version", version="mpywb " + __version__)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("ports")
    sub.add_parser("info")
    p = sub.add_parser("run")
    p.add_argument("file")
    p.add_argument("--timeout", type=float, default=10)
    p.add_argument("--stop", action="store_true", help="stop the program at the timeout instead of leaving it running")
    p.add_argument("--device-path")
    p = sub.add_parser("exec")
    p.add_argument("code")
    p.add_argument("--timeout", type=float, default=10)
    p = sub.add_parser("output")
    p.add_argument("--seconds", type=float, default=3)
    p = sub.add_parser("follow")
    p.add_argument("--log", help=argparse.SUPPRESS)  # set when the MCP server starts a background follower
    p.add_argument("--parent", type=int, help=argparse.SUPPRESS)
    sub.add_parser("stop")
    sub.add_parser("reset")
    p = sub.add_parser("put")
    p.add_argument("path")
    p.add_argument("--device-path")
    p = sub.add_parser("ls")
    p.add_argument("path", nargs="?", default="/")
    p = sub.add_parser("cat")
    p.add_argument("path")
    p = sub.add_parser("diff")
    p.add_argument("path", nargs="?")
    p = sub.add_parser("sync")
    p.add_argument("--delete", action="store_true", help="also delete board files that are not in the project")
    p.add_argument("--dry-run", action="store_true", help="only say what would change")
    sub.add_parser("mcp")
    sub.add_parser("hook-upload", help=argparse.SUPPRESS)
    a = ap.parse_args(argv)

    if a.cmd == "hook-upload":
        return _hook_upload()
    if a.cmd == "mcp":
        from .mcp_server import serve
        serve()
        return 0

    from . import portlock, tools
    from .board import BoardError

    portlock.task = "mpywb " + a.cmd
    if a.cmd == "follow" and a.log:
        from . import follow
        return follow.run_daemon(a.port, a.log, a.parent or 0)

    try:
        rc = 0
        if a.cmd == "ports":
            text = tools.tool_list_ports()
        elif a.cmd == "info":
            text = tools.tool_board_info(a.port)
        elif a.cmd == "run":
            text, r = tools.tool_run_file(a.file, a.port, a.timeout, a.stop, a.device_path)
            rc = 1 if r["error"].strip() and not r["stopped"] else 0
        elif a.cmd == "exec":
            text, r = tools.tool_run_code(a.code, a.port, a.timeout)
            rc = 1 if r["error"].strip() and not r["stopped"] else 0
        elif a.cmd == "output":
            text = tools.tool_read_output(a.port, a.seconds)
        elif a.cmd == "follow":
            from . import follow
            from .board import pick_port
            return follow.follow_here(pick_port(a.port), tools.project_dir())
        elif a.cmd == "stop":
            text = tools.tool_stop(a.port)
        elif a.cmd == "reset":
            text = tools.tool_soft_reset(a.port)
        elif a.cmd == "put":
            text = tools.tool_upload(a.path, a.port, a.device_path)
        elif a.cmd == "diff":
            text = tools.tool_diff(a.path, a.port)
        elif a.cmd == "sync":
            text = tools.tool_sync(a.port, a.delete, a.dry_run)
        elif a.cmd == "ls":
            text = tools.tool_list_files(a.path, a.port)
        else:
            text = tools.tool_read_file(a.path, a.port)
    except (BoardError, RuntimeError) as e:
        print("mpywb: %s" % e, file=sys.stderr)
        return 2
    print(text)
    return rc


def _hook_upload():
    """Claude Code PostToolUse hook (Edit/Write): uploads the edited file. Never fails the
    tool call: problems become a note for Claude, and non-board projects are left alone."""
    import json

    from . import tools

    try:
        event = json.load(sys.stdin)
    except ValueError:
        return 0
    try:
        note = tools.hook_upload(event)
    except Exception as e:  # never break Claude's edit because of the board
        note = "Auto-upload skipped: %s" % e
    if note:
        print(json.dumps({"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": note}}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
