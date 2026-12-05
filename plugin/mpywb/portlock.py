"""One command on a board at a time, across processes.

Each MCP server (one per Claude Code session), the auto-upload hook and the mpywb
command line open the port only for the length of one command. Two sessions working
with the same board used to collide: the second one found the port taken and got
mpremote's "failed to access". Now each command holds a lock for its port while it
works (~/.mpy-workbench/locks/), and a second one waits for it a little, then says
who has the board.

The operating system frees the lock when the process that holds it ends, so a crash
never leaves the board locked. The live-output follower (follow.py) does not take the
lock: any command stops it first.
"""
import contextlib
import hashlib
import json
import os
import re
import time

from .board import BoardError

WAIT = 20.0  # seconds a command waits for another one on the same board

task = "a board command"  # what this process is doing, shown to whoever waits for it
_held = {}  # port -> (fd, depth), the locks this process holds


def lock_dir():
    return os.path.join(os.path.expanduser("~"), ".mpy-workbench", "locks")


def _base(port):
    name = re.sub(r"[^A-Za-z0-9._-]", "_", port).strip("_") or "port"
    return os.path.join(lock_dir(), name + "-" + hashlib.sha256(port.encode("utf-8")).hexdigest()[:8])


def _try_lock(fd):
    try:
        if os.name == "nt":
            import msvcrt

            os.lseek(fd, 0, 0)
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
        else:
            import fcntl

            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except OSError:
        return False


def _unlock(fd):
    try:
        if os.name == "nt":
            import msvcrt

            os.lseek(fd, 0, 0)
            msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        else:
            import fcntl

            fcntl.flock(fd, fcntl.LOCK_UN)
    except OSError:
        pass
    os.close(fd)


def holder(port):
    """{"pid", "task", "since"} of the process that last took the lock of `port`."""
    try:
        with open(_base(port) + ".json", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def _busy_message(port, waited):
    h = holder(port) or {}
    who = "another MPY Workbench command"
    if h.get("pid"):
        who += " (process %s" % h["pid"]
        if h.get("task"):
            who += ", %s" % h["task"]
        if h.get("since"):
            who += ", for %d s" % max(0, time.time() - h["since"])
        who += ")"
    return ("The board on %s is busy: %s is using it, probably another Claude Code session. Waited %g s. "
            "Try again when it is done, or stop it there; only one command can use the board at a time."
            % (port, who, waited))


def acquire(port, wait=None):
    """Takes the lock of `port`, waiting up to `wait` seconds ($MPYWB_LOCK_WAIT, else
    WAIT). Raises BoardError naming the holder if it stays taken. Reentrant within a process."""
    if port in _held:
        fd, depth = _held[port]
        _held[port] = (fd, depth + 1)
        return
    if wait is None:
        try:
            wait = float(os.environ.get("MPYWB_LOCK_WAIT", WAIT))
        except ValueError:
            wait = WAIT
    try:
        os.makedirs(lock_dir(), exist_ok=True)
        fd = os.open(_base(port) + ".lock", os.O_RDWR | os.O_CREAT, 0o644)
    except OSError:
        return  # no place for a lock file: work without one, as before
    end = time.monotonic() + wait
    while not _try_lock(fd):
        if time.monotonic() >= end:
            os.close(fd)
            raise BoardError(_busy_message(port, wait))
        time.sleep(0.1)
    _held[port] = (fd, 1)
    try:
        with open(_base(port) + ".json", "w", encoding="utf-8") as f:
            json.dump({"pid": os.getpid(), "task": task, "since": time.time()}, f)
    except OSError:
        pass


def release(port):
    if port not in _held:
        return
    fd, depth = _held[port]
    if depth > 1:
        _held[port] = (fd, depth - 1)
        return
    del _held[port]
    _unlock(fd)


@contextlib.contextmanager
def hold(port, wait=None):
    acquire(port, wait)
    try:
        yield
    finally:
        release(port)
