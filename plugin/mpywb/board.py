"""Talks to a MicroPython board over its serial port with mpremote's own transport.

Each operation opens the port, does its work and closes it again, so other tools (the
VS Code extension, Thonny, a serial monitor) can use the board between calls. A program
started with run(..., stop_at_timeout=False) keeps running after the port is closed;
the next operation that needs the REPL stops it with Ctrl-C.
"""
import contextlib
import hashlib
import os
import re
import time

from . import deps
from .codegen import (clean_traceback, hashes_code, parse_uid, uid_code, state_code, info_code, make_dirs_code, parse_hashes, parse_info,
                      parse_walk, split_raw_output, walk_code)

# USB vendor IDs of boards and USB-serial chips MicroPython boards use
KNOWN_VIDS = {
    0x2E8A: "Raspberry Pi",
    0x303A: "Espressif",
    0x10C4: "Silicon Labs CP210x",
    0x1A86: "WCH CH340",
    0x0403: "FTDI",
    0xF055: "MicroPython",
    0x239A: "Adafruit",
    0x1B4F: "SparkFun",
    0x2341: "Arduino",
}
MAX_OUTPUT = 64 * 1024

# USB-serial bridge chips. On many ESP32 dev boards they drive EN/IO0 from DTR/RTS, and
# pyserial raises both lines one after the other when it opens the port: the board
# resets and main.py starts again. Native-USB boards (ESP32-S3, Pico) need DTR to talk.
BRIDGE_VIDS = {0x10C4, 0x1A86, 0x0403}


class BoardError(Exception):
    """Something the user (or the agent) can act on; the message says what."""


def list_ports():
    deps.ensure()
    from serial.tools import list_ports as lp

    out = []
    for p in lp.comports():
        vid = getattr(p, "vid", None)
        out.append({
            "port": p.device,
            "description": p.description or "",
            "maker": KNOWN_VIDS.get(vid, ""),
            "likely_micropython": vid in KNOWN_VIDS,
        })
    return out


def pick_port(port=None):
    """The port to use: the one given, $MPYWB_PORT, or the only board plugged in."""
    port = port or os.environ.get("MPYWB_PORT")
    if port:
        return port
    likely = [p for p in list_ports() if p["likely_micropython"]]
    if len(likely) == 1:
        return likely[0]["port"]
    if not likely:
        raise BoardError("No MicroPython board found on USB. Plug it in (with a data cable), or pass the port explicitly; list_ports shows every serial port.")
    raise BoardError("Several boards are plugged in: %s. Say which port to use." % ", ".join(p["port"] for p in likely))


def port_exists(port):
    """False when `port` is not a serial port on this computer (wrong name, unplugged)."""
    if os.name != "nt" and port.startswith("/"):
        return os.path.exists(port)
    try:
        return port.lower() in {p["port"].lower() for p in list_ports()}
    except Exception:
        return True  # can't tell: don't claim it is missing


def port_holders(port):
    """[(pid, command line)] of the other processes that have `port` open, from lsof
    (macOS, Linux). Empty when nobody does, or when it can't be found out cheaply."""
    import subprocess

    if os.name == "nt":
        return []
    try:
        r = subprocess.run(["lsof", "-F", "p", port], capture_output=True, text=True, timeout=3)
    except (OSError, subprocess.SubprocessError):
        return []
    out = []
    for line in r.stdout.splitlines():
        if line.startswith("p") and line[1:].isdigit() and int(line[1:]) != os.getpid():
            pid = int(line[1:])
            try:
                cmd = subprocess.run(["ps", "-o", "command=", "-p", str(pid)], capture_output=True, text=True,
                                     timeout=3).stdout.strip()
            except (OSError, subprocess.SubprocessError):
                cmd = ""
            out.append((pid, cmd))
    return out


def describe_holder(pid, cmd):
    """Who a process holding the port is, in words, with what to do about it."""
    cmd = " ".join(cmd.replace("\\012", " ").split())  # ps shows newlines in arguments as \012
    low = cmd.lower()
    short = cmd if len(cmd) <= 120 else cmd[:117] + "..."
    if "mpywb" in low and " follow" in low:
        return "the live-output follower of another MPY Workbench session (pid %d); it gives the port up on the next command" % pid
    if "mpywb" in low:
        return ("MPY Workbench in another Claude Code session (pid %d: %s); wait for its command to end" % (pid, short))
    if "mpremote" in low:
        return "mpremote (pid %d: %s); end it (Ctrl-C or Ctrl-X in its terminal)" % (pid, short)
    if re.search(r"code helper|visual studio code|/code\b|electron|cursor|windsurf", low):
        return ("VS Code (pid %d). If it is MPY Workbench, update the extension to 0.4.5 or newer (it then shares "
                "the board with this plugin) or run \"MPY Workbench: Release Serial Port\" there" % pid)
    return "%s (pid %d); close it" % (short or "another program", pid)


def _port_error(port, e, diagnose=True):
    text = str(e)
    if not diagnose:  # retried right away (the follower waiting for the port): keep it cheap
        return "Could not open %s: %s" % (port, text)
    low = text.lower()
    missing = "no such file" in low or "filenotfound" in low or "could not find" in low
    vague = "failed to access" in low or "could not open port" in low  # mpremote says this for any failure
    if (missing or vague) and not port_exists(port):
        try:
            others = [p["port"] for p in list_ports()]
        except Exception:
            others = []
        return ("Port %s not found: no such serial port on this computer. %s" % (
            port, ("Ports here: %s (list_ports says which look like boards)." % ", ".join(others)) if others
            else "No serial ports at all: plug the board in with a data cable (some USB cables only charge)."))
    busy = vague or "busy" in low or "lock" in low or "access is denied" in low or (
        "permission" in low and "denied" in low and os.name == "nt")
    if busy:
        holders = port_holders(port)
        if holders:
            return "The port %s is in use by %s. (%s)" % (port, "; and by ".join(describe_holder(p, c) for p, c in holders), text)
        return ("The port %s is in use by another program. If it is VS Code with MPY Workbench, update the "
                "extension to 0.4.5 or newer (it then shares the board with this plugin) or run \"MPY Workbench: "
                "Release Serial Port\" there; otherwise close Thonny, a serial monitor, mpremote or another Claude "
                "Code session using the board. (%s)" % (port, text))
    if "permission denied" in low:
        return "No permission to open %s. On Linux, add yourself to the dialout group (then log in again). (%s)" % (port, text)
    if missing:
        return "The port %s does not exist (anymore). Is the board plugged in? (%s)" % (port, text)
    return "Could not open %s: %s" % (port, text)


def _mip_lines(text):
    """mip's messages without its progress bars."""
    lines = []
    for line in text.replace("\r", "\n").splitlines():
        line = line.strip()
        if line and not line.startswith("[") and "%" not in line[-5:]:
            lines.append(line)
    return "\n".join(lines)


def catch_repl(port, seconds, log=None):
    """Gets a board that keeps running a program at the REPL: sends Ctrl-C again and
    again for up to `seconds`, reopening the port whenever it comes back (after a reset,
    a crash or deep sleep the program can be caught as it starts). On USB-serial bridge
    boards it first resets the board through RTS. Returns True once the board shows the
    REPL prompt."""
    deps.ensure()
    import serial

    end = time.monotonic() + seconds
    reset_done = False
    bridge = _port_vid(port) in BRIDGE_VIDS
    while time.monotonic() < end:
        if not port_exists(port):
            time.sleep(0.05)
            continue
        try:
            s = serial.Serial()
            s.port = port
            s.baudrate = 115200
            s.timeout = 0
            if bridge:
                s.dtr = False
                s.rts = False
            s.open()
        except Exception:
            time.sleep(0.1)
            continue
        try:
            if bridge and not reset_done:
                s.rts = True  # EN low: reset
                time.sleep(0.1)
                s.rts = False
                reset_done = True
            data = bytearray()
            while time.monotonic() < end:
                s.write(b"\x03")
                time.sleep(0.03)
                n = s.in_waiting
                if n:
                    data.extend(s.read(n))
                    del data[:-200]
                if data.rstrip(b"\x03").endswith(b">>> "):
                    # quiet for a moment: the program is really stopped
                    time.sleep(0.25)
                    rest = s.read(s.in_waiting or 0)
                    if not rest.strip(b"\r\n>") or rest.rstrip().endswith(b">>>"):
                        return True
                    data.extend(rest)
        except Exception:
            time.sleep(0.1)  # the port went away (reset, deep sleep): wait for it
        finally:
            try:
                s.close()
            except Exception:
                pass
    return False


class _Pushback:
    """The serial port with room to give bytes back. run() reads output in chunks, so it
    may read past the end of a command; mpremote expects the raw REPL's ">" prompt that
    follows to still be there for the next command, so run() puts it back."""

    def __init__(self, ser):
        object.__setattr__(self, "ser", ser)
        object.__setattr__(self, "buf", bytearray())

    def __getattr__(self, name):
        return getattr(self.ser, name)

    def __setattr__(self, name, value):
        setattr(self.ser, name, value)

    def unread(self, data):
        self.buf[0:0] = data

    def read(self, n=1):
        if self.buf:
            out = bytes(self.buf[:n])
            del self.buf[: len(out)]
            if len(out) < n and self.ser.in_waiting:
                out += self.ser.read(min(n - len(out), self.ser.in_waiting))
            return out
        return self.ser.read(n)

    @property
    def in_waiting(self):
        return len(self.buf) + self.ser.in_waiting

    def inWaiting(self):
        return self.in_waiting


def _fs_error(path, e):
    import errno

    if getattr(e, "errno", None) == errno.ENOENT or isinstance(e, FileNotFoundError):
        return "No such file or folder on the board: %s" % path
    if getattr(e, "errno", None) in (errno.EISDIR, errno.ENOTDIR):
        return "%s on the board is %s" % (path, "a folder" if e.errno == errno.EISDIR else "not a folder")
    return "%s on the board: %s" % (path, e)


def _port_vid(port):
    try:
        from serial.tools import list_ports as lp

        for p in lp.comports():
            if p.device == port:
                return getattr(p, "vid", None)
    except Exception:
        pass
    return None


def keep_lines_low(vid):
    """True when the port should open with DTR and RTS low (USB-serial bridge chips).
    MPYWB_RESET_ON_OPEN=1 keeps pyserial's default (both high)."""
    return vid in BRIDGE_VIDS and os.environ.get("MPYWB_RESET_ON_OPEN") != "1"


@contextlib.contextmanager
def no_reset_on_open(enabled):
    """While active, serial ports created by serial_for_url (as mpremote does, before
    opening them) start with DTR and RTS low, so opening them doesn't reset the board."""
    if not enabled:
        yield
        return
    import serial

    original = serial.serial_for_url

    def quiet(url, *args, **kwargs):
        s = original(url, *args, **kwargs)
        if not s.is_open:
            s.dtr = False
            s.rts = False
        return s

    serial.serial_for_url = quiet
    try:
        yield
    finally:
        serial.serial_for_url = original


class Board:
    def __init__(self, port, diagnose=True):
        deps.ensure()
        from mpremote.transport_serial import SerialTransport

        self.port = port
        try:
            with no_reset_on_open(keep_lines_low(_port_vid(port))):
                self.t = SerialTransport(port, baudrate=115200, exclusive=True)
        except Exception as e:  # serial.SerialException, OSError…
            raise BoardError(_port_error(port, e, diagnose))
        self.t.serial = _Pushback(self.t.serial)
        self.in_raw = False
        self.leave_running = False

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def close(self):
        try:
            if self.in_raw and not self.leave_running:
                self.t.exit_raw_repl()  # back to the normal REPL, as other tools expect
        except Exception:
            pass
        try:
            self.t.close()
        except Exception:
            pass

    def _raw(self):
        if not self.in_raw:
            from mpremote.transport import TransportError

            try:
                self.t.enter_raw_repl(soft_reset=False)  # Ctrl-C first: stops a running program
            except TransportError as e:
                raise BoardError("The board on %s does not answer (is it running MicroPython?): %s" % (self.port, e))
            self.in_raw = True

    def exec_quiet(self, code):
        """Runs short helper code and returns its output; raises BoardError if it fails."""
        r = self.run(code, timeout=10, stop_at_timeout=True)
        if r["error"]:
            raise BoardError(r["error"].strip())
        return r["output"]

    def run(self, code, timeout=10.0, stop_at_timeout=False):
        """Runs `code` on the board and waits for it to end, at most `timeout` seconds.
        Then either stops it with Ctrl-C (stop_at_timeout) or leaves it running.
        Returns output (stdout), error (traceback), finished, still_running, stopped."""
        self._raw()
        self.t.exec_raw_no_follow(code)
        ser = self.t.serial
        data = bytearray()
        deadline = time.monotonic() + timeout
        stop_deadline = None
        stopped = False
        while True:
            n = ser.in_waiting
            if n:
                data.extend(ser.read(n))
                if len(data) > 2 * MAX_OUTPUT:
                    # keep the end; the markers we look for are always at the end
                    del data[: len(data) - MAX_OUTPUT]
            else:
                time.sleep(0.01)
            out, err, done = split_raw_output(bytes(data))
            if done:
                end = bytes(data).index(b"\x04", bytes(data).index(b"\x04") + 1) + 1
                ser.unread(bytes(data[end:]))  # the ">" prompt: mpremote reads it next
                break
            now = time.monotonic()
            if stop_deadline is None and now >= deadline:
                if not stop_at_timeout:
                    self.leave_running = True
                    return self._result(out, err, finished=False, still_running=True, stopped=False)
                ser.write(b"\x03")
                stopped = True
                stop_deadline = now + 5
            elif stop_deadline is not None and now >= stop_deadline:
                raise BoardError("The program did not stop after Ctrl-C. Reset the board (press its reset button).")
        return self._result(out, err, finished=True, still_running=False, stopped=stopped)

    @staticmethod
    def _result(out, err, finished, still_running, stopped):
        def text(b):
            s = b.decode("utf-8", "replace").replace("\r\n", "\n")
            return s if len(s) <= MAX_OUTPUT else "…(earlier output cut)\n" + s[-MAX_OUTPUT:]

        return {
            "output": text(out),
            "error": clean_traceback(text(err)),
            "finished": finished,
            "still_running": still_running,
            "stopped": stopped,
        }

    def stop(self):
        """Stops a running program (Ctrl-C) and leaves the board at the normal REPL."""
        self._raw()

    def soft_reset(self):
        """Soft reset: clears the program's state and memory (boot.py runs, main.py does not)."""
        self.t.enter_raw_repl(soft_reset=True)
        self.in_raw = True

    def watch(self, seconds):
        """Reads what a running program prints, for `seconds`, without stopping it."""
        ser = self.t.serial
        data = bytearray()
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            n = ser.in_waiting
            if n:
                data.extend(ser.read(n))
            else:
                time.sleep(0.02)
        self.leave_running = True
        return data.decode("utf-8", "replace").replace("\r\n", "\n")[-MAX_OUTPUT:]

    def info(self):
        return parse_info(self.exec_quiet(info_code()))

    def board_sha256(self, path):
        """Hex SHA-256 of a board file, None if missing, "" if the board can't hash."""
        self._raw()
        try:
            if not self.t.fs_exists(path):
                return None
            return self.t.fs_hashfile(path, "sha256").hex()
        except Exception as e:
            if "hashlib" in str(e) or "sha256" in str(e) or "AttributeError" in str(e):
                return ""
            raise

    def put(self, local_path, device_path, board_sha=False):
        """Uploads one file unless the board already has the same bytes. The board copy
        is checked by hash afterwards. Returns "uploaded" or "unchanged".
        board_sha: the board file's hash when the caller already knows it (None = missing)."""
        with open(local_path, "rb") as f:
            data = f.read()
        want = hashlib.sha256(data).hexdigest()
        have = self.board_sha256(device_path) if board_sha is False else board_sha
        if have == want:
            return "unchanged"
        parent = device_path.rsplit("/", 1)[0]
        if parent:
            self.exec_quiet(make_dirs_code(parent))
        self._raw()
        self.t.fs_writefile(device_path, data, chunk_size=256)
        after = self.board_sha256(device_path)
        if after not in ("", want):
            raise BoardError("Upload of %s to %s did not verify (board hash %s, expected %s)." % (local_path, device_path, after, want))
        return "uploaded"

    def walk(self, root="/"):
        """({board path: size} of every file under root, set of folders), in one exec."""
        return parse_walk(self.exec_quiet(walk_code(root)))

    def hashes(self, paths, batch=40):
        """{board path: sha256 | None (missing) | "" (no hashlib)}, a few execs for many files."""
        out = {}
        paths = list(paths)
        for i in range(0, len(paths), batch):
            out.update(parse_hashes(self.run(hashes_code(paths[i:i + batch]), timeout=60, stop_at_timeout=True)["output"]))
        return out

    def board_id(self):
        """machine.unique_id() in hex ("unknown" if the board has none), read once per open."""
        if not getattr(self, "_uid", None):
            self._uid = parse_uid(self.exec_quiet(uid_code())) or "unknown"
        return self._uid

    def state(self, want, walk_root=None):
        """(files {path: size}, folders, hashes) in one exec; see codegen.state_code."""
        out = self.run(state_code(want, walk_root), timeout=120, stop_at_timeout=True)["output"]
        self._uid = parse_uid(out) or getattr(self, "_uid", None)
        files, dirs = parse_walk(out) if walk_root is not None else ({}, set())
        return files, dirs, parse_hashes(out)

    def delete(self, path):
        self._raw()
        try:
            self.t.fs_rmfile(path)
        except OSError as e:
            raise BoardError(_fs_error(path, e))

    def listdir(self, path):
        self._raw()
        out = []
        try:
            entries = self.t.fs_listdir(path)
        except OSError as e:
            raise BoardError(_fs_error(path, e))
        for e in entries:
            name = getattr(e, "name", None) or e[0]
            mode = e[1]
            size = e[3] if len(e) > 3 else 0
            out.append({"name": name, "dir": bool(mode & 0x4000), "size": 0 if mode & 0x4000 else size})
        out.sort(key=lambda x: (not x["dir"], x["name"].lower()))
        return out

    def read_bytes(self, path):
        self._raw()
        try:
            return self.t.fs_readfile(path)
        except OSError as e:
            raise BoardError(_fs_error(path, e))

    def hard_reset(self):
        """machine.reset(): a full restart, like the reset button; then boot.py and
        main.py run. The port goes away for a moment (native USB boards)."""
        self._raw()
        self.t.exec_raw_no_follow("import machine\nmachine.reset()")
        self.leave_running = True  # don't talk to the board again on close

    def mip_install(self, packages, target=None, index=None, mpy=True):
        """Installs micropython-lib packages (or github:/URL ones) with mpremote's mip.
        Returns what mip printed."""
        import argparse
        import io

        from mpremote import mip
        from mpremote.commands import CommandError

        self._raw()
        transport = self.t

        class State:
            def did_action(self):
                pass

            def ensure_raw_repl(self):
                pass

        state = State()
        state.transport = transport
        args = argparse.Namespace(command=["install"], packages=list(packages), index=index, target=target, mpy=mpy)
        out = io.StringIO()
        try:
            with contextlib.redirect_stdout(out):
                mip.do_mip(state, args)
        except CommandError as e:
            raise BoardError("%s\n%s" % (e, _mip_lines(out.getvalue())))
        return _mip_lines(out.getvalue())

    def read_text(self, path, limit=MAX_OUTPUT):
        self._raw()
        try:
            data = self.t.fs_readfile(path)
        except OSError as e:
            raise BoardError(_fs_error(path, e))
        text = data.decode("utf-8", "replace")
        return text if len(text) <= limit else text[:limit] + "\n…(cut at %d characters)" % limit
