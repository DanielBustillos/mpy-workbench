"""Live output of a program left running on the board.

run_file leaves programs that loop forever running after its timeout and closes the
port, so what they print afterwards was lost until read_output opened the port again.
Now a small background process, the follower, takes over the port right away and
appends everything the program prints to .mpy-workbench/output.log in the project:
the user can watch it live with `tail -f` or `mpywb follow`, and read_output returns
what is new without touching the port.

Only one program holds the port at a time, so any command that needs the board (in
this process or another: the auto-upload hook, the mpywb command line) stops the
follower first, through its state file in ~/.mpy-workbench/follow/. The follower also
ends when the program ends, when the board goes away, or when the process that started
it (the MCP server) exits, so it never keeps the port from VS Code for long.
"""
import codecs
import hashlib
import json
import os
import re
import signal
import subprocess
import sys
import time

from .codegen import clean_traceback

LOG_NAME = "output.log"
MAX_LOG = 1024 * 1024  # past this the log keeps its last quarter
OPEN_WAIT = 5.0  # seconds the follower waits for the port to be free

_procs = {}  # pid -> Popen, for the followers this process started (to reap them)
_read_from = {}  # log path -> offset read_output has returned up to
_logs = {}  # port -> log of the last follower this process started


def state_dir():
    return os.path.join(os.path.expanduser("~"), ".mpy-workbench", "follow")


def state_file(port):
    name = re.sub(r"[^A-Za-z0-9._-]", "_", port).strip("_") or "port"
    return os.path.join(state_dir(), name + "-" + hashlib.sha256(port.encode("utf-8")).hexdigest()[:8] + ".json")


def log_path(project):
    return os.path.join(project, ".mpy-workbench", LOG_NAME)


def display_path(path, project):
    try:
        rel = os.path.relpath(path, project)
    except ValueError:
        return path
    return path if rel.startswith("..") else rel


def watch_command(path):
    """What the user can type to watch the log live."""
    if os.name == "nt":
        return 'Get-Content -Wait -Tail 50 "%s"' % path
    return 'tail -f "%s"' % path


def pid_alive(pid):
    if not pid or pid <= 0:
        return False
    p = _procs.get(pid)
    if p is not None:
        return p.poll() is None
    if os.name == "nt":
        import ctypes

        k = ctypes.windll.kernel32
        h = k.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return False
        code = ctypes.c_ulong()
        k.GetExitCodeProcess(h, ctypes.byref(code))
        k.CloseHandle(h)
        return code.value == 259  # STILL_ACTIVE
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except OSError:
        return True


def _read_state(port):
    try:
        with open(state_file(port), encoding="utf-8") as f:
            info = json.load(f)
    except (OSError, ValueError):
        return None
    return info if info.get("port") == port else None


def _remove_state(port, pid=None):
    """Removes the state file (only if it is still the one of `pid`, when given)."""
    if pid is not None:
        info = _read_state(port)
        if info and info.get("pid") != pid:
            return
    try:
        os.remove(state_file(port))
    except OSError:
        pass


def running(port):
    """{"pid", "port", "log"} of the follower holding `port`, or None."""
    info = _read_state(port)
    if not info:
        return None
    if not pid_alive(int(info.get("pid") or 0)):
        _remove_state(port)
        return None
    return info


def append(path, text):
    try:
        with open(path, "ab") as f:
            f.write(text.encode("utf-8"))
    except OSError:
        pass


def start(port, project, header, first_output):
    """Starts a follower for the program just left running on `port`. The log starts
    over with `header` and what the program printed so far. Call it while the port is
    still open: the follower waits for it, so little or nothing printed in between is lost.
    Returns the log path."""
    stop(port)
    log = log_path(project)
    folder = os.path.dirname(log)
    if not os.path.isdir(folder):
        os.makedirs(folder)
        with open(os.path.join(folder, ".gitignore"), "w", encoding="utf-8") as f:
            f.write(LOG_NAME + "\n")
    with open(log, "wb") as f:
        f.write(("=== %s ===\n" % header).encode("utf-8"))
        f.write(first_output.encode("utf-8"))
        _read_from[log] = f.tell()
    _logs[port] = log
    pkg_parent = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    env = dict(os.environ, PYTHONPATH=pkg_parent + (os.pathsep + os.environ["PYTHONPATH"] if os.environ.get("PYTHONPATH") else ""))
    cmd = [sys.executable, "-m", "mpywb.cli", "--port", port, "follow", "--log", log, "--parent", str(os.getpid())]
    kw = {"creationflags": 0x08000000 | 0x00000200} if os.name == "nt" else {"start_new_session": True}  # no window / own group
    p = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, **kw)
    _procs[p.pid] = p
    os.makedirs(state_dir(), exist_ok=True)
    with open(state_file(port), "w", encoding="utf-8") as f:
        json.dump({"pid": p.pid, "port": port, "log": log}, f)
    return log


def stop(port, why="the board was needed for another command"):
    """Stops the follower holding `port`, if any, and waits until the port is free.
    Returns True if there was one."""
    for pid, p in list(_procs.items()):  # reap followers that ended on their own
        if p.poll() is not None:
            del _procs[pid]
    info = running(port)
    if not info:
        return False
    pid = int(info["pid"])
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
    end = time.monotonic() + 3
    while time.monotonic() < end and _read_state(port) and pid_alive(pid):
        time.sleep(0.02)  # the follower removes its state file once the port is closed
    p = _procs.pop(pid, None)
    if p is not None:
        try:
            p.wait(timeout=1)
        except subprocess.TimeoutExpired:
            p.kill()
    _remove_state(port, pid)
    if why:
        append(info.get("log") or "", "\n--- stopped following: %s ---\n" % why)
    return True


def _mark(port, pid, key):
    """Sets `key` in the follower's state file (if it is still the one of `pid`)."""
    info = _read_state(port)
    if info and info.get("pid") == pid:
        info[key] = True
        with open(state_file(port), "w", encoding="utf-8") as f:
            json.dump(info, f)


def hand_over(ser, port, log, wait=5.0):
    """Keeps reading the port into the log until the follower just started is ready to
    open it (Python and mpremote loaded), so only the moment between our close and its
    open is not seen. Returns None, or (output, traceback) if the program ended
    meanwhile: the follower is stopped then, there is nothing left to follow."""
    outs = []
    w = LogWriter(lambda text: (outs.append(text), append(log, text)), end=lambda text: append(log, text))
    end = time.monotonic() + wait
    while time.monotonic() < end:
        info = running(port)
        if not info or info.get("ready"):
            break
        n = ser.in_waiting
        if n and w.feed(ser.read(n)):
            stop(port, None)
            return "".join(outs), w.error
        if not n:
            time.sleep(0.01)
    return None


def read_new(port, seconds):
    """What the follower wrote to the log since the last call, waiting `seconds` first.
    Returns (text, log, still_following), or None when there is nothing to read there:
    no follower holds `port` and the log of the last one has nothing new."""
    info = running(port)
    log = info["log"] if info else _logs.get(port)
    if not log or not os.path.exists(log):
        return None
    if info:
        time.sleep(max(0.0, seconds))
    start_at = _read_from.get(log, 0)
    try:
        with open(log, "rb") as f:
            f.seek(0, 2)
            size = f.tell()
            if size < start_at:  # trimmed, or a new run started over
                start_at = 0
            f.seek(max(start_at, size - 64 * 1024))
            data = f.read()
    except OSError:
        return None
    _read_from[log] = size
    if not info and not data:
        return None
    text = data.decode("utf-8", "replace").replace("\r\n", "\n")  # a log edited or written in text mode on Windows
    if size - start_at > len(data):
        text = "…(earlier output cut)\n" + text
    return text, log, running(port) is not None


class LogWriter:
    """Turns what the raw REPL sends while a program runs into readable text: its
    output, then (after \\x04) the traceback if it failed, then \\x04 when it ended."""

    def __init__(self, write, end=None):
        self.write = write
        self.end = end or write  # gets the closing block (traceback, "program ended")
        self.error = ""
        self.part = "out"  # "out" -> "err" -> "done"
        self.err = bytearray()
        self.dec = codecs.getincrementaldecoder("utf-8")("replace")  # characters split across reads
        self.cr = ""  # a \r at the end of a read, maybe followed by \n in the next

    def feed(self, data):
        while data and self.part != "done":
            cut = data.find(b"\x04")
            chunk, data = (data, b"") if cut < 0 else (data[:cut], data[cut + 1:])
            if self.part == "out":
                self._text(chunk, final=cut >= 0)
            else:
                self.err.extend(chunk)
            if cut >= 0:
                if self.part == "out":
                    self.part = "err"
                else:
                    self.part = "done"
                    err = clean_traceback(self.err.decode("utf-8", "replace").replace("\r\n", "\n")).strip()
                    self.error = err + "\n" if err else ""
                    self.end((("--- error ---\n" + err + "\n") if err else "") + "--- program ended ---\n")
        return self.part == "done"

    def _text(self, chunk, final):
        s = self.cr + self.dec.decode(chunk, final=final)
        self.cr = ""
        if s.endswith("\r") and not final:
            s, self.cr = s[:-1], "\r"
        s = s.replace("\r\n", "\n")
        if s:
            self.write(s)


def _trim(path):
    try:
        if os.path.getsize(path) <= MAX_LOG:
            return
        with open(path, "rb") as f:
            f.seek(-MAX_LOG // 4, 2)
            tail = f.read()
        with open(path, "wb") as f:
            f.write(b"...(earlier output cut)\n" + tail[tail.find(b"\n") + 1:])
    except OSError:
        pass


def pump(ser, write, keep_going=lambda: True, idle=0.03):
    """Copies what the board prints to `write` until the program ends (returns
    "ended"), the port fails ("gone") or keep_going() turns false ("asked")."""
    w = LogWriter(write)
    while keep_going():
        try:
            n = ser.in_waiting
            data = ser.read(n) if n else b""
        except Exception:
            return "gone"
        if data:
            if w.feed(data):
                return "ended"
        else:
            time.sleep(idle)
    return "asked"


def open_port(port, wait=OPEN_WAIT):
    """The board on `port`, retrying while the port is still held (by the process that
    just ran the program, which closes it right after starting us)."""
    from .board import Board, BoardError

    end = time.monotonic() + wait
    while True:
        try:
            return Board(port, diagnose=time.monotonic() >= end)
        except BoardError:
            if time.monotonic() >= end:
                raise
            time.sleep(0.02)


def run_daemon(port, log, parent):
    """The follower process: `mpywb --port P follow --log L --parent PID`."""
    from . import deps

    def bye(*_):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, bye)
    me = os.getpid()
    reason = None
    b = None
    try:
        deps.ensure(log=lambda msg: None)
        import mpremote.transport_serial  # noqa: F401  (loaded before the port changes hands)

        _mark(port, me, "ready")
        try:
            b = open_port(port)
        except Exception as e:
            reason = "could not open %s (%s)" % (port, e)
            return 2
        _mark(port, me, "listening")  # the port is ours (what was waiting in it was flushed on open)
        last_trim = [time.monotonic()]

        def write(text):
            with open(log, "ab") as f:
                f.write(text.encode("utf-8"))
            if time.monotonic() - last_trim[0] > 5:
                last_trim[0] = time.monotonic()
                _trim(log)

        how = pump(b.t.serial, write, keep_going=lambda: pid_alive(parent) and os.path.exists(log))
        reason = {"gone": "the board went away (unplugged or reset)",
                  "asked": "the session that ran the program closed"}.get(how)
        return 0
    finally:
        if b is not None:
            b.close()
        _remove_state(port, me)
        if reason:
            append(log, "\n--- stopped following: %s ---\n" % reason)


def follow_here(port, project, out=sys.stdout):
    """`mpywb follow`: prints what the running program prints until it ends or Ctrl-C.
    Reads the log when a follower holds the port, else listens on the port itself."""
    info = running(port)
    if info:
        log = info["log"]
        out.write("(following %s; Ctrl-C to quit, the program keeps running)\n" % display_path(log, project))
        out.flush()
        with open(log, "rb") as f:
            f.seek(max(0, os.path.getsize(log) - 4096))
            try:
                while True:
                    data = f.read()
                    if data:
                        out.write(data.decode("utf-8", "replace"))
                        out.flush()
                    elif not running(port):
                        return 0
                    else:
                        time.sleep(0.1)
            except KeyboardInterrupt:
                return 0
    from .board import Board
    from .linkclient import LinkBoard, find_link

    link = find_link(port)
    if link:  # VS Code holds the port: ask it, a couple of seconds at a time
        out.write("(listening through VS Code's board link; Ctrl-C to quit, the program keeps running)\n")
        out.flush()
        lb = LinkBoard(port, link)
        try:
            while True:
                out.write(lb.watch(2))
                out.flush()
        except KeyboardInterrupt:
            return 0
    b = Board(port)
    out.write("(listening on %s; Ctrl-C to quit, the program keeps running)\n" % port)
    out.flush()

    def write(text):
        out.write(text)
        out.flush()

    try:
        pump(b.t.serial, write)
    except KeyboardInterrupt:
        pass
    finally:
        b.close()
    return 0
