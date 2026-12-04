"""The actions an agent can take, shared by the command line (cli.py) and the MCP
server (mcp_server.py). Each returns plain text meant to be read by a person or a model.

Paths on this computer are relative to the project folder ($CLAUDE_PROJECT_DIR, else
the current folder). A project file goes to the same path on the board: lib/util.py on
this computer is /lib/util.py on the board.
"""
import os

from .board import Board, BoardError, list_ports, pick_port

SKIP_DIRS = {".git", ".hg", ".svn", "__pycache__", "node_modules", ".venv", "venv", ".vscode", ".idea", ".mpy-workbench", ".claude"}
SKIP_FILES = {".DS_Store"}


def project_dir():
    return os.path.abspath(os.environ.get("CLAUDE_PROJECT_DIR") or os.getcwd())


def local_path(path):
    p = os.path.expanduser(path)
    return os.path.abspath(p if os.path.isabs(p) else os.path.join(project_dir(), p))


def project_relative(local):
    """Path inside the project ("lib/util.py"), or None if the file is outside it
    (including on another drive on Windows, where relpath can't be computed)."""
    try:
        rel = os.path.relpath(local, project_dir())
    except ValueError:
        return None
    return None if rel.startswith("..") else rel.replace(os.sep, "/")


def device_path_for(local, device_path=None):
    """Board path for a local file: the given one, else its path inside the project."""
    if device_path:
        return device_path if device_path.startswith("/") else "/" + device_path
    return "/" + (project_relative(local) or os.path.basename(local))


def _status_line(r, timeout):
    if r["still_running"]:
        return "Still running after %g s (left running; use stop to end it, read_output to see more)." % timeout
    if r["stopped"]:
        return "Stopped with Ctrl-C after %g s." % timeout
    return "Finished with an error." if r["error"] else "Finished."


def _format_run(r, timeout, header=""):
    parts = [header] if header else []
    parts.append(_status_line(r, timeout))
    parts.append("--- output ---\n" + (r["output"] if r["output"].strip() else "(no output)"))
    if r["error"].strip():
        parts.append("--- error ---\n" + r["error"].rstrip())
    return "\n".join(parts)


def tool_list_ports():
    ports = list_ports()
    if not ports:
        return "No serial ports found. Plug the board in with a data cable (some USB cables only charge)."
    lines = []
    for p in ports:
        tag = " ← MicroPython board?" if p["likely_micropython"] else ""
        lines.append("%s  %s%s%s" % (p["port"], p["description"], (" (" + p["maker"] + ")") if p["maker"] else "", tag))
    return "\n".join(lines)


def tool_board_info(port=None):
    port = pick_port(port)
    with Board(port) as b:
        i = b.info()
    return ("Port: %s\nMicroPython %s (%s) on %s\nFree memory: %d bytes\nFlash: %d of %d bytes free"
            % (port, i["version"], i["implementation"], i["machine"], i["free_memory_bytes"], i["flash_free_bytes"], i["flash_total_bytes"]))


def tool_run_file(path, port=None, timeout=10.0, stop_at_timeout=False, device_path=None):
    from .codegen import run_file_code

    local = local_path(path)
    if not os.path.isfile(local):
        raise BoardError("No such file on this computer: %s" % local)
    dev = device_path_for(local, device_path)
    trace = project_relative(local) or os.path.basename(local)
    port = pick_port(port)
    with Board(port) as b:
        b.stop()
        state = b.put(local, dev)
        r = b.run(run_file_code(dev, trace), timeout=timeout, stop_at_timeout=stop_at_timeout)
    header = "Ran %s on the board (%s, %s)." % (dev, port, "uploaded first" if state == "uploaded" else "board copy was already up to date")
    return _format_run(r, timeout, header), r


def tool_run_code(code, port=None, timeout=10.0, stop_at_timeout=True):
    port = pick_port(port)
    with Board(port) as b:
        r = b.run(code, timeout=timeout, stop_at_timeout=stop_at_timeout)
    return _format_run(r, timeout), r


def tool_stop(port=None):
    port = pick_port(port)
    with Board(port) as b:
        b.stop()
    return "Stopped whatever was running on %s; the board is at the REPL." % port


def tool_soft_reset(port=None):
    port = pick_port(port)
    with Board(port) as b:
        b.soft_reset()
    return "Soft reset done on %s (memory and modules cleared)." % port


def tool_read_output(port=None, seconds=3.0):
    port = pick_port(port)
    with Board(port) as b:
        text = b.watch(seconds)
    return "--- output during %g s ---\n%s" % (seconds, text if text.strip() else "(nothing printed)")


def _walk(local_dir):
    for root, dirs, files in os.walk(local_dir):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS and not d.startswith("."))
        for f in sorted(files):
            if f in SKIP_FILES or f.endswith(".pyc"):
                continue
            yield os.path.join(root, f)


def tool_upload(path, port=None, device_path=None):
    local = local_path(path)
    if not os.path.exists(local):
        raise BoardError("No such file or folder on this computer: %s" % local)
    port = pick_port(port)
    lines = []
    with Board(port) as b:
        b.stop()
        if os.path.isdir(local):
            base_dev = device_path_for(local, device_path).rstrip("/")
            for f in _walk(local):
                dev = base_dev + "/" + os.path.relpath(f, local).replace(os.sep, "/")
                lines.append("%-9s %s" % (b.put(f, dev), dev))
        else:
            dev = device_path_for(local, device_path)
            lines.append("%-9s %s" % (b.put(local, dev), dev))
    if not lines:
        return "Nothing to upload in %s." % local
    return "Upload to %s (each file checked by SHA-256):\n%s" % (port, "\n".join(lines))


def tool_list_files(path="/", port=None):
    port = pick_port(port)
    with Board(port) as b:
        entries = b.listdir(path)
    if not entries:
        return "%s is empty." % path
    return "\n".join(("%s/" % e["name"]) if e["dir"] else "%s  (%d bytes)" % (e["name"], e["size"]) for e in entries)


def tool_read_file(path, port=None):
    port = pick_port(port)
    with Board(port) as b:
        return b.read_text(path)
