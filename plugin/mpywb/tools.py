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
from .board import Board, BoardError, catch_repl, list_ports, pick_port, port_exists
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


def tool_status(port=None):
    """board_info and diff in one go (the /board command)."""
    return tool_board_info(port) + "\n\n" + tool_diff(None, port)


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
                if _put(b, files[rel], "/" + rel, board_hashes.get("/" + rel)) == "uploaded":
                    uploaded.append("/" + rel)
                    if c["why"].get(rel) in ("board_changed", "both_changed"):
                        notes.append("/%s had been changed on the board since the last sync; the project copy "
                                     "replaced it" % rel)
        else:
            errors, notes = check_syntax({trace: local})
            if errors:
                _refuse_syntax(errors)
        if dev not in uploaded and _put(b, local, dev, known.get(dev, False)) == "uploaded":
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
    return ("its output keeps going live to %s; show it to the user by running this in a terminal they can see "
            "(if you have a tool for that), else give them the command: %s ; read_output returns what is new, stop "
            "ends it. Don't open the port with mpremote or a serial monitor: that stops the live log"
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
            lines.append("%-9s %s" % (_put(b, f, dev), dev))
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


def _board_path(path):
    path = (path or "").strip()
    if not path.startswith("/"):
        path = "/" + path
    return path.rstrip("/") or "/"


def tool_delete(path, port=None, recursive=False):
    from .codegen import parse_remove, remove_code

    dev = _board_path(path)
    if dev == "/":
        raise BoardError("Refusing to delete the whole board (/). Name a file or folder.")
    port = pick_port(port)
    with open_board(port) as b:
        b.stop()
        state, n = parse_remove(b.exec_quiet(remove_code(dev, recursive)))
        if state == "ok":
            _remember(b, removed=[dev])
    if state == "missing":
        raise BoardError("No such file or folder on the board: %s" % dev)
    if state == "notempty":
        raise BoardError("%s is a folder with %d entries in it; nothing was deleted. Pass recursive=true to delete "
                         "it with everything inside (ask the user first)." % (dev, n[0]))
    files, folders = n
    if folders:
        return "Deleted the folder %s from %s (%d files, %d folders)." % (dev, port, files, folders)
    return "Deleted %s from %s." % (dev, port)


def tool_download(path, local=None, port=None, overwrite=False):
    """Copies a board file into the project (same path as on the board unless `local`)."""
    import hashlib

    dev = _board_path(path)
    dest = local_path(local or dev.lstrip("/"))
    if os.path.isdir(dest):
        dest = os.path.join(dest, dev.rsplit("/", 1)[-1])
    port = pick_port(port)
    with open_board(port) as b:
        b.stop()
        data = b.read_bytes(dev)
        board = b.board_id()
    shown = project_relative(dest) or dest
    if os.path.isfile(dest):
        with open(dest, "rb") as f:
            old = f.read()
        if old == data:
            if project_relative(dest) == dev.lstrip("/"):
                _remember(board, [(dest, dev)])
            return "%s is already in the project as %s (same %d bytes)." % (dev, shown, len(data))
        if not overwrite:
            raise BoardError("%s already exists in the project and differs from the board copy; nothing was written. "
                             "Pass overwrite=true to replace it, or give another local path." % shown)
    os.makedirs(os.path.dirname(dest) or ".", exist_ok=True)
    with open(dest, "wb") as f:
        f.write(data)
    if project_relative(dest) == dev.lstrip("/"):
        _remember(board, [(dest, dev)])
    return "Downloaded %s from %s to %s (%d bytes, sha256 %s)." % (
        dev, port, shown, len(data), hashlib.sha256(data).hexdigest()[:12])


def tool_install(packages, port=None, target=None, index=None, mpy=True):
    """mip install: packages from micropython-lib (e.g. ssd1306, aioble), or github:org/repo
    and URLs. Downloads on this computer, so the board needs no Wi-Fi."""
    if isinstance(packages, str):
        packages = [packages]
    packages = [p.strip() for p in packages if p and p.strip()]
    if not packages:
        raise BoardError("Name at least one package, e.g. ssd1306 or github:org/repo.")
    port = pick_port(port)
    with open_board(port) as b:
        b.stop()
        text = b.mip_install(packages, target, index, mpy)
    return "mip install on %s:\n%s" % (port, text or "(no output)")


def _wait_for_port(port, seconds):
    import time

    time.sleep(0.6)  # the old port may still be there for a moment
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if port_exists(port):
            return True
        time.sleep(0.1)
    return False


def tool_hard_reset(port=None, seconds=3.0):
    """Full restart (machine.reset()), then shows what the board prints as it boots."""
    port = pick_port(port)
    with open_board(port, "the board was reset") as b:
        b.hard_reset()
    if not _wait_for_port(port, 15):
        raise BoardError("The board was reset but %s did not come back in 15 s. Unplug it and plug it in again." % port)
    import time

    end = time.monotonic() + 10
    while True:
        try:
            with open_board(port) as b:
                text = b.watch(seconds)
            break
        except BoardError:
            if time.monotonic() > end:
                raise
            time.sleep(0.3)
    return ("Hard reset done on %s; boot.py and main.py ran again (a program main.py started is still running: "
            "stop ends it).\n--- printed during the first %g s after the port came back ---\n%s" % (
                port, seconds, text if text.strip() else "(nothing; what it printed before the port came back is lost)"))


def _pick_port_waiting(port, wait):
    """pick_port, but a board that is away (deep sleep, rebooting) gets `wait` seconds to show up."""
    import time

    end = time.monotonic() + wait
    while True:
        try:
            return pick_port(port)
        except BoardError as e:
            if "No MicroPython board found" not in str(e) or time.monotonic() > end:
                raise
            time.sleep(0.1)


def tool_rescue(port=None, wait=20.0, disable_main=True):
    """For a board a program has taken over (main.py in a loop that ignores Ctrl-C,
    a crash or deep-sleep loop): catches it at the REPL and renames /main.py so the
    board starts at the REPL from then on."""
    from .codegen import disable_main_code, parse_disable_main

    port = _pick_port_waiting(port, wait)
    caught = how = None
    try:
        with open_board(port) as b:
            b.stop()  # most programs stop with Ctrl-C
        caught, how = True, "it stopped with Ctrl-C"
    except BoardError as e:
        if find_link(port):
            raise BoardError("VS Code's MPY Workbench holds %s and could not stop the program (%s). Run \"MPY "
                             "Workbench: Release Serial Port\" there, then try again." % (port, e))
    if not caught:
        portlock.acquire(port)
        try:
            follow.stop(port, "rescue_board took over the board")
            caught = catch_repl(port, wait)
        finally:
            portlock.release(port)
        how = "caught it with Ctrl-C as it started"
        if not caught:
            raise BoardError(
                "Could not get the board on %s to the REPL in %g s. Ask the user to press the board's reset button "
                "(or unplug it and plug it in again) and call rescue_board again right away: it catches the program "
                "as it starts. If boot.py itself disables Ctrl-C, only erasing and re-flashing the firmware helps."
                % (port, wait))
    if not disable_main:
        return "The board on %s is at the REPL (%s). /main.py was left as is: it runs again at the next reset." % (port, how)
    with open_board(port) as b:
        b.stop()
        renamed = parse_disable_main(b.exec_quiet(disable_main_code(["main.py"])))
    new = renamed.get("/main.py")
    if new:
        return ("The board on %s is at the REPL (%s). /main.py was renamed to %s, so the board now starts at the "
                "REPL. Fix the program, then upload it as main.py again." % (port, how, new))
    return "The board on %s is at the REPL (%s). There is no /main.py on it." % (port, how)


def _remember(b, pairs=(), removed=()):
    """Notes that each (local file, board path) now has the same bytes on both sides of
    board `b` (an open board, or its id), and keeps a copy of those bytes for merging."""
    project = project_dir()
    updates, files = {}, {}
    for local, dev in pairs:
        try:
            updates[dev] = [sync.file_sha256(local), os.path.getsize(local)]
            files[dev] = local
        except OSError:
            pass
    board = b if isinstance(b, str) else b.board_id()
    sync.save_synced(project, board, updates, removed, files)


def _put(b, local, dev, board_sha=False):
    state = b.put(local, dev, board_sha)
    if project_relative(local) == dev.lstrip("/"):
        _remember(b, [(local, dev)])
    return state


# Board id last seen on each port: the record to compare with is chosen before the board
# is read, and the read confirms it (a different board there means one more read).
_last_board = {}


def _project_state(b, board_only=True, exact=False):
    """Compares the project with the board: (comparison, local {rel: abs}, board hashes).
    board_only=False skips listing the whole board (faster): files only on the board
    are then not reported.
    Opening a file on a board's flash costs ~25 ms, so by default (exact=False) a board
    file whose size is still the one it had at the last sync is taken to be unchanged and
    is not read (a same-size edit made on the board itself is then missed). exact=True
    reads every file whose size could match."""
    project = project_dir()
    ignored = sync.load_ignore(project)
    files = sync.local_files(project, ignored)
    local_hashes = {rel: sync.file_sha256(p) for rel, p in files.items()}
    sizes = {rel: os.path.getsize(p) for rel, p in files.items()}
    port = getattr(b, "port", None)
    board = _last_board.get(port) or b.board_id()
    for _ in range(2):
        synced = sync.load_synced(project, board)
        # the board only reads a file whose size could match: the project's or the last synced one
        want = {}
        for rel in files:
            last = synced.get("/" + rel)
            if not last:
                want["/" + rel] = [sizes[rel]]
            elif exact:
                want["/" + rel] = [sizes[rel], last[1]]
            else:
                want["/" + rel] = [] if sizes[rel] == last[1] else [sizes[rel]]
        board_files, _, board_hashes = b.state(want, "/" if board_only else None)
        seen = b.board_id()
        _last_board[port] = seen
        if seen == board:
            break
        board = seen  # another board is plugged in: compare with its own record
    for rel in files:
        dev = "/" + rel
        board_hashes.setdefault(dev, None)
        last = synced.get(dev)
        if not exact and last and board_hashes[dev] == "~%d" % last[1]:
            board_hashes[dev] = last[0]  # same size as at the last sync: taken as unchanged
    c = sync.compare(local_hashes, board_hashes, board_files, ignored)
    c["why"] = sync.changes(c, local_hashes, board_hashes, {k: v[0] for k, v in synced.items()})
    sync.save_synced(project, board, {"/" + rel: [local_hashes[rel], sizes[rel]] for rel in c["same"]},
                     files={"/" + rel: files[rel] for rel in c["same"]})
    return c, files, board_hashes


_WHY = {
    "project_changed": "changed in the project since the last sync; the board copy is out of date",
    "board_changed": "changed ON THE BOARD since the last sync; the project copy is out of date",
    "both_changed": "changed on both sides since the last sync",
    "no_record": "differs; no earlier sync from this project, so which is newer is unknown",
    "new_in_project": "only in the project (new)",
    "deleted_on_board": "only in the project; it was on the board at the last sync, so it was deleted there",
    "new_on_board": "only on the board, never synced from this project",
    "deleted_in_project": "only on the board; it was in the project at the last sync, so it was deleted from the project",
}


def _summary(c):
    lines = []
    why = c.get("why", {})
    for key, mark in (("differs", "≠"), ("local_only", "↑"), ("board_only", "↓"), ("unknown", "?")):
        for rel in c[key]:
            reason = _WHY.get(why.get(rel), "board can't hash (no hashlib)" if key == "unknown" else "")
            lines.append("%s  %s%s" % (mark, rel, "  — " + reason if reason else ""))
    head = "%d same, %d different, %d only in the project, %d only on the board" % (
        len(c["same"]), len(c["differs"]), len(c["local_only"]), len(c["board_only"]))
    new_on_board = [rel for rel in c["board_only"] if why.get(rel, "new_on_board") == "new_on_board"]
    if new_on_board:
        lines.append("Files only on the board that were never synced (%s) are usually written by a program running "
                     "on the board (logs, data) or put there with another tool. download_file copies one into the "
                     "project; listing it in .mpy-workbench/.mpyignore stops reporting it (and sync delete=true "
                     "never deletes it)." % ", ".join(new_on_board))
    return head + ("\n" + "\n".join(lines) if lines else "")


def _udiff(a, b, name_a, name_b):
    return "".join(difflib.unified_diff(a.splitlines(True), b.splitlines(True), name_a, name_b))


def tool_diff(path=None, port=None, exact=False):
    """Without a path: which project files differ from the board, and which side changed.
    With a path: the line diff. When both sides changed since the last sync, it shows
    what each side changed from the version they both started from, for merging."""
    port = pick_port(port)
    with open_board(port) as b:
        b.stop()
        if not path:
            c, _, _ = _project_state(b, exact=exact)
            how = ("every file read" if exact else "board files still the size they had at the last sync are taken "
                   "as unchanged; exact=true reads them all")
            return "Project %s vs board (%s; %s); ignore rules: .mpyignore\n%s" % (project_dir(), port, how, _summary(c))
        local = local_path(path)
        dev = device_path_for(local)
        try:
            board_text = b.read_text(dev, limit=10 ** 9)
        except BoardError:
            board_text = None
        last = sync.load_synced(project_dir(), b.board_id()).get(dev)
    if board_text is None:
        return "%s is not on the board." % dev
    try:
        with open(local, encoding="utf-8", errors="replace") as f:
            local_text = f.read()
    except OSError:
        return "%s is only on the board (no %s in the project)." % (dev, local)
    shown = project_relative(local) or local
    if board_text == local_text:
        return "%s is the same on the board and in the project." % dev
    base = sync.read_base(project_dir(), last[0]) if last else None
    if base is None:
        return _udiff(board_text, local_text, "board:" + dev, "project:" + shown)
    base_text = base.decode("utf-8", "replace")
    if board_text == base_text:
        return ("Changed in the project since the last sync (the board has the last synced copy):\n"
                + _udiff(board_text, local_text, "board:" + dev, "project:" + shown))
    if local_text == base_text:
        return ("Changed ON THE BOARD since the last sync (the project has the last synced copy). download_file "
                "with overwrite=true brings the board copy into the project:\n"
                + _udiff(local_text, board_text, "project:" + shown, "board:" + dev))
    return ("Changed on BOTH sides since the last sync. To keep both, apply the board's changes to the project "
            "file (or ask the user which to keep), then upload it.\n"
            "--- what the board changed since the last sync ---\n"
            + _udiff(base_text, board_text, "last-sync:" + dev, "board:" + dev)
            + "--- what the project changed since the last sync ---\n"
            + _udiff(base_text, local_text, "last-sync:" + dev, "project:" + shown))


def tool_sync(port=None, delete=False, dry_run=False):
    """Makes the board match the project: uploads files that differ or are missing.
    delete=True also removes board files that are not in the project (never ignored ones)."""
    port = pick_port(port)
    with open_board(port) as b:
        b.stop()
        c, files, board_hashes = _project_state(b, exact=True)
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
            state = _put(b, files[rel], "/" + rel, board_hashes.get("/" + rel))
            replaced = c["why"].get(rel) in ("board_changed", "both_changed") and state == "uploaded"
            lines.append("%-9s /%s%s" % (state, rel, "  (replaced changes made on the board)" if replaced else ""))
        for rel in removed:
            b.delete("/" + rel)
            lines.append("deleted   /%s" % rel)
        if removed:
            _remember(b, removed=["/" + rel for rel in removed])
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
    return hook_upload_messages(event)[0]


def hook_upload_messages(event):
    """(note for Claude, one line for the user) for hook_upload; either may be None."""
    import time

    if os.environ.get("MPYWB_AUTO_UPLOAD") == "0":
        return None, None
    path = ((event or {}).get("tool_input") or {}).get("file_path")
    if not path:
        return None, None
    project = project_dir()
    marked = _is_board_project(project)
    if not marked and os.environ.get("MPYWB_AUTO_UPLOAD") != "1":
        return None, None  # not a MicroPython project: never touch a board
    local = local_path(path)
    rel = project_relative(local)
    if not rel or not os.path.isfile(local) or sync.load_ignore(project)(rel):
        return None, None
    try:
        port = pick_port()
    except BoardError:
        return None, None  # no board, or several: run_file/upload will say which
    errors, notes = check_syntax({rel: local})
    if errors:
        line = errors[0].split("\n")[0].split(", line ")[-1].split(":")[0]
        return (("Auto-upload: %s was NOT uploaded to the board, it has a syntax error (the board keeps the old "
                 "copy):\n%s" % (rel, "\n".join(errors))),
                "✗ MPY: %s not uploaded to the board (syntax error, line %s)" % (rel, line))
    portlock.task = "the auto-upload hook (%s)" % rel
    started = time.monotonic()
    try:
        with open_board(port, wait=3) as b:
            b.stop()
            state = _put(b, local, "/" + rel)
    except BoardError as e:
        reason = str(e).strip().splitlines()[0] if str(e).strip() else "error"
        return ("Auto-upload: %s was NOT uploaded to the board: %s" % (rel, e),
                "✗ MPY: %s not uploaded to the board: %s" % (rel, reason[:120]))
    if state == "unchanged":
        return None, None
    return ("Auto-upload: %s uploaded to /%s on the board (%s). A program that was running there was stopped." % (rel, rel, port),
            "↑ MPY: %s uploaded to the board (%s, %.1f s)" % (rel, port, time.monotonic() - started))


# Tools whose result is worth one line for the user after each call (lookups are left out)
_ANNOUNCED = {"run_file", "run_code", "upload", "sync", "diff", "stop", "soft_reset", "hard_reset", "install_package",
              "delete_file", "download_file", "rescue_board", "install_firmware"}


def tool_summary(event):
    """One line for the user after an MPY Workbench MCP tool ran (PostToolUse hook), or None.
    The tool's full answer still goes to Claude; this only makes it visible that the board was used."""
    name = ((event or {}).get("tool_name") or "").rsplit("__", 1)[-1]
    ms = (event or {}).get("duration_ms")
    took = " (%.1f s)" % (ms / 1000.0) if isinstance(ms, (int, float)) else ""
    error = (event or {}).get("error")
    if error or (event or {}).get("hook_event_name") == "PostToolUseFailure":  # every tool's failures are shown
        first = next((l.strip() for l in str(error or "").splitlines() if l.strip()), "failed")
        return "✗ MPY %s: %s%s" % (name or "tool", first[:140], took)
    if name not in _ANNOUNCED:
        return None
    resp = (event or {}).get("tool_response")
    if isinstance(resp, list):
        text = "\n".join(c.get("text", "") for c in resp if isinstance(c, dict))
    elif isinstance(resp, dict):
        text = "\n".join(c.get("text", "") for c in resp.get("content", []) if isinstance(c, dict)) or resp.get("text", "")
    else:
        text = str(resp or "")
    lines = [l.strip() for l in text.splitlines() if l.strip()]
    head = lines[0] if lines else "done"
    if name in ("run_file", "run_code"):
        what = head.split(" on the board")[0] if head.startswith("Ran ") else ("Ran code" if name == "run_code" else "Ran")
        status = next((l for l in lines if l.startswith(("Finished", "Still running", "Stopped"))), "")
        if "error" in status:
            err = ""
            if "--- error ---" in lines:
                tail = lines[lines.index("--- error ---") + 1:]
                err = tail[-1] if tail else ""
            return "✗ MPY: %s, error: %s%s" % (what, err[:100] or "see Claude's answer", took)
        if status.startswith("Still running"):
            return "▶ MPY: %s, still running%s" % (what, took)
        uploaded = ""
        if "uploaded first: " in head:
            uploaded = ", uploaded " + head.split("uploaded first: ", 1)[1].rstrip(").")
        return "▶ MPY: %s, finished%s%s" % (what, uploaded[:80], took)
    return "🔌 MPY %s: %s%s" % (name, head[:110], took)
