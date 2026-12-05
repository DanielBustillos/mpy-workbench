"""Unit tests that need no board: python3 -m unittest discover plugin/tests"""
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from mpywb import codegen, sync, tools  # noqa: E402
from mpywb.mcp_server import TOOLS, handle, serve  # noqa: E402


class CodegenTest(unittest.TestCase):
    def test_raw_output_split(self):
        self.assertEqual(codegen.split_raw_output(b"hi\r\n"), (b"hi\r\n", b"", False))
        self.assertEqual(codegen.split_raw_output(b"hi\x04Trace"), (b"hi", b"Trace", False))
        self.assertEqual(codegen.split_raw_output(b"hi\x04\x04>"), (b"hi", b"", True))
        self.assertEqual(codegen.split_raw_output(b"\x04Err\x04"), (b"", b"Err", True))

    def test_run_file_code_runs_as_main_and_names_the_file(self):
        with tempfile.TemporaryDirectory() as d:
            f = os.path.join(d, "prog.py")
            with open(f, "w") as fh:
                fh.write("print('name', __name__)\nif __name__ == '__main__':\n    1/0\n")
            r = subprocess.run([sys.executable, "-c", codegen.run_file_code(f, "src/prog.py")], capture_output=True, text=True)
            self.assertIn("name __main__", r.stdout)
            self.assertIn('File "src/prog.py", line 3', r.stderr)

    def test_run_file_code_forgets_project_modules_imported_before(self):
        with tempfile.TemporaryDirectory() as d:
            f = os.path.join(d, "prog.py")
            with open(f, "w") as fh:
                fh.write("import sys\nprint(sorted(k for k in sys.modules if k.startswith('fake_')))\n")
            setup = ("import sys, types\n"
                     "for _n, _f in (('fake_rel', 'lib2/x.py'), ('fake_abs', '/lib/s.py'), ('fake_keep', '/lib/other.py')):\n"
                     " _m = types.ModuleType(_n); _m.__file__ = _f; sys.modules[_n] = _m\n")
            code = setup + codegen.run_file_code(f, "prog.py", ["/lib2/x.py", "/lib/s.py"])
            r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
            self.assertEqual(r.stdout.strip(), "['fake_keep']", r.stderr)

    @unittest.skipIf(os.name == "nt", "board paths are POSIX; a Windows temp dir can't stand in for the board root")
    def test_make_dirs_code(self):
        with tempfile.TemporaryDirectory() as d:
            target = d + "/a/b/c"
            # board paths are absolute; run it with the temp dir as the root
            code = codegen.make_dirs_code(target)
            r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertTrue(os.path.isdir(target))
            r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)

    def test_parse_info(self):
        out = "MPYWB_INFO micropython 1.24.1 123456 2097152 1048576 Generic ESP32S3 module with ESP32S3\r\n"
        i = codegen.parse_info(out)
        self.assertEqual(i["version"], "1.24.1")
        self.assertEqual(i["free_memory_bytes"], 123456)
        self.assertEqual(i["flash_free_bytes"], 1048576)
        self.assertEqual(i["machine"], "Generic ESP32S3 module with ESP32S3")

    def test_traceback_drops_the_runner_frame(self):
        err = 'Traceback (most recent call last):\r\n  File "<stdin>", line 7, in <module>\r\n  File "main.py", line 2, in <module>\r\nNameError: x\r\n'
        self.assertNotIn("<stdin>", codegen.clean_traceback(err))
        self.assertIn('File "main.py"', codegen.clean_traceback(err))


class PathsTest(unittest.TestCase):
    def test_project_files_keep_their_path_on_the_board(self):
        with tempfile.TemporaryDirectory() as d:
            os.environ["CLAUDE_PROJECT_DIR"] = d
            try:
                self.assertEqual(tools.device_path_for(os.path.join(d, "lib", "util.py")), "/lib/util.py")
                self.assertEqual(tools.device_path_for(os.path.join(d, "main.py"), "test/x.py"), "/test/x.py")
                self.assertEqual(tools.device_path_for("/elsewhere/blink.py"), "/blink.py")
                self.assertEqual(tools.local_path("main.py"), os.path.join(os.path.abspath(d), "main.py"))
            finally:
                del os.environ["CLAUDE_PROJECT_DIR"]


class McpTest(unittest.TestCase):
    def ask(self, msgs):
        out = io.StringIO()
        serve(io.StringIO("".join(json.dumps(m) + "\n" for m in msgs)), out)
        return [json.loads(l) for l in out.getvalue().splitlines()]

    def test_handshake_and_tool_list(self):
        r = self.ask([
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
            {"jsonrpc": "2.0", "id": 3, "method": "ping"},
            {"jsonrpc": "2.0", "id": 4, "method": "nope"},
        ])
        self.assertEqual([m["id"] for m in r], [1, 2, 3, 4])
        self.assertEqual(r[0]["result"]["protocolVersion"], "2025-06-18")
        names = [t["name"] for t in r[1]["result"]["tools"]]
        self.assertIn("run_file", names)
        self.assertEqual(r[3]["error"]["code"], -32601)

    def test_unknown_protocol_version_gets_ours(self):
        r = handle({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "1999-01-01"}})
        self.assertEqual(r["result"]["protocolVersion"], "2025-11-25")

    def test_tool_errors_are_reported_not_raised(self):
        r = handle({"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": "run_file", "arguments": {"path": "/no/such/file.py", "port": "/dev/none"}}})
        self.assertTrue(r["result"]["isError"])
        self.assertIn("No such file", r["result"]["content"][0]["text"])

    def test_every_tool_has_a_schema_and_description(self):
        for t in TOOLS:
            self.assertTrue(t["description"])
            self.assertEqual(t["inputSchema"]["type"], "object")
            for req in t["inputSchema"].get("required", []):
                self.assertIn(req, t["inputSchema"]["properties"])
            for name, prop in t["inputSchema"]["properties"].items():
                self.assertTrue(prop.get("description"), "%s.%s has no description" % (t["name"], name))

    def test_a_traceback_marks_the_run_as_an_error(self):
        real = tools.tool_run_code
        try:
            for err, expected in (("Traceback...\nValueError: boom\n", True), ("", False)):
                tools.tool_run_code = lambda *a, **k: ("text", {"output": "", "error": err})
                r = handle({"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "run_code", "arguments": {"code": "x", "port": "/dev/x"}}})
                self.assertIs(r["result"]["isError"], expected)
                self.assertEqual(r["result"]["content"][0]["text"], "text")
        finally:
            tools.tool_run_code = real


class NoResetOnOpenTest(unittest.TestCase):
    def test_bridge_chips_open_with_lines_low(self):
        from mpywb import board

        self.assertTrue(board.keep_lines_low(0x1A86))   # CH340
        self.assertTrue(board.keep_lines_low(0x10C4))   # CP210x
        self.assertFalse(board.keep_lines_low(0x303A))  # Espressif native USB needs DTR
        self.assertFalse(board.keep_lines_low(None))
        os.environ["MPYWB_RESET_ON_OPEN"] = "1"
        try:
            self.assertFalse(board.keep_lines_low(0x1A86))
        finally:
            del os.environ["MPYWB_RESET_ON_OPEN"]

    def test_patch_sets_lines_before_open_and_restores(self):
        import types
        from mpywb import board

        class FakeSerial:
            is_open = False
            dtr = rts = True

        fake = types.ModuleType("serial")
        original = lambda url, *a, **k: FakeSerial()  # noqa: E731
        fake.serial_for_url = original
        saved = sys.modules.get("serial")
        sys.modules["serial"] = fake
        try:
            with board.no_reset_on_open(True):
                s = fake.serial_for_url("/dev/x", do_not_open=True)
                self.assertEqual((s.dtr, s.rts), (False, False))
            self.assertIs(fake.serial_for_url, original)
            with board.no_reset_on_open(False):
                self.assertIs(fake.serial_for_url, original)
        finally:
            if saved is not None:
                sys.modules["serial"] = saved
            else:
                del sys.modules["serial"]


class SyncTest(unittest.TestCase):
    def test_ignore_rules_like_the_extension(self):
        with tempfile.TemporaryDirectory() as d:
            os.makedirs(os.path.join(d, ".mpy-workbench"))
            with open(os.path.join(d, ".mpy-workbench", ".mpyignore"), "w") as f:
                f.write("# comment\n*.md\ndocs/\n/secret.py\n**/test_*\n")
            ign = sync.load_ignore(d)
            for rel in ("README.md", "a/b.md", "docs/x.py", "secret.py", "lib/test_a.py", ".git/config",
                        "__pycache__/x.pyc", ".mpy-workbench/config.json", ".vscode/settings.json"):
                self.assertTrue(ign(rel), rel)
            for rel in ("main.py", "lib/secret.py", "lib/util.py", "boot.py"):
                self.assertFalse(ign(rel), rel)

    def test_local_files_skip_ignored_folders(self):
        with tempfile.TemporaryDirectory() as d:
            for rel in ("main.py", "lib/util.py", ".git/HEAD", "docs/a.txt", "notes.md"):
                os.makedirs(os.path.dirname(os.path.join(d, rel)), exist_ok=True)
                open(os.path.join(d, rel), "w").close()
            with open(os.path.join(d, ".mpyignore"), "w") as f:
                f.write("docs/\n*.md\n")
            self.assertEqual(sorted(sync.local_files(d)), ["lib/util.py", "main.py"])

    def test_compare(self):
        c = sync.compare(
            {"main.py": "aa", "lib/u.py": "bb", "new.py": "cc", "x.py": "dd"},
            {"/main.py": "aa", "/lib/u.py": "zz", "/new.py": None, "/x.py": ""},
            {"/main.py": 1, "/lib/u.py": 1, "/x.py": 1, "/old.py": 1, "/boot.py": 1},
            ignored=lambda rel, is_dir=False: rel == "boot.py",
        )
        self.assertEqual(c, {"same": ["main.py"], "differs": ["lib/u.py"], "local_only": ["new.py"],
                             "board_only": ["old.py"], "unknown": ["x.py"]})

    def test_hashes_code_runs_and_parses(self):
        import hashlib
        with tempfile.TemporaryDirectory() as d:
            f = os.path.join(d, "a.py").replace(os.sep, "/")
            with open(f, "wb") as fh:
                fh.write(b"print(1)\n")
            missing = d.replace(os.sep, "/") + "/nope.py"
            r = subprocess.run([sys.executable, "-c", codegen.hashes_code([f, missing])], capture_output=True, text=True)
            got = codegen.parse_hashes(r.stdout)
            self.assertEqual(got[f], hashlib.sha256(b"print(1)\n").hexdigest())
            self.assertIsNone(got[missing])

    def test_state_code_reads_only_files_whose_size_could_match(self):
        import hashlib
        with tempfile.TemporaryDirectory() as d:
            base = d.replace(os.sep, "/")
            data = bytes(range(256)) * 40  # bigger than one read
            for name, body in (("a.py", data), ("b.py", b"12345")):
                with open(os.path.join(d, name), "wb") as fh:
                    fh.write(body)
            want = {base + "/a.py": [len(data)], base + "/b.py": [3, 4], base + "/nope.py": [1]}
            shim = ("import os\nos.ilistdir = lambda p: [(n, 0x4000 if os.path.isdir(os.path.join(p, n)) else 0x8000, 0, "
                    "os.path.getsize(os.path.join(p, n))) for n in os.listdir(p)]\n")
            r = subprocess.run([sys.executable, "-c", shim + codegen.state_code(want)], capture_output=True, text=True)
            self.assertEqual(r.stderr, "")
            got = codegen.parse_hashes(r.stdout)
            self.assertEqual(got[base + "/a.py"], hashlib.sha256(data).hexdigest())
            self.assertEqual(got[base + "/b.py"], "~5", "a different size is not hashed")
            self.assertIsNone(got[base + "/nope.py"])

    def test_parse_walk(self):
        out = "noise\r\nMPYWB_WALK D /lib\r\nMPYWB_WALK F 12 /lib/a b.py\nMPYWB_WALK F 3 /main.py\n"
        self.assertEqual(codegen.parse_walk(out), ({"/lib/a b.py": 12, "/main.py": 3}, {"/lib"}))

    def test_hook_leaves_other_projects_alone(self):
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "main.py"), "w").close()
            old = os.environ.get("CLAUDE_PROJECT_DIR")
            os.environ["CLAUDE_PROJECT_DIR"] = d
            try:
                self.assertIsNone(tools.hook_upload({"tool_input": {"file_path": os.path.join(d, "main.py")}}))
                self.assertIsNone(tools.hook_upload({"tool_input": {}}))
            finally:
                if old is None:
                    del os.environ["CLAUDE_PROJECT_DIR"]
                else:
                    os.environ["CLAUDE_PROJECT_DIR"] = old

    def test_hook_cli_prints_nothing_for_other_projects(self):
        with tempfile.TemporaryDirectory() as d:
            env = dict(os.environ, CLAUDE_PROJECT_DIR=d)
            ev = json.dumps({"tool_input": {"file_path": os.path.join(d, "x.py")}})
            r = subprocess.run([sys.executable, os.path.join(ROOT, "bin", "mpywb"), "hook-upload"], input=ev,
                               capture_output=True, text=True, env=env)
            self.assertEqual((r.returncode, r.stdout), (0, ""))


class SharedLinkTest(unittest.TestCase):
    """The plugin talking to a stand-in for VS Code's shared board link."""

    def test_link_file_matches_the_extension(self):
        import ast
        from mpywb import linkclient

        src = open(os.path.join(os.path.dirname(ROOT), "python", "mpywb_link.py"), encoding="utf-8").read()
        funcs = [n for n in ast.parse(src).body if isinstance(n, ast.FunctionDef) and n.name in ("links_dir", "link_file")]
        ns = {"os": os, "re": __import__("re"), "hashlib": __import__("hashlib")}
        exec(compile(ast.Module(body=funcs, type_ignores=[]), "mpywb_link.py", "exec"), ns)
        for port in ("/dev/cu.usbmodem101", "COM3", "/dev/ttyUSB0", "socket://x:1"):
            self.assertEqual(ns["link_file"](port), linkclient.link_file(port))

    def test_tools_use_the_link_when_vscode_holds_the_port(self):
        import base64
        import socket
        import threading
        from mpywb import linkclient

        seen = []
        srv = socket.socket()
        srv.bind(("127.0.0.1", 0))
        srv.listen(8)

        def serve():
            while True:
                try:
                    conn, _ = srv.accept()
                except OSError:
                    return
                line = conn.makefile("rb").readline()
                if not line.strip():  # find_link() only checks that it can connect
                    conn.close()
                    continue
                req = json.loads(line)
                seen.append(req)
                if req.get("token") != "t0k":
                    conn.sendall(b'{"rc": 1, "stderr": "bad token"}\n')
                elif req["op"] == "run":
                    out = base64.b64encode(b"hello\r\n").decode()
                    conn.sendall((json.dumps({"ev": "out", "data": out}) + "\n").encode())
                    conn.sendall(b'{"id": "s1", "rc": 0, "err": ""}\n')
                else:
                    conn.sendall(b'{"rc": 0, "mode": "idle", "stdout": ""}\n')
                conn.close()

        threading.Thread(target=serve, daemon=True).start()
        with tempfile.TemporaryDirectory() as home:
            old = {k: os.environ.get(k) for k in ("HOME", "USERPROFILE")}
            os.environ["HOME"] = os.environ["USERPROFILE"] = home
            try:
                path = linkclient.link_file("/dev/fake0")
                os.makedirs(os.path.dirname(path))
                with open(path, "w") as fh:
                    json.dump({"port": "/dev/fake0", "pid": os.getpid(), "tcp_port": srv.getsockname()[1], "token": "t0k"}, fh)
                info = linkclient.find_link("/dev/fake0")
                self.assertIsNotNone(info)
                with tools.open_board("/dev/fake0") as b:  # closing releases the port lock (Windows can't delete it open)
                    self.assertIsInstance(b, linkclient.LinkBoard)
                from mpywb import portlock
                self.assertNotIn("/dev/fake0", portlock._held, "leaving the with block releases the lock")
                text, r = tools.tool_run_code("print('hello')", port="/dev/fake0")
                self.assertEqual(r["output"], "hello\n")
                self.assertIn("Finished.", text)
                self.assertEqual([q["op"] for q in seen], ["run"])
                self.assertIsNone(linkclient.find_link("/dev/other"))
            finally:
                srv.close()
                for k, v in old.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v


class _Env:
    """Sets environment variables for a test and puts the old values back."""

    def __init__(self, **values):
        self.values = values

    def __enter__(self):
        self.old = {k: os.environ.get(k) for k in self.values}
        os.environ.update(self.values)

    def __exit__(self, *exc):
        for k, v in self.old.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def _read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


class _FakeSerial:
    def __init__(self, chunks, fail_at_end=False):
        self.chunks = list(chunks)
        self.fail_at_end = fail_at_end

    @property
    def in_waiting(self):
        if not self.chunks:
            if self.fail_at_end:
                raise OSError("device disconnected")
            return 0
        return len(self.chunks[0])

    def read(self, n):
        return self.chunks.pop(0)


class LiveOutputTest(unittest.TestCase):
    """A program left running keeps writing its output to .mpy-workbench/output.log."""

    def setUp(self):
        from mpywb import follow

        self.follow = follow
        self.tmp = tempfile.TemporaryDirectory()
        self.home = os.path.join(self.tmp.name, "home")
        self.project = os.path.join(self.tmp.name, "proj")
        os.makedirs(self.home)
        os.makedirs(self.project)
        self.env = _Env(HOME=self.home, USERPROFILE=self.home, CLAUDE_PROJECT_DIR=self.project, MPYWB_USE_LINK="0")
        self.env.__enter__()

    def tearDown(self):
        self.env.__exit__()
        self.tmp.cleanup()

    def test_log_writer_joins_lines_and_characters_split_across_reads(self):
        out = []
        w = self.follow.LogWriter(out.append)
        for chunk in (b"temp 21.5\r", b"\nhumedad 40 \xc2", b"\xb0C\r\n"):
            self.assertFalse(w.feed(chunk))
        self.assertEqual("".join(out), "temp 21.5\nhumedad 40 \u00b0C\n")

    def test_log_writer_shows_the_traceback_and_the_end(self):
        out = []
        w = self.follow.LogWriter(out.append)
        tb = b'Traceback (most recent call last):\r\n  File "<stdin>", line 7, in <module>\r\n  File "main.py", line 3\r\nValueError: boom\r\n'
        self.assertTrue(w.feed(b"ok\r\n\x04" + tb + b"\x04>"))
        text = "".join(out)
        self.assertIn("ok\n--- error ---\n", text)
        self.assertIn("ValueError: boom", text)
        self.assertNotIn("<stdin>", text)
        self.assertTrue(text.endswith("--- program ended ---\n"))

    def test_pump_stops_when_the_program_ends_or_the_board_goes_away(self):
        out = []
        self.assertEqual(self.follow.pump(_FakeSerial([b"a\r\n", b"\x04\x04>"]), out.append, idle=0), "ended")
        self.assertEqual("".join(out), "a\n--- program ended ---\n")
        self.assertEqual(self.follow.pump(_FakeSerial([b"x"], fail_at_end=True), out.append, idle=0), "gone")
        self.assertEqual(self.follow.pump(_FakeSerial([]), out.append, keep_going=lambda: False), "asked")

    def _fake_follower(self, port, log):
        """A process standing in for a follower, registered in the state file."""
        p = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        self.addCleanup(lambda: (p.poll() is None and p.kill(), p.wait()))
        self.follow._procs[p.pid] = p
        os.makedirs(self.follow.state_dir(), exist_ok=True)
        with open(self.follow.state_file(port), "w") as f:
            json.dump({"pid": p.pid, "port": port, "log": log}, f)
        return p

    def test_any_command_on_the_board_stops_the_follower_first(self):
        log = self.follow.log_path(self.project)
        os.makedirs(os.path.dirname(log))
        open(log, "w").close()
        p = self._fake_follower("/dev/fake1", log)
        self.assertIsNotNone(self.follow.running("/dev/fake1"))
        self.assertIsNone(self.follow.running("/dev/other"))
        with self.assertRaises(Exception):
            tools.open_board("/dev/fake1")  # no such port; what matters is what happened before
        self.assertIsNotNone(p.poll(), "the follower should have been stopped")
        self.assertFalse(os.path.exists(self.follow.state_file("/dev/fake1")))
        self.assertIn("stopped following", _read(log))
        self.assertFalse(self.follow.stop("/dev/fake1"))

    def test_read_output_reads_the_log_instead_of_the_port(self):
        log = self.follow.log_path(self.project)
        os.makedirs(os.path.dirname(log))
        with open(log, "w") as f:
            f.write("=== header ===\nshown by run_file\n")
        self.follow._read_from[log] = os.path.getsize(log)
        self._fake_follower("/dev/fake2", log)
        with open(log, "a") as f:
            f.write("sensor 1: 20\nsensor 2: 21\n")
        text = tools.tool_read_output("/dev/fake2", 0)
        self.assertIn("sensor 1: 20\nsensor 2: 21", text)
        self.assertNotIn("shown by run_file", text)
        self.assertIn(self.follow.watch_command(log), text)
        self.assertIn("(nothing new)", tools.tool_read_output("/dev/fake2", 0))

    def test_run_file_left_running_starts_the_live_log(self):
        main = os.path.join(self.project, "sim.py")
        with open(main, "w") as f:
            f.write("while True: pass\n")
        started = []

        class FakeBoard:
            t = type("T", (), {"serial": _FakeSerial([])})()

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                pass

            def stop(self):
                pass

            def walk(self, root):
                return {}, set()

            def hashes(self, paths):
                return {}

            def state(self, want, walk_root=None):
                return {}, set(), {}

            def put(self, local, dev, board_sha=False):
                return "unchanged"

            def run(self, code, timeout, stop_at_timeout):
                return {"output": "sensor 1: 20\n", "error": "", "finished": False, "still_running": True, "stopped": False}

        real_open, real_start = tools.open_board, self.follow.start
        tools.open_board = lambda port, *a: FakeBoard()
        self.follow.start = lambda port, project, header, first: started.append((port, project, first)) or self.follow.log_path(project)
        try:
            text, r = tools.tool_run_file("sim.py", "/dev/fake3", 1)
        finally:
            tools.open_board, self.follow.start = real_open, real_start
        self.assertEqual(started, [("/dev/fake3", self.project, "sensor 1: 20\n")])
        self.assertIn(os.path.join(".mpy-workbench", "output.log"), text)
        self.assertIn(self.follow.watch_command(self.follow.log_path(self.project)), text)
        self.assertIn("mpremote", text)  # told not to use it

    def test_a_program_ending_during_the_hand_over_is_reported_as_finished(self):
        log = self.follow.log_path(self.project)
        os.makedirs(os.path.dirname(log))
        open(log, "w").close()
        p = self._fake_follower("/dev/fake4", log)
        ser = _FakeSerial([b"last\r\n\x04Traceback (most recent call last):\r\nOSError: 5\r\n\x04>"])
        out, err = self.follow.hand_over(ser, "/dev/fake4", log)
        self.assertEqual(out, "last\n")
        self.assertIn("OSError: 5", err)
        self.assertIsNotNone(p.poll(), "nothing left to follow: the follower is stopped")
        self.assertEqual(_read(log), "last\n--- error ---\nTraceback (most recent call last):\nOSError: 5\n--- program ended ---\n")

    def test_the_log_alone_does_not_turn_on_auto_upload(self):
        os.makedirs(os.path.join(self.project, ".mpy-workbench"))
        for name in ("output.log", ".gitignore"):
            open(os.path.join(self.project, ".mpy-workbench", name), "w").close()
        self.assertFalse(tools._is_board_project(self.project))
        open(os.path.join(self.project, ".mpy-workbench", ".mpyignore"), "w").close()
        self.assertTrue(tools._is_board_project(self.project))

    def test_tool_descriptions_point_to_the_live_log(self):
        d = {t["name"]: t["description"] for t in TOOLS}
        self.assertIn("output.log", d["run_file"])
        self.assertIn("mpremote", d["run_file"])
        self.assertIn("output.log", d["read_output"])
        r = handle({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}})
        self.assertIn("output.log", r["result"]["instructions"])

    @unittest.skipIf(os.name == "nt", "uses a pseudo-terminal as the board's serial port")
    def test_follower_process_end_to_end(self):
        """The real background process, on a pseudo-terminal standing in for the board."""
        import pty
        import time
        from mpywb import deps

        try:
            deps.ensure(log=lambda m: None)
            import mpremote.transport_serial  # noqa: F401
        except Exception as e:
            self.skipTest("mpremote not available: %s" % e)
        master, slave = pty.openpty()
        self.addCleanup(os.close, master)
        self.addCleanup(os.close, slave)
        port = os.ttyname(slave)
        log = self.follow.start(port, self.project, "sim.py on test", "first line\n")
        self.assertEqual(log, self.follow.log_path(self.project))
        self.assertTrue(os.path.isfile(os.path.join(self.project, ".mpy-workbench", ".gitignore")))

        def wait_for(cond, what, secs=20):
            end = time.monotonic() + secs
            while time.monotonic() < end:
                if cond():
                    return
                time.sleep(0.05)
            self.fail("timed out waiting for %s; log:\n%s" % (what, _read(log)))

        self.assertIsNotNone(self.follow.running(port))
        wait_for(lambda: (self.follow.running(port) or {}).get("listening"), "the follower to open the port")
        os.write(master, b"tick 1\r\ntick 2\r\n")
        wait_for(lambda: "tick 2\n" in _read(log), "the output")
        got = self.follow.read_new(port, 0)
        self.assertEqual(got[0], "tick 1\ntick 2\n")
        os.write(master, b"bye\r\n\x04\x04>")
        wait_for(lambda: self.follow.running(port) is None, "the follower to end")
        text = _read(log)
        self.assertTrue(text.startswith("=== sim.py on test ===\nfirst line\ntick 1\n"), text)
        self.assertTrue(text.endswith("bye\n--- program ended ---\n"), text)


class _MemBoard:
    """A board whose files live in a dict, for the tools that upload."""

    def __init__(self, files=None):
        import hashlib

        self._sha = lambda data: hashlib.sha256(data).hexdigest()
        self.files = dict(files or {})
        self.written = []
        self.ran = []
        self.closed = 0
        self.t = type("T", (), {"serial": _FakeSerial([])})()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def close(self):
        self.closed += 1

    def stop(self):
        pass

    def walk(self, root):
        return {p: len(d) for p, d in self.files.items()}, set()

    def hashes(self, paths):
        return {p: (self._sha(self.files[p]) if p in self.files else None) for p in paths}

    def put(self, local, dev, board_sha=False):
        with open(local, "rb") as f:
            data = f.read()
        if self.files.get(dev) == data:
            return "unchanged"
        self.files[dev] = data
        self.written.append(dev)
        return "uploaded"

    def read_bytes(self, path):
        return self.files[path]

    def state(self, want, walk_root=None):
        hashes = {}
        for p, sizes in want.items():
            if p in self.files:
                d = self.files[p]
                hashes[p] = self._sha(d) if len(d) in sizes else "~%d" % len(d)
        files = {p: len(d) for p, d in self.files.items()} if walk_root is not None else {}
        return files, set(), hashes

    def run(self, code, timeout, stop_at_timeout):
        self.ran.append(code)
        return {"output": "ok\n", "error": "", "finished": True, "still_running": False, "stopped": False}


class RunFileUploadsAndChecksTest(unittest.TestCase):
    """run_file brings every changed project file over, after a syntax check."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = os.path.join(self.tmp.name, "home")
        self.project = os.path.join(self.tmp.name, "proj")
        os.makedirs(self.home)
        os.makedirs(os.path.join(self.project, "lib", "sim"))
        self.env = _Env(HOME=self.home, USERPROFILE=self.home, CLAUDE_PROJECT_DIR=self.project, MPYWB_USE_LINK="0",
                        MPYWB_SYNTAX_CHECK="1")
        self.env.__enter__()
        self.write("app.py", "from lib import sensores\nprint(sensores.leer())\n")
        self.write("lib/sensores.py", "def leer():\n    return 2\n")
        self.write("lib/sim/uart.py", "x = 1\n")
        self.board = _MemBoard({
            "/app.py": b"from lib import sensores\nprint(sensores.leer())\n",
            "/lib/sensores.py": b"def leer():\n    return 1\n",  # stale
            "/lib/sim/uart.py": b"x = 1\n",
            "/viejo.py": b"# only on the board\n",
        })
        self.real_board = tools.Board
        tools.Board = lambda port, *a, **k: self.board

    def tearDown(self):
        tools.Board = self.real_board
        self.env.__exit__()
        self.tmp.cleanup()

    def write(self, rel, text):
        # newline="": the same bytes on every OS (text mode would write \r\n on Windows,
        # which really differs from the board copies below, so run_file would rightly upload them)
        with open(os.path.join(self.project, rel), "w", encoding="utf-8", newline="") as f:
            f.write(text)

    def test_a_changed_imported_module_is_uploaded_before_running(self):
        text, r = tools.tool_run_file("app.py", "/dev/fake9", 1)
        self.assertEqual(self.board.written, ["/lib/sensores.py"])
        self.assertEqual(self.board.files["/lib/sensores.py"], b"def leer():\n    return 2\n")
        self.assertIn("uploaded first: /lib/sensores.py", text)
        self.assertIn("/viejo.py", self.board.files, "run_file never deletes")
        self.assertEqual(len(self.board.ran), 1)
        self.assertIn("'/lib/sensores.py'", self.board.ran[0], "modules imported by an earlier run are forgotten")
        self.assertEqual(self.board.closed, 1)

    def test_new_files_are_uploaded_and_the_run_file_too(self):
        self.write("lib/sim/i2c.py", "y = 2\n")
        self.write("app.py", "print('v2')\n")
        text, r = tools.tool_run_file("app.py", "/dev/fake9", 1)
        self.assertEqual(sorted(self.board.written), ["/app.py", "/lib/sensores.py", "/lib/sim/i2c.py"])
        self.assertIn("/app.py", text)

    def test_nothing_changed_uploads_nothing(self):
        self.write("lib/sensores.py", "def leer():\n    return 1\n")
        text, r = tools.tool_run_file("app.py", "/dev/fake9", 1)
        self.assertEqual(self.board.written, [])
        self.assertIn("all 3 project files were already up to date", text)

    def test_a_syntax_error_uploads_and_runs_nothing(self):
        self.write("lib/sim/uart.py", "def leer(:\n    return 1\n")
        with self.assertRaises(tools.BoardError) as cm:
            tools.tool_run_file("app.py", "/dev/fake9", 1)
        msg = str(cm.exception)
        self.assertIn("lib/sim/uart.py, line 1", msg)
        self.assertIn("nothing was uploaded", msg)
        self.assertEqual(self.board.written, [])
        self.assertEqual(self.board.ran, [])
        self.assertEqual(self.board.closed, 1)

    def test_upload_and_sync_refuse_a_syntax_error(self):
        self.write("lib/sim/uart.py", "if True\n    pass\n")
        with self.assertRaises(tools.BoardError) as cm:
            tools.tool_upload("lib", "/dev/fake9")
        self.assertIn("lib/sim/uart.py, line 1", str(cm.exception))
        with self.assertRaises(tools.BoardError):
            tools.tool_sync("/dev/fake9")
        self.assertIn("Syntax errors", tools.tool_sync("/dev/fake9", dry_run=True))
        self.assertEqual(self.board.written, [])

    def test_the_hook_does_not_upload_a_syntax_error(self):
        os.makedirs(os.path.join(self.project, ".mpy-workbench"))
        open(os.path.join(self.project, ".mpy-workbench", ".mpyignore"), "w").close()
        self.write("lib/sensores.py", "def leer()\n")
        with _Env(MPYWB_PORT="/dev/fake9"):
            note = tools.hook_upload({"tool_input": {"file_path": os.path.join(self.project, "lib", "sensores.py")}})
        self.assertIn("NOT uploaded", note)
        self.assertIn("lib/sensores.py, line 1", note)
        self.assertEqual(self.board.written, [])

    def test_the_check_can_be_turned_off(self):
        self.write("lib/sim/uart.py", "def leer(:\n")
        with _Env(MPYWB_SYNTAX_CHECK="0"):
            tools.tool_run_file("app.py", "/dev/fake9", 1)
        self.assertIn("/lib/sim/uart.py", self.board.written)


class SyntaxCheckTest(unittest.TestCase):
    def check(self, src):
        with tempfile.TemporaryDirectory() as d:
            f = os.path.join(d, "m.py")
            with open(f, "w", encoding="utf-8") as fh:
                fh.write(src)
            with _Env(MPYWB_SYNTAX_CHECK="1"):
                return tools.check_syntax({"m.py": f})

    def test_micropython_code_passes(self):
        src = (
            "import micropython\nfrom micropython import const\n"
            "_LED = const(2)\n"
            "@micropython.native\ndef fast(n):\n    return n * 2\n"
            "@micropython.viper\ndef sum8(buf, n: int) -> int:\n    p = ptr8(buf)\n    s = 0\n"
            "    for i in range(n):\n        s += p[i]\n    p[0] = 1\n    return s\n"
            "@micropython.asm_thumb\ndef asm(r0):\n    label(loop)\n    add(r0, r0, 1)\n    b(loop)\n"
            "import re\nPAT = re.compile('\\d+')\n"  # invalid escape: only a warning in CPython
            "async def task():\n    await uasyncio.sleep_ms(10)\n"
            "print(f'{_LED:>4}')\n"
        )
        self.assertEqual(self.check(src), ([], []))

    def test_errors_name_file_line_and_point_at_it(self):
        errors, notes = self.check("x = 1\nprint('a'\ny = 2\n")
        self.assertEqual(len(errors), 1)
        self.assertTrue(errors[0].startswith("m.py, line "), errors[0])
        self.assertIn("^", errors[0])

    def test_mixed_tabs_are_only_a_warning(self):
        errors, notes = self.check("if True:\n        a = 1\n\tb = 2\n")
        self.assertEqual(errors, [])
        self.assertEqual(len(notes), 1)
        self.assertIn("m.py, line 3", notes[0])

    def test_other_files_are_not_compiled(self):
        with tempfile.TemporaryDirectory() as d:
            f = os.path.join(d, "data.json")
            with open(f, "w") as fh:
                fh.write("{not python")
            self.assertEqual(tools.check_syntax({"data.json": f}), ([], []))


class PortErrorTest(unittest.TestCase):
    def setUp(self):
        from mpywb import board

        self.board = board
        self.saved = (board.list_ports, board.port_holders)

    def tearDown(self):
        self.board.list_ports, self.board.port_holders = self.saved

    def test_a_port_that_does_not_exist_is_not_found(self):
        self.board.list_ports = lambda: [{"port": "/dev/cu.usbmodem101"}, {"port": "/dev/cu.Bluetooth-Incoming-Port"}]
        port = "/dev/cu.usbmodem999" if os.name != "nt" else "COM99"
        msg = self.board._port_error(port, Exception("failed to access " + port))
        self.assertIn("not found", msg)
        self.assertIn("/dev/cu.usbmodem101", msg)
        self.assertNotIn("in use", msg)
        self.board.list_ports = lambda: []
        self.assertIn("No serial ports at all", self.board._port_error(port, Exception("failed to access " + port)))

    @unittest.skipIf(os.name == "nt", "lsof is for macOS and Linux")
    def test_a_busy_port_names_who_holds_it(self):
        with tempfile.NamedTemporaryFile() as f:  # exists, like a real port
            self.board.port_holders = lambda port: [(4242, "/usr/bin/python3 /x/bin/mpywb mcp")]
            msg = self.board._port_error(f.name, Exception("failed to access " + f.name))
            self.assertIn("in use by MPY Workbench in another Claude Code session (pid 4242", msg)
            self.board.port_holders = lambda port: [(7, "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/x")]
            self.assertIn("VS Code (pid 7)", self.board._port_error(f.name, Exception("failed to access")))
            self.board.port_holders = lambda port: []
            self.assertIn("in use by another program", self.board._port_error(f.name, Exception("failed to access")))

    @unittest.skipIf(os.name == "nt", "lsof is for macOS and Linux")
    def test_port_holders_finds_a_real_process(self):
        import shutil
        import time

        if not shutil.which("lsof"):
            self.skipTest("no lsof")
        with tempfile.NamedTemporaryFile() as f:
            p = subprocess.Popen([sys.executable, "-c", "import sys,time; f=open(sys.argv[1]); time.sleep(30)", f.name])
            try:
                for _ in range(100):
                    found = self.saved[1](f.name)
                    if found:
                        break
                    time.sleep(0.05)
                self.assertEqual([pid for pid, _ in found], [p.pid])
            finally:
                p.kill()
                p.wait()

    def test_follower_retries_stay_cheap(self):
        self.board.port_holders = lambda port: self.fail("no lsof while retrying")
        self.assertTrue(self.board._port_error("/dev/x", Exception("failed to access /dev/x"), diagnose=False).startswith("Could not open"))


class PortLockTest(unittest.TestCase):
    """Two sessions on one board: the second waits, then says who has it."""

    def setUp(self):
        from mpywb import portlock

        self.portlock = portlock
        self.tmp = tempfile.TemporaryDirectory()
        self.env = _Env(HOME=self.tmp.name, USERPROFILE=self.tmp.name, MPYWB_USE_LINK="0")
        self.env.__enter__()

    def tearDown(self):
        self.env.__exit__()
        self.tmp.cleanup()

    def _other_session(self, port):
        code = ("import sys, time; sys.path.insert(0, %r); from mpywb import portlock; portlock.task = 'the run_file tool'; "
                "portlock.acquire(%r); print('held', flush=True); time.sleep(30)" % (ROOT, port))
        p = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, text=True,
                             env=dict(os.environ))
        self.addCleanup(lambda: (p.poll() is None and p.kill(), p.wait()))
        self.assertEqual(p.stdout.readline().strip(), "held")
        return p

    def test_a_second_session_waits_then_names_the_first(self):
        import time

        p = self._other_session("/dev/fakeL")
        t0 = time.monotonic()
        with self.assertRaises(tools.BoardError) as cm:
            self.portlock.acquire("/dev/fakeL", wait=0.3)
        self.assertGreaterEqual(time.monotonic() - t0, 0.3)
        msg = str(cm.exception)
        self.assertIn("busy", msg)
        self.assertIn("process %d" % p.pid, msg)
        self.assertIn("run_file", msg)
        self.portlock.acquire("/dev/otherL", wait=0)  # other ports are free
        self.portlock.release("/dev/otherL")
        p.kill()
        p.wait()
        self.portlock.acquire("/dev/fakeL", wait=2)  # the OS freed it with the process
        self.portlock.release("/dev/fakeL")

    def test_open_board_holds_the_lock_until_closed(self):
        real = tools.Board
        tools.Board = lambda port, *a, **k: _MemBoard()
        try:
            with tools.open_board("/dev/fakeM") as b:
                self.assertIn("/dev/fakeM", self.portlock._held)
                with tools.open_board("/dev/fakeM"):  # same process: no deadlock
                    pass
                self.assertIn("/dev/fakeM", self.portlock._held)
            self.assertNotIn("/dev/fakeM", self.portlock._held)
            tools.Board = lambda port, *a, **k: (_ for _ in ()).throw(tools.BoardError("nope"))
            with self.assertRaises(tools.BoardError):
                tools.open_board("/dev/fakeM")
            self.assertNotIn("/dev/fakeM", self.portlock._held, "released when opening fails")
        finally:
            tools.Board = real


class OutOfDateTest(unittest.TestCase):
    """diff says which side changed since the board and the project last matched."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.project = os.path.join(self.tmp.name, "proj")
        os.makedirs(self.project)
        self.env = _Env(HOME=self.tmp.name, USERPROFILE=self.tmp.name, CLAUDE_PROJECT_DIR=self.project,
                        MPYWB_USE_LINK="0", MPYWB_SYNTAX_CHECK="0")
        self.env.__enter__()
        self.board = _MemBoard()
        self.real_board = tools.Board
        tools.Board = lambda port, *a, **k: self.board

    def tearDown(self):
        tools.Board = self.real_board
        self.env.__exit__()
        self.tmp.cleanup()

    def write(self, rel, data):
        with open(os.path.join(self.project, rel), "wb") as f:
            f.write(data)

    def line(self, text, name):
        return [l for l in text.splitlines() if " %s " % name in l + " "][0]

    def test_each_file_says_which_side_changed(self):
        for name in "abcde":
            self.write(name + ".py", b"v1")
        self.write("x.py", b"same")
        self.board.files["/x.py"] = b"other"  # differed before any sync: no record
        self.assertIn("no earlier sync", self.line(tools.tool_diff(port="/dev/fakeD"), "x.py"))
        tools.tool_sync("/dev/fakeD")  # everything matches now and is remembered
        self.write("a.py", b"v2")                      # changed in the project
        self.board.files["/b.py"] = b"board edit"      # changed on the board
        self.write("c.py", b"v2")
        self.board.files["/c.py"] = b"board edit"      # both
        del self.board.files["/d.py"]                  # deleted on the board
        os.remove(os.path.join(self.project, "e.py"))  # deleted in the project
        self.board.files["/log.csv"] = b"1,2"          # made on the board
        self.write("new.py", b"n")                     # made in the project
        text = tools.tool_diff(port="/dev/fakeD")
        self.assertIn("board copy is out of date", self.line(text, "a.py"))
        self.assertIn("project copy is out of date", self.line(text, "b.py"))
        self.assertIn("both sides", self.line(text, "c.py"))
        self.assertIn("deleted there", self.line(text, "d.py"))
        self.assertIn("deleted from the project", self.line(text, "e.py"))
        self.assertEqual(self.line(text, "log.csv").strip(), "↓  log.csv  — only on the board")
        self.assertIn("(new)", self.line(text, "new.py"))
        self.assertNotIn("x.py", text, "x.py matches since the sync")
        out = tools.tool_sync("/dev/fakeD")
        self.assertIn("/b.py  (replaced changes made on the board)", out)
        self.assertNotIn("a.py  (replaced", out)
        self.assertIn("already matches", tools.tool_sync("/dev/fakeD"))

    def test_unchanged_sizes_are_not_read_unless_exact(self):
        self.write("cfg.py", b"A=1")
        tools.tool_sync("/dev/fakeD")
        asked = []
        real = self.board.state
        self.board.state = lambda want, walk_root=None: asked.append(want) or real(want, walk_root)
        self.board.files["/cfg.py"] = b"A=2"  # same size, edited on the board
        self.assertIn("0 different", tools.tool_diff(port="/dev/fakeD"))
        self.assertEqual(asked[-1], {"/cfg.py": []}, "nothing read from the board")
        self.assertIn("project copy is out of date", tools.tool_diff(port="/dev/fakeD", exact=True))
        self.assertIn("replaced changes made on the board", tools.tool_sync("/dev/fakeD"), "sync always reads")

    def test_a_download_counts_as_a_sync(self):
        self.board.files["/cfg.py"] = b"x=1"
        tools.tool_download("/cfg.py", port="/dev/fakeD")
        self.board.files["/cfg.py"] = b"x=22"
        self.assertIn("project copy is out of date", tools.tool_diff(port="/dev/fakeD"))

    def test_run_file_warns_when_it_replaces_a_board_edit(self):
        self.write("main.py", b"import lib\n")
        self.write("lib.py", b"A=1\n")
        tools.tool_sync("/dev/fakeD")
        self.board.files["/lib.py"] = b"A=22\n"
        text, r = tools.tool_run_file("main.py", "/dev/fakeD", 1)
        self.assertIn("/lib.py had been changed on the board", text)

    def test_a_broken_record_is_ignored(self):
        os.makedirs(os.path.join(self.project, ".mpy-workbench"))
        with open(os.path.join(self.project, ".mpy-workbench", "synced.json"), "w") as f:
            f.write("{not json")
        self.write("a.py", b"1")
        self.board.files["/a.py"] = b"2"
        self.assertIn("no earlier sync", tools.tool_diff(port="/dev/fakeD"))


class _FsBoard(_MemBoard):
    """_MemBoard whose exec_quiet runs the helper code with this computer's Python
    in a folder standing for the board's root."""

    def __init__(self, root, files=None):
        super().__init__(files)
        self.root = root
        self.mip = []
        self.resets = 0

    def exec_quiet(self, code):
        code = code.replace("_p = '/", "_p = '" + self.root.replace(os.sep, "/") + "/")
        code = code.replace("['/main.py']", "['main.py']")  # relative to the board root (cwd)
        r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, cwd=self.root)
        if r.returncode:
            raise tools.BoardError(r.stderr)
        return r.stdout.replace("MPYWB_BOOT:main.py:-", "MPYWB_BOOT:/main.py:-").replace(
            "MPYWB_BOOT:main.py:main", "MPYWB_BOOT:/main.py:/main")

    def read_bytes(self, path):
        if path not in self.files:
            raise tools.BoardError("No such file or folder on the board: %s" % path)
        return self.files[path]

    def mip_install(self, packages, target, index, mpy):
        self.mip.append((list(packages), target, index, mpy))
        return "Installing: /lib/%s.mpy\nDone" % packages[0]


class NewToolsTest(unittest.TestCase):
    """install_package, delete_file, download_file, rescue_board."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.project = os.path.join(self.tmp.name, "proj")
        self.root = os.path.join(self.tmp.name, "board")
        os.makedirs(self.project)
        os.makedirs(os.path.join(self.root, "data", "old"))
        for rel, text in (("data/a.csv", "1"), ("data/old/b.csv", "2"), ("main.py", "while True: pass")):
            with open(os.path.join(self.root, rel), "w") as f:
                f.write(text)
        self.env = _Env(HOME=self.tmp.name, USERPROFILE=self.tmp.name, CLAUDE_PROJECT_DIR=self.project, MPYWB_USE_LINK="0")
        self.env.__enter__()
        self.board = _FsBoard(self.root, {"/data/log.csv": b"t,v\n1,2\n", "/img.bin": bytes(range(256))})
        self.real_board = tools.Board
        tools.Board = lambda port, *a, **k: self.board

    def tearDown(self):
        tools.Board = self.real_board
        self.env.__exit__()
        self.tmp.cleanup()

    def test_delete_refuses_a_full_folder_unless_recursive(self):
        with self.assertRaises(tools.BoardError) as e:
            tools.tool_delete("/data", "/dev/fakeN")
        self.assertIn("recursive=true", str(e.exception))
        self.assertTrue(os.path.isdir(os.path.join(self.root, "data")))
        text = tools.tool_delete("data", "/dev/fakeN", recursive=True)
        self.assertIn("2 files, 2 folders", text)
        self.assertFalse(os.path.exists(os.path.join(self.root, "data")))
        with self.assertRaises(tools.BoardError):
            tools.tool_delete("/nope.py", "/dev/fakeN")
        with self.assertRaises(tools.BoardError):
            tools.tool_delete("/", "/dev/fakeN", recursive=True)

    def test_download_keeps_the_board_path_and_never_clobbers(self):
        text = tools.tool_download("/data/log.csv", port="/dev/fakeN")
        dest = os.path.join(self.project, "data", "log.csv")
        self.assertIn("data/log.csv", text)
        with open(dest, "rb") as f:
            self.assertEqual(f.read(), b"t,v\n1,2\n")
        self.assertIn("already in the project", tools.tool_download("/data/log.csv", port="/dev/fakeN"))
        with open(dest, "wb") as f:
            f.write(b"mine")
        with self.assertRaises(tools.BoardError):
            tools.tool_download("/data/log.csv", port="/dev/fakeN")
        tools.tool_download("/data/log.csv", port="/dev/fakeN", overwrite=True)
        with open(dest, "rb") as f:
            self.assertEqual(f.read(), b"t,v\n1,2\n")
        tools.tool_download("/img.bin", "assets", "/dev/fakeN")  # binary, into a new path
        with open(os.path.join(self.project, "assets"), "rb") as f:
            self.assertEqual(f.read(), bytes(range(256)))

    def test_install_passes_the_packages_to_mip(self):
        text = tools.tool_install(["ssd1306", " "], "/dev/fakeN")
        self.assertEqual(self.board.mip, [(["ssd1306"], None, None, True)])
        self.assertIn("Installing: /lib/ssd1306.mpy", text)
        with self.assertRaises(tools.BoardError):
            tools.tool_install([], "/dev/fakeN")

    def test_rescue_renames_main_once_the_board_answers(self):
        text = tools.tool_rescue("/dev/fakeN")
        self.assertIn("/main.py.disabled", text)
        self.assertTrue(os.path.isfile(os.path.join(self.root, "main.py.disabled")))
        self.assertIn("no /main.py", tools.tool_rescue("/dev/fakeN"))

    def test_rescue_waits_for_the_board_when_ctrl_c_does_not_work(self):
        calls = []
        real_catch = tools.catch_repl
        board = self.board

        def opener(port, *a, **k):
            calls.append("open")
            if len(calls) == 1:
                raise tools.BoardError("The board on %s does not answer" % port)
            return board

        tools.Board = opener
        tools.catch_repl = lambda port, wait: calls.append(("catch", wait)) or True
        try:
            text = tools.tool_rescue("/dev/fakeN", wait=5)
        finally:
            tools.catch_repl = real_catch
        self.assertIn(("catch", 5), calls)
        self.assertIn("caught it with Ctrl-C as it started", text)
        tools.Board = lambda port, *a, **k: (_ for _ in ()).throw(tools.BoardError("does not answer"))
        tools.catch_repl = lambda port, wait: False
        try:
            with self.assertRaises(tools.BoardError) as e:
                tools.tool_rescue("/dev/fakeN", wait=1)
        finally:
            tools.catch_repl = real_catch
        self.assertIn("reset button", str(e.exception))

    def test_codegen_disable_main_numbers_the_backup(self):
        open(os.path.join(self.root, "main.py.disabled"), "w").close()
        code = codegen.disable_main_code(["main.py", "boot.py"]).replace("'/main.py'", "'main.py'").replace("'/boot.py'", "'boot.py'")
        got = codegen.parse_disable_main(self.board.exec_quiet(code))
        self.assertEqual(got, {"/main.py": "/main.py.disabled2", "boot.py": None})

    def test_new_tools_are_listed(self):
        names = {t["name"] for t in TOOLS}
        self.assertTrue({"install_package", "delete_file", "download_file", "hard_reset", "rescue_board"} <= names)


if __name__ == "__main__":
    unittest.main()
