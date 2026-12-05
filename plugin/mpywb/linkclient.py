"""Uses the board through VS Code's MPY Workbench extension when it holds the port.

The extension keeps the port open in a "board link" process and shares it on 127.0.0.1
(see python/mpywb_link.py in the extension). LinkBoard offers the same methods as
board.Board, so the tools work the same whether the port is free or VS Code has it, and
VS Code's MPY Board terminal shows what the plugin runs.
"""
import base64
import hashlib
import json
import os
import queue
import re
import socket
import threading
import time

from .codegen import parse_uid, uid_code, state_code, hashes_code, info_code, make_dirs_code, parse_hashes, parse_info, parse_walk, walk_code, clean_traceback

MAX_OUTPUT = 64 * 1024


def links_dir():
    return os.path.join(os.path.expanduser("~"), ".mpy-workbench", "links")


def link_file(port):
    """Same rule as link_file() in the extension's mpywb_link.py."""
    name = re.sub(r"[^A-Za-z0-9._-]", "_", port).strip("_") or "port"
    return os.path.join(links_dir(), name + "-" + hashlib.sha256(port.encode("utf-8")).hexdigest()[:8] + ".json")


def _alive(pid):
    if os.name == "nt":
        return True  # checked by connecting
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except OSError:
        return True


def find_link(port):
    """The shared link for `port` ({"tcp_port", "token", "pid"}), or None."""
    if os.environ.get("MPYWB_USE_LINK") == "0":
        return None
    try:
        with open(link_file(port), encoding="utf-8") as f:
            info = json.load(f)
    except (OSError, ValueError):
        return None
    if info.get("port") != port or not _alive(int(info.get("pid") or 0)):
        return None
    try:
        socket.create_connection(("127.0.0.1", int(info["tcp_port"])), timeout=1).close()
    except OSError:
        return None
    return info


class LinkError(Exception):
    pass


class _Conn:
    """One request to the link. A thread reads the answer lines, so waiting for the next
    one can time out without breaking the connection."""

    def __init__(self, info, request):
        self.sock = socket.create_connection(("127.0.0.1", int(info["tcp_port"])), timeout=5)
        self.sock.settimeout(None)
        msg = dict(request, token=info["token"])
        self.sock.sendall((json.dumps(msg) + "\n").encode("utf-8"))
        self.lines = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        try:
            for line in self.sock.makefile("rb"):
                self.lines.put(json.loads(line.decode("utf-8")))
        except (OSError, ValueError):
            pass
        self.lines.put(None)

    def next(self, timeout=None):
        """The next message; None if `timeout` passed first. Raises if the link closed."""
        try:
            msg = self.lines.get(timeout=timeout)
        except queue.Empty:
            return None
        if msg is None:
            self.lines.put(None)
            raise LinkError("VS Code's board link closed the connection")
        return msg

    def close(self):
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass


class LinkBoard:
    """board.Board's interface, through the extension's shared link."""

    def __init__(self, port, info):
        self.port = port
        self.info_ = info

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()  # tools.open_board hooks close() to release the port lock

    def close(self):
        pass

    def _call(self, request, timeout=120):
        from .board import BoardError

        c = _Conn(self.info_, request)
        try:
            end = time.monotonic() + timeout
            while True:
                msg = c.next(timeout=max(0.0, end - time.monotonic()))
                if msg is None:
                    raise BoardError("VS Code's board link did not answer in %g s" % timeout)
                if "rc" in msg:
                    return msg
        except LinkError as e:
            raise BoardError(str(e))
        finally:
            c.close()

    def _args(self, args):
        r = self._call({"op": "args", "args": args})
        if r.get("rc"):
            from .board import BoardError
            raise BoardError((r.get("err") or r.get("stderr") or "failed").strip().replace("mpremote: ", ""))
        return r.get("stdout", "")

    # -- the Board interface -------------------------------------------------------

    def stop(self):
        self._call({"op": "stop"}, timeout=10)

    def soft_reset(self):
        self.stop()
        self._args(["soft-reset"])

    def exec_quiet(self, code):
        return self._args(["exec", code])

    def run(self, code, timeout=10.0, stop_at_timeout=False):
        c = _Conn(self.info_, {"op": "run", "code": code, "soft_reset": False})
        data = bytearray()
        deadline = time.monotonic() + timeout
        stopped = False
        final = None
        try:
            while final is None:
                msg = c.next(timeout=0.2)
                if msg is not None:
                    if msg.get("ev") == "out":
                        data.extend(base64.b64decode(msg["data"]))
                    elif "rc" in msg:
                        final = msg
                        break
                now = time.monotonic()
                if now >= deadline and not stopped:
                    if not stop_at_timeout:
                        return self._result(bytes(data), "", False, True, False)
                    self._call({"op": "stop"}, timeout=10)
                    stopped = True
                    deadline = now + 5
                elif now >= deadline and stopped:
                    from .board import BoardError
                    raise BoardError("The program did not stop after Ctrl-C. Reset the board (press its reset button).")
        finally:
            c.close()
        err = final.get("err") or ""
        if final.get("rc") and err and not data.decode("utf-8", "replace").strip() and "busy" in err:
            from .board import BoardError
            raise BoardError("VS Code is running a program on the board (%s). Stop it there, or let me stop it." % err)
        out = bytes(data)
        e = err.encode("utf-8")
        if e and out.endswith(e):
            out = out[: -len(e)]
        return self._result(out, err, True, False, stopped)

    @staticmethod
    def _result(out, err, finished, still_running, stopped):
        text = out.decode("utf-8", "replace").replace("\r\n", "\n")[-MAX_OUTPUT:]
        return {"output": text, "error": clean_traceback(err.replace("\r\n", "\n")), "finished": finished,
                "still_running": still_running, "stopped": stopped}

    def watch(self, seconds):
        c = _Conn(self.info_, {"op": "watch", "seconds": seconds})
        data = bytearray()
        end = time.monotonic() + seconds + 10
        try:
            while time.monotonic() < end:
                msg = c.next(timeout=0.5)
                if msg is None:
                    continue
                if msg.get("ev") == "out":
                    data.extend(base64.b64decode(msg["data"]))
                elif "rc" in msg:
                    break
        finally:
            c.close()
        return data.decode("utf-8", "replace").replace("\r\n", "\n")[-MAX_OUTPUT:]

    def info(self):
        return parse_info(self.exec_quiet(info_code()))

    def hashes(self, paths, batch=40):
        out = {}
        paths = list(paths)
        for i in range(0, len(paths), batch):
            out.update(parse_hashes(self.exec_quiet(hashes_code(paths[i:i + batch]))))
        return out

    def board_sha256(self, path):
        return self.hashes([path]).get(path)

    def walk(self, root="/"):
        return parse_walk(self.exec_quiet(walk_code(root)))

    def board_id(self):
        """machine.unique_id() in hex ("unknown" if the board has none), read once per open."""
        if not getattr(self, "_uid", None):
            self._uid = parse_uid(self.exec_quiet(uid_code())) or "unknown"
        return self._uid

    def state(self, want, walk_root=None):
        out = self.exec_quiet(state_code(want, walk_root))
        self._uid = parse_uid(out) or getattr(self, "_uid", None)
        files, dirs = parse_walk(out) if walk_root is not None else ({}, set())
        return files, dirs, parse_hashes(out)

    def put(self, local_path, device_path, board_sha=False):
        from .board import BoardError

        with open(local_path, "rb") as f:
            want = hashlib.sha256(f.read()).hexdigest()
        have = self.board_sha256(device_path) if board_sha is False else board_sha
        if have == want:
            return "unchanged"
        parent = device_path.rsplit("/", 1)[0]
        if parent:
            self.exec_quiet(make_dirs_code(parent))
        self._args(["fs", "cp", "-f", local_path, ":" + device_path])
        after = self.board_sha256(device_path)
        if after not in ("", want):
            raise BoardError("Upload of %s to %s did not verify (board hash %s, expected %s)." % (local_path, device_path, after, want))
        return "uploaded"

    def delete(self, path):
        self._args(["fs", "rm", path])

    def listdir(self, path):
        from .board import BoardError

        files, dirs = self.walk(path)
        base = "" if path in ("", "/") else "/" + path.strip("/")
        if base and not files and not dirs:
            # empty folder, or no such folder: ask the board which
            if "MISSING" in self.exec_quiet("import os\ntry:\n os.stat(%r)\nexcept OSError:\n print('MISSING')" % base):
                raise BoardError("No such file or folder on the board: %s" % path)
        out = []
        for d in dirs:
            if d.rsplit("/", 1)[0] == base:
                out.append({"name": d.rsplit("/", 1)[1], "dir": True, "size": 0})
        for f, size in files.items():
            if f.rsplit("/", 1)[0] == base:
                out.append({"name": f.rsplit("/", 1)[1], "dir": False, "size": size})
        out.sort(key=lambda x: (not x["dir"], x["name"].lower()))
        return out

    def read_bytes(self, path):
        import os
        import tempfile

        fd, tmp = tempfile.mkstemp(prefix="mpywb-")
        os.close(fd)
        try:
            self._args(["fs", "cp", ":" + path, tmp])
            with open(tmp, "rb") as f:
                return f.read()
        finally:
            os.remove(tmp)

    def hard_reset(self):
        from .board import BoardError

        self.stop()
        try:
            self._args(["exec", "--no-follow", "import machine\nmachine.reset()"])
        except BoardError:
            pass  # the board goes away mid-answer

    def mip_install(self, packages, target=None, index=None, mpy=True):
        from .board import _mip_lines

        args = ["mip", "install"]
        if target:
            args += ["--target", target]
        if index:
            args += ["--index", index]
        if not mpy:
            args.append("--no-mpy")
        return _mip_lines(self._args(args + list(packages)))

    def read_text(self, path, limit=MAX_OUTPUT):
        text = self._args(["fs", "cat", path])
        return text if len(text) <= limit else text[:limit] + "\n…(cut at %d characters)" % limit
