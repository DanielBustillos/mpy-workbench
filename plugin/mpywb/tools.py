"""The actions an agent can take, shared by the command line (cli.py) and the MCP
server (mcp_server.py). Each returns plain text meant to be read by a person or a model.

Paths on this computer are relative to the project folder ($CLAUDE_PROJECT_DIR, else
the current folder). A project file goes to the same path on the board: lib/util.py on
this computer is /lib/util.py on the board.
"""
import difflib
import os
import warnings

from . import follow, portlock, sync
from .board import Board, BoardError, list_ports, pick_port
from .linkclient import LinkBoard, find_link

SKIP_DIRS = {".git", ".hg", ".svn", "__pycache__", "node_modules", ".venv", "venv", ".vscode", ".idea", ".mpy-workbench", ".claude"}
SKIP_FILES = {".DS_Store"}


def open_board(port, why="the board was needed for another command", wait=None):
    """The board on `port`: through VS Code's shared link when the MPY Workbench
    extension holds the port, else by opening the port directly. A follower writing a
    running program's output to the log gives the port up first. While the board is
    open no other MPY Workbench process (another Claude Code session, the hook, the
    command line) uses it: they wait up to `wait` seconds for it (portlock.py)."""
    portlock.acquire(port, wait)
    try:
        follow.stop(port, why)
        info = find_link(port)
        b = LinkBoard(port, info) if info else Board(port)
    except BaseException:
        portlock.release(port)
        raise
    close = b.close
    released = []

    def close_and_release():
        try:
            close()
        finally:
            if not released:  # closing twice releases once
                released.append(True)
                portlock.release(port)

    b.close = close_and_release
    return b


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


def check_syntax(files):
    """Compiles the .py files of `files` ({name shown: path}) with this computer's
    Python, which reads the same syntax as MicroPython (MicroPython's is a subset).
    Returns (errors, warnings), each a list of readable lines; an error means the board
    would reject the file too. MPYWB_SYNTAX_CHECK=0 turns the check off."""
    errors, notes = [], []
    if os.environ.get("MPYWB_SYNTAX_CHECK") == "0":
        return errors, notes
    for name, path in sorted(files.items()):
        if not path.endswith(".py"):
            continue
        try:
            with open(path, "rb") as f:
                src = f.read()
        except OSError:
            continue
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")  # e.g. invalid escape sequences: MicroPython doesn't mind
                compile(src, name, "exec", dont_inherit=True)
        except (SyntaxError, ValueError) as e:
            where = "%s, line %s" % (name, getattr(e, "lineno", None) or "?")
            msg = getattr(e, "msg", None) or str(e)
            if isinstance(e, TabError) or "future feature" in msg:
                # MicroPython counts a tab as up to 8 spaces and has its own __future__: it may accept these
                notes.append("%s: %s (uploaded anyway: MicroPython may accept it)" % (where, msg))
                continue
            text = (getattr(e, "text", None) or "").rstrip("\n")
            line = "%s: %s" % (where, msg)
            if text.strip():
                col = max(1, getattr(e, "offset", None) or 1)
                lead = len(text) - len(text.lstrip())
                line += "\n    %s\n    %s^" % (text.strip(), " " * max(0, col - 1 - lead))
            errors.append(line)
    return errors, notes


def _refuse_syntax(errors):
    """BoardError for files that don't compile: nothing is uploaded."""
    raise BoardError("Syntax error, so nothing was uploaded (the board would reject %s too):\n%s\n"
                     "Fix it and try again. (If MicroPython accepts this file, which is rare, set MPYWB_SYNTAX_CHECK=0.)"
                     % ("this file" if len(errors) == 1 else "these files", "\n".join(errors)))


def _status_line(r, timeout, live=None):
    if r["still_running"]:
        return "Still running after %g s (left running; %s)." % (
            timeout, live or "read_output shows what it prints next, stop ends it")
    if r["stopped"]:
        return "Stopped with Ctrl-C after %g s." % timeout
    return "Finished with an error." if r["error"] else "Finished."


def _format_run(r, timeout, header="", live=None):
    parts = [header] if header else []
    parts.append(_status_line(r, timeout, live))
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
    with open_board(port) as b:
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
    live = None
    in_project = project_relative(local) is not None
    with open_board(port) as b:
        b.stop()
        uploaded, notes, checked, known, fresh = [], [], 1, {}, ()
        if in_project:
            # the modules it imports may have changed too: bring every changed project file over
            c, files, board_hashes = _project_state(b, board_only=False)
            todo = c["differs"] + c["local_only"]
            checked, known = len(files), board_hashes
            fresh = ["/" + rel for rel in files if rel.endswith(".py")]
            changed = {rel: files[rel] for rel in todo}
            changed[trace] = local
            errors, notes = check_syntax(changed)
            if errors:
                _refuse_syntax(errors)
            for rel in todo:
                if files[rel] == local and dev != "/" + rel:
                    continue  # uploaded to its device_path below
                if b.put(files[rel], "/" + rel, board_hashes.get("/" + rel)) == "uploaded":
                    uploaded.append("/" + rel)
        else:
            errors, notes = check_syntax({trace: local})
            if errors:
                _refuse_syntax(errors)
        if dev not in uploaded and b.put(local, dev, known.get(dev, False)) == "uploaded":
            uploaded.append(dev)
        r = b.run(run_file_code(dev, trace, fresh), timeout=timeout, stop_at_timeout=stop_at_timeout)
        if r["still_running"]:
            live = _keep_following(b, port, dev, r)
    if uploaded:
        done = "uploaded first: %s" % ", ".join(uploaded)
    elif in_project:
        done = "all %d project files were already up to date on the board" % checked
    else:
        done = "board copy was already up to date"
    header = "Ran %s on the board (%s, %s)." % (dev, port, done)
    if notes:
        header += "\nWarning: " + "\nWarning: ".join(notes)
    return _format_run(r, timeout, header, live), r


def _keep_following(b, port, dev, r):
    """Keeps the output of a program left running visible live; returns how to see it."""
    if isinstance(b, LinkBoard):
        return ("its output shows live in VS Code's MPY Board terminal; read_output shows what it prints next, "
                "stop ends it")
    import time

    try:
        log = follow.start(port, project_dir(), "%s on %s, started %s" % (dev, port, time.strftime("%H:%M:%S")),
                           r["output"] + ("" if not r["output"] or r["output"].endswith("\n") else "\n"))
    except OSError as e:
        return "read_output shows what it prints next, stop ends it (live log not written: %s)" % e
    ended = follow.hand_over(b.t.serial, port, log)
    if ended:  # it ended right after the timeout: report it like a run that finished
        r.update(output=r["output"] + ended[0], error=ended[1], still_running=False, finished=True)
        return None
    shown = follow.display_path(log, project_dir())
    return ("its output keeps going live to %s; the user can watch it with: %s ; read_output returns what is "
            "new, stop ends it. Don't open the port with mpremote or a serial monitor: that stops the live log"
            % (shown, follow.watch_command(log)))


def tool_run_code(code, port=None, timeout=10.0, stop_at_timeout=True):
    port = pick_port(port)
    with open_board(port) as b:
        r = b.run(code, timeout=timeout, stop_at_timeout=stop_at_timeout)
    return _format_run(r, timeout), r


def tool_stop(port=None):
    port = pick_port(port)
    with open_board(port, "the program was stopped (Ctrl-C)") as b:
        b.stop()
    return "Stopped whatever was running on %s; the board is at the REPL." % port


def tool_soft_reset(port=None):
    port = pick_port(port)
    with open_board(port) as b:
        b.soft_reset()
    return "Soft reset done on %s (memory and modules cleared)." % port


def tool_read_output(port=None, seconds=3.0):
    port = pick_port(port)
    got = follow.read_new(port, seconds)
    if got is not None:
        text, log, still = got
        where = follow.display_path(log, project_dir())
        state = ("still running; the user can watch it live with: %s" % follow.watch_command(log)) if still else "no longer followed"
        return "--- new output in %s (%s) ---\n%s" % (where, state, text if text.strip() else "(nothing new)")
    with open_board(port) as b:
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
    if os.path.isdir(local):
        base_dev = device_path_for(local, device_path).rstrip("/")
        pairs = [(f, base_dev + "/" + os.path.relpath(f, local).replace(os.sep, "/")) for f in _walk(local)]
    else:
        pairs = [(local, device_path_for(local, device_path))]
    errors, notes = check_syntax({project_relative(f) or f: f for f, _ in pairs})
    if errors:
        _refuse_syntax(errors)
    port = pick_port(port)
    lines = []
    with open_board(port) as b:
        b.stop()
        for f, dev in pairs:
            lines.append("%-9s %s" % (b.put(f, dev), dev))
    if not lines:
        return "Nothing to upload in %s." % local
    warn = "".join("\nWarning: " + n for n in notes)
    return "Upload to %s (each file checked by SHA-256):\n%s%s" % (port, "\n".join(lines), warn)


def tool_list_files(path="/", port=None):
    port = pick_port(port)
    with open_board(port) as b:
        entries = b.listdir(path)
    if not entries:
        return "%s is empty." % path
    return "\n".join(("%s/" % e["name"]) if e["dir"] else "%s  (%d bytes)" % (e["name"], e["size"]) for e in entries)


def tool_read_file(path, port=None):
    port = pick_port(port)
    with open_board(port) as b:
        return b.read_text(path)


def _project_state(b, board_only=True):
    """Compares the project with the board: (comparison, local {rel: abs}, board hashes).
    board_only=False skips listing the whole board (faster): files only on the board
    are then not reported."""
    project = project_dir()
    ignored = sync.load_ignore(project)
    files = sync.local_files(project, ignored)
    local_hashes = {rel: sync.file_sha256(p) for rel, p in files.items()}
    if board_only:
        board_files, _ = b.walk("/")
        board_hashes = b.hashes(["/" + rel for rel in files if "/" + rel in board_files])
    else:
        board_files = {}
        board_hashes = b.hashes(["/" + rel for rel in files])  # None for the missing ones
    for rel in files:
        board_hashes.setdefault("/" + rel, None)
    return sync.compare(local_hashes, board_hashes, board_files, ignored), files, board_hashes


def _summary(c):
    lines = []
    for key, label in (("differs", "≠ different on the board"), ("local_only", "↑ only in the project"),
                       ("board_only", "↓ only on the board"), ("unknown", "? board can't hash (no hashlib)")):
        for rel in c[key]:
            lines.append("%s  %s" % (label.split(" ", 1)[0], rel))
    head = "%d same, %d different, %d only in the project, %d only on the board" % (
        len(c["same"]), len(c["differs"]), len(c["local_only"]), len(c["board_only"]))
    return head + ("\n" + "\n".join(lines) if lines else "")


def tool_diff(path=None, port=None):
    """Without a path: which project files differ from the board. With a path: the
    line diff between the board copy and the project file."""
    port = pick_port(port)
    with open_board(port) as b:
        b.stop()
        if not path:
            c, _, _ = _project_state(b)
            return "Project %s vs board (%s); ignore rules: .mpyignore\n%s" % (project_dir(), port, _summary(c))
        local = local_path(path)
        dev = device_path_for(local)
        try:
            board_text = b.read_text(dev, limit=10 ** 9)
        except BoardError:
            board_text = None
    if board_text is None:
        return "%s is not on the board." % dev
    try:
        with open(local, encoding="utf-8", errors="replace") as f:
            local_text = f.read()
    except OSError:
        return "%s is only on the board (no %s in the project)." % (dev, local)
    diff = list(difflib.unified_diff(board_text.splitlines(True), local_text.splitlines(True),
                                     "board:" + dev, "project:" + (project_relative(local) or local)))
    return "".join(diff) if diff else "%s is the same on the board and in the project." % dev


def tool_sync(port=None, delete=False, dry_run=False):
    """Makes the board match the project: uploads files that differ or are missing.
    delete=True also removes board files that are not in the project (never ignored ones)."""
    port = pick_port(port)
    with open_board(port) as b:
        b.stop()
        c, files, board_hashes = _project_state(b)
        todo = c["differs"] + c["local_only"]
        removed = c["board_only"] if delete else []
        errors, notes = check_syntax({rel: files[rel] for rel in todo})
        if dry_run:
            return ("Syntax errors (sync would refuse to upload):\n%s\n" % "\n".join(errors) if errors else "") + "Dry run on %s, nothing changed.\nWould upload: %s\nWould delete: %s\n%s" % (
                port, ", ".join(todo) or "nothing", ", ".join(removed) or "nothing", _summary(c))
        if errors:
            _refuse_syntax(errors)
        lines = []
        for rel in todo:
            lines.append("%-9s /%s" % (b.put(files[rel], "/" + rel, board_hashes.get("/" + rel)), rel))
        for rel in removed:
            b.delete("/" + rel)
            lines.append("deleted   /%s" % rel)
    kept = "" if delete or not c["board_only"] else "\nOnly on the board (kept; delete=true removes them): " + ", ".join(c["board_only"])
    kept += "".join("\nWarning: " + n for n in notes)
    if not lines:
        return "The board already matches the project (%d files)." % len(c["same"]) + kept
    return "Synced the project to %s:\n%s%s" % (port, "\n".join(lines), kept)


def _is_board_project(project):
    """.mpyignore, or a .mpy-workbench folder with more than the live output log in it."""
    if os.path.isfile(os.path.join(project, ".mpyignore")):
        return True
    try:
        return bool(set(os.listdir(os.path.join(project, ".mpy-workbench"))) - {follow.LOG_NAME, ".gitignore"})
    except OSError:
        return False


def hook_upload(event):
    """PostToolUse hook: uploads the file Claude just wrote, when the project is a
    MicroPython project and one board is plugged in. Returns a note for Claude, or None
    to stay silent (not a board project, ignored file, no board)."""
    if os.environ.get("MPYWB_AUTO_UPLOAD") == "0":
        return None
    path = ((event or {}).get("tool_input") or {}).get("file_path")
    if not path:
        return None
    project = project_dir()
    marked = _is_board_project(project)
    if not marked and os.environ.get("MPYWB_AUTO_UPLOAD") != "1":
        return None  # not a MicroPython project: never touch a board
    local = local_path(path)
    rel = project_relative(local)
    if not rel or not os.path.isfile(local) or sync.load_ignore(project)(rel):
        return None
    try:
        port = pick_port()
    except BoardError:
        return None  # no board, or several: run_file/upload will say which
    errors, notes = check_syntax({rel: local})
    if errors:
        return ("Auto-upload: %s was NOT uploaded to the board, it has a syntax error (the board keeps the old "
                "copy):\n%s" % (rel, "\n".join(errors)))
    portlock.task = "the auto-upload hook (%s)" % rel
    try:
        with open_board(port, wait=3) as b:
            b.stop()
            state = b.put(local, "/" + rel)
    except BoardError as e:
        return "Auto-upload: %s was NOT uploaded to the board: %s" % (rel, e)
    if state == "unchanged":
        return None
    return "Auto-upload: %s uploaded to /%s on the board (%s). A program that was running there was stopped." % (rel, rel, port)
