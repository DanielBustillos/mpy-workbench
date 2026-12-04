"""MicroPython code sent to the board, and parsing of what it prints. No serial port
or mpremote needed, so it is unit-tested."""
import re

# The runner's own frame means nothing to the user: tracebacks start at their file
STDIN_FRAME = re.compile(r'  File "<stdin>", line \d+, in <module>\r?\n')


def py_str(s):
    """A Python string literal that MicroPython reads back as `s`."""
    return repr(str(s))


def run_file_code(device_path, trace_name):
    """Runs the board copy of a file as __main__ (like Thonny): not imported, so
    `if __name__ == "__main__":` blocks run and a file named like a built-in module is
    not shadowed. Compiled under `trace_name` so tracebacks name the project file."""
    return "\n".join([
        "_s = open(%s).read()" % py_str(device_path),
        "try:",
        " _c = compile(_s, %s, 'exec')" % py_str(trace_name),
        "except NameError:",
        " _c = _s",
        "del _s",
        "exec(_c, {'__name__': '__main__'})",
    ])


def make_dirs_code(directory):
    """Creates `directory` and missing parents; existing folders are left alone."""
    return "\n".join([
        "import os",
        "_p = ''",
        "for _d in %s.strip('/').split('/'):" % py_str(directory),
        " if not _d: continue",
        " _p += '/' + _d",
        " try:",
        "  os.mkdir(_p)",
        " except OSError:",
        "  pass",
    ])


INFO_MARK = "MPYWB_INFO"


def info_code():
    return "\n".join([
        "import sys, os, gc",
        "gc.collect()",
        "try:",
        " _m = os.uname().machine",
        "except Exception:",
        " _m = sys.platform",
        "try:",
        " _s = os.statvfs('/')",
        " _fs = '%d %d' % (_s[0] * _s[2], _s[0] * _s[3])",
        "except Exception:",
        " _fs = '0 0'",
        "print(%s, sys.implementation.name, '.'.join(str(x) for x in sys.implementation.version[:3]), gc.mem_free(), _fs, _m)" % py_str(INFO_MARK),
    ])


def parse_info(out):
    for line in out.splitlines():
        if line.startswith(INFO_MARK + " "):
            # MARK implementation version mem_free fs_total fs_free machine (may have spaces)
            parts = line.split(" ", 6)
            if len(parts) == 7:
                return {
                    "implementation": parts[1],
                    "version": parts[2],
                    "free_memory_bytes": int(parts[3]),
                    "flash_total_bytes": int(parts[4]),
                    "flash_free_bytes": int(parts[5]),
                    "machine": parts[6].strip(),
                }
    raise ValueError("unexpected board answer: %r" % out[:200])


def clean_traceback(err):
    return STDIN_FRAME.sub("", err)


def split_raw_output(data):
    """Splits what the raw REPL sends after a command: stdout, \\x04, stderr, \\x04.
    Returns (stdout, stderr, complete)."""
    first = data.find(b"\x04")
    if first < 0:
        return data, b"", False
    second = data.find(b"\x04", first + 1)
    if second < 0:
        return data[:first], data[first + 1:], False
    return data[:first], data[first + 1:second], True
