"""mpywb: run and sync MicroPython code on a board from the terminal.

  mpywb ports                       serial ports, and which look like boards
  mpywb info                        MicroPython version, chip, free memory and flash
  mpywb run main.py [--timeout 10]  upload if changed, run, print output/traceback
  mpywb exec "print(1+1)"           run a few lines on the board
  mpywb output [--seconds 3]        what a running program prints, without stopping it
  mpywb stop | reset                Ctrl-C | soft reset
  mpywb put lib/                    upload changed files (checked by SHA-256)
  mpywb ls [/lib] | cat /boot.py    look at the board's files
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
    sub.add_parser("stop")
    sub.add_parser("reset")
    p = sub.add_parser("put")
    p.add_argument("path")
    p.add_argument("--device-path")
    p = sub.add_parser("ls")
    p.add_argument("path", nargs="?", default="/")
    p = sub.add_parser("cat")
    p.add_argument("path")
    sub.add_parser("mcp")
    a = ap.parse_args(argv)

    if a.cmd == "mcp":
        from .mcp_server import serve
        serve()
        return 0

    from . import tools
    from .board import BoardError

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
        elif a.cmd == "stop":
            text = tools.tool_stop(a.port)
        elif a.cmd == "reset":
            text = tools.tool_soft_reset(a.port)
        elif a.cmd == "put":
            text = tools.tool_upload(a.path, a.port, a.device_path)
        elif a.cmd == "ls":
            text = tools.tool_list_files(a.path, a.port)
        else:
            text = tools.tool_read_file(a.path, a.port)
    except (BoardError, RuntimeError) as e:
        print("mpywb: %s" % e, file=sys.stderr)
        return 2
    print(text)
    return rc


if __name__ == "__main__":
    sys.exit(main())
