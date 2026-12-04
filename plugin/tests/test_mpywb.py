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
                self.assertIsInstance(tools.open_board("/dev/fake0"), linkclient.LinkBoard)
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


if __name__ == "__main__":
    unittest.main()
