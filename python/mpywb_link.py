"""MPY Workbench board link: keeps the serial port of a MicroPython board open.

The extension starts one of these per port and talks to it with JSON lines:
requests on stdin, answers and events on stdout. It reuses mpremote's own serial
transport and command handlers, so every `mpremote` command the extension used gives
the same output, but without starting Python, opening the port and soft-resetting the
board for each one.

Requests ({"id": n, "op": ...}):
  args     {"args": [...]}          an mpremote command line without "connect <port>"
           -> {"id", "rc", "stdout", "stderr"}
  run      {"code", "soft_reset", "repl"}  runs code in the board's globals, streaming
           its output as {"ev": "out", "data": <base64>}; with "repl", stays in the
           friendly REPL afterwards (the program's variables are still there)
           -> {"id", "rc", "err"}  (rc 1 and the traceback in err if it raised)
  repl     {"banner"}               friendly REPL: board output arrives as "out" events
  raw      {}                       leave the REPL (back to idle)
  close    {}                       release the port and exit
Sent straight to the board, without waiting for the request in progress:
  {"op": "interrupt"}               Ctrl-C (stops a running program)
  {"op": "input", "data": b64}      keystrokes for the REPL or a running program
Events: {"ev": "ready"}, {"ev": "out", "data"}, {"ev": "mode", "mode"},
        {"ev": "closed", "reason"} (the port went away; the process exits).

Shared with other tools on this computer (the Claude Code plugin, mpywb): while the link
holds the port it also listens on 127.0.0.1 and writes how to reach it, with a random
token, to ~/.mpy-workbench/links/<port>.json (readable only by this user). A client
connects, sends one JSON line {"token", "op", ...} and reads JSON lines back:
  args / run   as above; run streams {"ev": "out"} to the client too (and to VS Code)
  stop         Ctrl-C if a program runs, and waits until it ended -> {"rc", "mode"}
  watch        {"seconds"}: copies the board's output to the client for that long
  status       -> {"rc": 0, "mode"}
"""
import base64
import hashlib
import re
import io
import json
import os
import queue
import secrets
import socket
import sys
import threading
import time

try:
    import serial
    from mpremote import main as mp_main
    from mpremote.commands import CommandError
    from mpremote.transport import TransportError
    from mpremote.transport_serial import SerialTransport
except ImportError as e:  # reported to the extension, which falls back to mpremote
    sys.stdout.write(json.dumps({"ev": "closed", "reason": "import: %s" % e}) + "\n")
    sys.stdout.flush()
    sys.exit(2)

PROTO = sys.stdout
STDIN_FRAME = re.compile(rb'  File "<stdin>", line \d+, in <module>\r?\n')
BUSY = "the board is busy running a program (stop it first)"
LOCK = threading.Lock()


def send(obj):
    line = json.dumps(obj) + "\n"
    with LOCK:
        PROTO.write(line)
        PROTO.flush()


# Shared-link clients that want the board's output (watch, or the run they started)
LISTENERS = set()


def send_out(data):
    data = data.replace(b"\x04", b"")
    if data:
        ev = {"ev": "out", "data": base64.b64encode(data).decode("ascii")}
        send(ev)
        for client in list(LISTENERS):
            client.send(ev)


class Client:
    """One connection from another tool. Writes never raise: a client that went away
    (e.g. it stopped waiting for a program that keeps running) is just dropped."""

    def __init__(self, conn):
        self.conn = conn
        self.lock = threading.Lock()
        self.alive = True

    def send(self, obj):
        if not self.alive:
            return
        try:
            with self.lock:
                self.conn.sendall((json.dumps(obj) + "\n").encode("utf-8"))
        except OSError:
            self.alive = False
            LISTENERS.discard(self)

    def close(self):
        self.alive = False
        LISTENERS.discard(self)
        try:
            self.conn.close()
        except OSError:
            pass


def links_dir():
    return os.path.join(os.path.expanduser("~"), ".mpy-workbench", "links")


def link_file(port):
    """Where the link for `port` is announced (same rule in the plugin's linkclient.py)."""
    name = re.sub(r"[^A-Za-z0-9._-]", "_", port).strip("_") or "port"
    return os.path.join(links_dir(), name + "-" + hashlib.sha256(port.encode("utf-8")).hexdigest()[:8] + ".json")


class BufferedSerial:
    """The real port with a read-ahead buffer, so reads can take whatever has arrived."""

    def __init__(self, ser):
        self.ser = ser
        self.buf = bytearray()
        ser.timeout = 0.005

    def __getattr__(self, name):
        return getattr(self.ser, name)

    def __setattr__(self, name, value):
        if name in ("ser", "buf"):
            object.__setattr__(self, name, value)
        else:
            setattr(self.ser, name, value)

    def available(self):
        """Everything received so far, without waiting."""
        if self.buf:
            data = bytes(self.buf)
            self.buf = bytearray()
            return data
        n = self.ser.in_waiting
        return self.ser.read(n) if n else b""

    def wait(self):
        """Waits a few ms for at least one byte."""
        b = self.ser.read(1)
        if b:
            self.buf.extend(b)

    def unread(self, data):
        if data:
            self.buf[0:0] = data

    def read(self, n=1, deadline=10.0):
        out = bytearray()
        if self.buf:
            out.extend(self.buf[:n])
            del self.buf[: len(out)]
        end = time.monotonic() + deadline
        while len(out) < n and time.monotonic() < end:
            out.extend(self.ser.read(n - len(out)))
        return bytes(out)

    def inWaiting(self):
        return len(self.buf) + self.ser.in_waiting

    @property
    def in_waiting(self):
        return self.inWaiting()


class LinkTransport(SerialTransport):
    """mpremote's transport, reading in chunks instead of one byte every 10 ms."""

    def __init__(self, device, baudrate=115200):
        super().__init__(device, baudrate=baudrate)
        self.serial = BufferedSerial(self.serial)

    def read_until(self, min_num_bytes, ending, timeout=10, data_consumer=None, timeout_overall=None):
        s = self.serial
        data = b""
        t_overall = t_char = time.monotonic()
        while True:
            chunk = s.available()
            if chunk:
                t_char = time.monotonic()
                start = max(0, len(data) - len(ending) + 1)
                data += chunk
                i = data.find(ending, start)
                if i >= 0:
                    end = i + len(ending)
                    s.unread(data[end:])
                    data = data[:end]
                    if data_consumer:
                        data_consumer(data)
                    return data
                if data_consumer:  # mpremote: with a consumer the ending is 1 byte
                    data_consumer(data)
                    data = b""
                continue
            now = time.monotonic()
            if timeout is not None and now >= t_char + timeout:
                return data
            if timeout_overall is not None and now >= t_overall + timeout_overall:
                return data
            s.wait()


def wrap_exec(code):
    """Runs extension code inside a function, so its names do not end up in (or
    overwrite) the board's globals, which the REPL shares with the last program run."""
    if '"""' in code or "'''" in code:
        return code
    body = "\n".join(" " + line for line in code.split("\n"))
    return "def _mpywb_op():\n" + body + "\n pass\ntry:\n _mpywb_op()\nfinally:\n del _mpywb_op\n"


class Link:
    def __init__(self, port):
        self.port = port
        self.state = mp_main.State()
        self.state.transport = LinkTransport(port)
        self.state._auto_soft_reset = False
        self.mode = "idle"  # idle (raw REPL or not entered yet), run, repl
        self.requests = queue.Queue()

    @property
    def t(self):
        return self.state.transport

    def reply(self, req, obj):
        """The answer to a request goes back where the request came from."""
        client = req.get("_client")
        if client is not None:
            client.send(obj)
        else:
            send(obj)

    def set_mode(self, mode):
        if mode != self.mode:
            self.mode = mode
            send({"ev": "mode", "mode": mode})

    # -- REPL -------------------------------------------------------------------

    def pump(self):
        data = self.t.serial.available()
        if data:
            send_out(data)
        else:
            self.t.serial.wait()

    def leave_repl(self):
        """Back to the raw REPL for an operation (what was typed on the line is lost)."""
        if self.mode == "repl":
            self.pump()
            self.t.enter_raw_repl(soft_reset=False)
            self.set_mode("idle")

    def enter_repl(self, show="prompt", prompt_on_new_line=False):
        """show: "banner" (MicroPython's greeting), "prompt" (just >>>) or "none" (back
        after an operation: the terminal still shows the prompt)."""
        if not self.t.in_raw_repl:
            self.t.enter_raw_repl(soft_reset=False)
        self.t.exit_raw_repl()
        text = self.t.read_until(1, b">>> ", timeout=2)
        if show == "banner":
            send_out(text.lstrip(b">"))
        elif show == "prompt":
            send_out((b"\r\n" if prompt_on_new_line else b"") + b">>> ")
        self.set_mode("repl")

    # -- requests ---------------------------------------------------------------

    def do_args(self, req):
        was_repl = self.mode == "repl"
        self.leave_repl()
        args = list(req["args"])
        out = io.TextIOWrapper(io.BytesIO(), encoding="utf-8", errors="replace")
        err = io.StringIO()
        rc = 0
        real_out, real_err = sys.stdout, sys.stderr
        sys.stdout, sys.stderr = out, err
        try:
            self.state._auto_soft_reset = bool(req.get("soft_reset"))
            self.run_command_line(args)
        except CommandError as e:
            sys.stdout.flush()
            err.write("mpremote: %s\n" % e)
            rc = 1
        except SystemExit as e:
            rc = e.code if isinstance(e.code, int) else 1
        except Exception as e:
            if os.name != "nt" and not os.path.exists(self.port):
                raise
            err.write("mpremote: %s\n" % (e.args[0] if e.args else e))
            self.t.in_raw_repl = False  # resynchronise on the next request
            rc = 1
        finally:
            sys.stdout, sys.stderr = real_out, real_err
            self.state._auto_soft_reset = False
        out.flush()
        stdout = out.buffer.getvalue().decode("utf-8", "replace")
        if was_repl and req["args"][:1] != ["reset"]:
            self.enter_repl(show="none")
        self.reply(req, {"id": req["id"], "rc": rc, "stdout": stdout, "stderr": err.getvalue()})
        if req["args"][:1] == ["reset"]:
            # A hard reset drops the connection (USB boards disappear for a moment):
            # release the port; the extension opens a new link for the next request
            send({"ev": "closed", "reason": "board reset"})
            raise SystemExit(0)

    def run_command_line(self, args):
        """mpremote's main loop, on the open connection."""
        while args:
            if args[0] == "+":
                args.pop(0)
                continue
            mp_main.do_command_expansion(args)
            cmd = args.pop(0)
            if cmd in ("connect", "disconnect", "repl"):
                raise CommandError("'%s' is not available on the board link" % cmd)
            try:
                handler, parser_func = mp_main._COMMANDS[cmd]
            except KeyError:
                raise CommandError("'%s' is not a command" % cmd)
            try:
                t = args.index("+")
                command_args, extra = args[:t], args[t:]
            except ValueError:
                command_args, extra = args, []
            if cmd == "fs" and command_args and command_args[0] in ("ls", "tree") and sum(1 for a in command_args if not a.startswith("-")) == 1:
                command_args.append("")
            parser = parser_func()
            parser.prog = cmd
            parser.add_argument("next_command", nargs=mp_main.argparse.REMAINDER)
            parsed = parser.parse_args(command_args)
            if cmd == "exec":
                parsed.expr[0] = wrap_exec(parsed.expr[0])
            handler(self.state, parsed)
            args = parsed.next_command + extra

    def do_run(self, req):
        self.leave_repl()
        self.t.enter_raw_repl(soft_reset=bool(req.get("soft_reset", True)))
        self.t.exec_raw_no_follow(req["code"])
        self.set_mode("run")
        client = req.get("_client")
        if client is not None:
            LISTENERS.add(client)
        last = [b"\n"]

        def consume(b):
            send_out(b)
            b = b.replace(b"\x04", b"")
            if b:
                last[0] = b[-1:]

        _, err = self.t.follow(timeout=None, data_consumer=consume)
        # The frame of the extension's own runner code means nothing to the user: the
        # traceback starts at their file
        err = STDIN_FRAME.sub(b"", err)
        if err:
            send_out(err)
            last[0] = err[-1:]
        if client is not None:
            LISTENERS.discard(client)
        if req.get("repl"):
            self.enter_repl(show="prompt", prompt_on_new_line=last[0] != b"\n")
        else:
            self.set_mode("idle")
        self.reply(req, {"id": req["id"], "rc": 1 if err else 0, "err": err.decode("utf-8", "replace")})

    def handle(self, req):
        op = req.get("op")
        if op == "args":
            self.do_args(req)
        elif op == "run":
            self.do_run(req)
        elif op == "repl":
            if self.mode != "repl":
                self.enter_repl(show="banner" if req.get("banner") else "prompt")
            self.reply(req, {"id": req["id"], "rc": 0})
        elif op == "raw":
            self.leave_repl()
            if not self.t.in_raw_repl:
                self.t.enter_raw_repl(soft_reset=False)
            self.reply(req, {"id": req["id"], "rc": 0})
        elif op == "close":
            raise SystemExit(0)
        else:
            self.reply(req, {"id": req.get("id"), "rc": 1, "stderr": "unknown op %r" % op})

    def direct(self, req):
        """Interrupt and keystrokes: written at once, even while a request runs."""
        op = req.get("op")
        try:
            if op == "interrupt":
                if self.mode in ("run", "repl"):
                    self.t.serial.ser.write(b"\x03")
            elif op == "input":
                if self.mode in ("run", "repl"):
                    self.t.serial.ser.write(base64.b64decode(req["data"]))
        except Exception:
            pass

    def read_stdin(self):
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
            except ValueError:
                continue
            if req.get("op") in ("interrupt", "input"):
                self.direct(req)
            elif self.mode == "run" and req.get("op") in ("args", "repl", "raw"):
                # A program is running: answer now instead of waiting for it to end
                send({"id": req.get("id"), "rc": 1, "stdout": "", "err": BUSY,
                      "stderr": "mpremote: %s\n" % BUSY})
            else:
                self.requests.put(req)
        self.requests.put({"op": "close"})  # the extension went away

    # -- shared with other tools on this computer ---------------------------------

    def share(self):
        """Listens on 127.0.0.1 and announces it in link_file(port). Never fatal."""
        try:
            srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            srv.bind(("127.0.0.1", 0))
            srv.listen(4)
            self.token = secrets.token_hex(16)
            os.makedirs(links_dir(), mode=0o700, exist_ok=True)
            path = link_file(self.port)
            fd = os.open(path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w") as f:
                json.dump({"port": self.port, "pid": os.getpid(), "tcp_port": srv.getsockname()[1], "token": self.token}, f)
            os.replace(path + ".tmp", path)
            self.share_path = path
        except Exception as e:
            sys.stderr.write("mpywb link: not shared: %s\n" % e)
            return
        threading.Thread(target=self.accept, args=(srv,), daemon=True).start()

    def unshare(self):
        path = getattr(self, "share_path", None)
        if path:
            try:
                with open(path) as f:
                    if json.load(f).get("pid") == os.getpid():
                        os.remove(path)
            except Exception:
                pass

    def accept(self, srv):
        n = 0
        while True:
            try:
                conn, _ = srv.accept()
            except OSError:
                return
            n += 1
            threading.Thread(target=self.serve_client, args=(conn, "s%d" % n), daemon=True).start()

    def serve_client(self, conn, cid):
        client = Client(conn)
        try:
            conn.settimeout(10)
            line = conn.makefile("rb").readline()
            conn.settimeout(None)
            req = json.loads(line.decode("utf-8"))
            if not secrets.compare_digest(str(req.pop("token", "")), self.token):
                client.send({"rc": 1, "stderr": "bad token"})
                client.close()
                return
            op = req.get("op")
            req["id"] = cid
            if op == "status":
                client.send({"rc": 0, "mode": self.mode})
            elif op == "stop":
                if self.mode == "run":
                    self.t.serial.ser.write(b"\x03")
                    end = time.monotonic() + 5
                    while self.mode == "run" and time.monotonic() < end:
                        time.sleep(0.02)
                client.send({"rc": 0 if self.mode != "run" else 1, "mode": self.mode})
            elif op == "watch":
                LISTENERS.add(client)
                time.sleep(min(float(req.get("seconds") or 3), 60))
                LISTENERS.discard(client)
                client.send({"rc": 0, "mode": self.mode})
            elif op in ("args", "run"):
                if self.mode == "run":
                    client.send({"id": cid, "rc": 1, "stdout": "", "err": BUSY, "stderr": "mpremote: %s\n" % BUSY})
                else:
                    done = threading.Event()
                    req["_client"] = client
                    original = client.send

                    def send_and_mark(obj, original=original):
                        original(obj)
                        if obj.get("id") == cid:
                            done.set()

                    client.send = send_and_mark
                    self.requests.put(req)
                    while not done.wait(0.2):
                        if not client.alive:
                            return  # the client left; the request still finishes
            else:
                client.send({"rc": 1, "stderr": "unknown op %r" % op})
        except Exception as e:
            client.send({"rc": 1, "stderr": "mpywb link: %s" % e})
        finally:
            client.close()

    def serve(self):
        threading.Thread(target=self.read_stdin, daemon=True).start()
        self.share()
        send({"ev": "ready"})
        while True:
            if self.mode == "repl":
                try:
                    req = self.requests.get_nowait()
                except queue.Empty:
                    self.pump()
                    continue
            else:
                req = self.requests.get()
            try:
                self.handle(req)
            except SystemExit:
                raise
            except Exception as e:  # port gone, or the board stopped answering
                if os.name != "nt" and not os.path.exists(self.port):
                    send({"ev": "closed", "reason": "device disconnected"})
                    raise SystemExit(3)
                msg = "%s: %s" % (type(e).__name__, e.args[0] if e.args else e)
                self.reply(req, {"id": req.get("id"), "rc": 1, "stdout": "", "stderr": "mpremote: %s\n" % msg, "err": msg})
                self.t.in_raw_repl = False
                self.set_mode("idle")


def main():
    port = sys.argv[1]
    mp_main.prepare_command_expansions(mp_main.load_user_config())
    try:
        link = Link(port)
    except TransportError as e:
        msg = e.args[0]
        if msg.startswith("failed to access"):
            msg += " (it may be in use by another program)"
        send({"ev": "closed", "reason": msg})
        sys.exit(1)
    try:
        link.serve()
    finally:
        link.unshare()
        try:
            if link.t.in_raw_repl:
                link.t.exit_raw_repl()
            link.t.close()
        except Exception:
            pass


if __name__ == "__main__":
    main()
