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

from mpywb import codegen, tools  # noqa: E402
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


if __name__ == "__main__":
    unittest.main()
