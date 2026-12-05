"""MicroPython code sent to the board, and parsing of what it prints. No serial port
or mpremote needed, so it is unit-tested."""
import re

# The runner's own frame means nothing to the user: tracebacks start at their file
STDIN_FRAME = re.compile(r'  File "<stdin>", line \d+, in <module>\r?\n')


def py_str(s):
    """A Python string literal that MicroPython reads back as `s`."""
    return repr(str(s))


def run_file_code(device_path, trace_name, fresh=()):
    """Runs the board copy of a file as __main__ (like Thonny): not imported, so
    `if __name__ == "__main__":` blocks run and a file named like a built-in module is
    not shadowed. Compiled under `trace_name` so tracebacks name the project file.
    fresh: board paths of project modules to forget first if an earlier run imported
    them, so the program imports the current copies, not the ones in memory."""
    forget = []
    if fresh:
        forget = [
            "import sys",
            "_f = %s" % ("{" + ", ".join(py_str(p) for p in sorted(fresh)) + "}"),
            "for _k in list(sys.modules):",
            " _p = getattr(sys.modules[_k], '__file__', '') or ''",
            " if (_p if _p[:1] == '/' else '/' + _p) in _f: del sys.modules[_k]",
            "del _f",
        ]
    return "\n".join(forget + [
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


WALK_MARK = "MPYWB_WALK"


def walk_code(root="/"):
    """Prints every folder and file under `root` on the board, with file sizes."""
    r = "" if root in ("", "/") else "/" + root.strip("/")
    return "\n".join([
        "import os",
        "def _w(p):",
        " for e in os.ilistdir(p or '/'):",
        "  f = p + '/' + e[0]",
        "  if e[1] & 0x4000:",
        "   print(%s + ' D ' + f)" % py_str(WALK_MARK),
        "   _w(f)",
        "  else:",
        "   s = e[3] if len(e) > 3 and e[3] >= 0 else os.stat(f)[6]",
        "   print(%s + ' F ' + str(s) + ' ' + f)" % py_str(WALK_MARK),
        "try:",
        " _w(%s)" % py_str(r),
        "except OSError:",
        " pass",
    ])


def parse_walk(out):
    """{board path: size} for files, and the set of folders."""
    files, dirs = {}, set()
    for line in out.splitlines():
        line = line.rstrip("\r")
        if not line.startswith(WALK_MARK + " "):
            continue
        rest = line[len(WALK_MARK) + 1:]
        if rest.startswith("D "):
            dirs.add(rest[2:])
        elif rest.startswith("F "):
            size, _, path = rest[2:].partition(" ")
            if size.isdigit() and path:
                files[path] = int(size)
    return files, dirs


HASH_MARK = "MPYWB_HASH"


def hashes_code(paths):
    """Prints the SHA-256 of each board file: MPYWB_HASH:<sha|missing|nohash>:<path>."""
    return "\n".join([
        "try:",
        " import hashlib, binascii",
        "except ImportError:",
        " hashlib = None",
        "for _p in %s:" % repr([str(p) for p in paths]),
        " try:",
        "  _f = open(_p, 'rb')",
        " except OSError:",
        "  print(%s + ':missing:' + _p)" % py_str(HASH_MARK),
        "  continue",
        " if hashlib is None or not hasattr(hashlib, 'sha256'):",
        "  _f.close()",
        "  print(%s + ':nohash:' + _p)" % py_str(HASH_MARK),
        "  continue",
        " _h = hashlib.sha256()",
        " while True:",
        "  _b = _f.read(512)",
        "  if not _b: break",
        "  _h.update(_b)",
        " _f.close()",
        " print(%s + ':' + binascii.hexlify(_h.digest()).decode() + ':' + _p)" % py_str(HASH_MARK),
    ])


def state_code(want, walk_root=None):
    """One exec for comparing: the SHA-256 of each board file in `want` ({path: [sizes]}),
    but only when its size is one of those sizes (any other size cannot match, so the
    file is not read: MPYWB_HASH:~<size>:<path>). With walk_root it also lists every
    file under it like walk_code, hashing the wanted ones on the way. It ends with the
    board's id (uid_code)."""
    hm = py_str(HASH_MARK)
    lines = [
        "import os",
        "try:",
        " import hashlib, binascii",
        " hashlib.sha256",
        "except (ImportError, AttributeError):",
        " hashlib = None",
        "_W = %r" % {str(p): sorted(set(int(s) for s in sizes)) for p, sizes in want.items()},
        "_B = bytearray(4096)",
        "_V = memoryview(_B)",
        "def _h(p, s):",
        " if s not in _W[p]:",
        "  print(%s + ':~' + str(s) + ':' + p)" % hm,
        "  return",
        " if hashlib is None:",
        "  print(%s + ':nohash:' + p)" % hm,
        "  return",
        " h = hashlib.sha256()",
        " with open(p, 'rb') as f:",
        "  while True:",
        "   n = f.readinto(_B)",
        "   if not n: break",
        "   h.update(_V[:n])",
        " print(%s + ':' + binascii.hexlify(h.digest()).decode() + ':' + p)" % hm,
    ]
    if walk_root is not None:
        r = "" if walk_root in ("", "/") else "/" + walk_root.strip("/")
        lines += [
            "def _w(p):",
            " for e in os.ilistdir(p or '/'):",
            "  f = p + '/' + e[0]",
            "  if e[1] & 0x4000:",
            "   print(%s + ' D ' + f)" % py_str(WALK_MARK),
            "   _w(f)",
            "  else:",
            "   s = e[3] if len(e) > 3 and e[3] >= 0 else os.stat(f)[6]",
            "   print(%s + ' F ' + str(s) + ' ' + f)" % py_str(WALK_MARK),
            "   if f in _W:",
            "    _h(f, s)",
            "try:",
            " _w(%s)" % py_str(r),
            "except OSError:",
            " pass",
        ]
    else:
        # sizes from listing each folder once: on littlefs that is cheaper than os.stat per file
        lines += [
            "_D = {}",
            "for _p in _W:",
            " _d, _, _n = _p.rpartition('/')",
            " _D.setdefault(_d, []).append(_n)",
            "for _d in _D:",
            " try:",
            "  _S = {e[0]: (e[3] if len(e) > 3 and e[3] >= 0 else -1) for e in os.ilistdir(_d or '/') if not e[1] & 0x4000}",
            " except OSError:",
            "  _S = {}",
            " for _n in _D[_d]:",
            "  _p = _d + '/' + _n",
            "  if _n not in _S:",
            "   print(%s + ':missing:' + _p)" % hm,
            "  else:",
            "   _h(_p, _S[_n] if _S[_n] >= 0 else os.stat(_p)[6])",
        ]
    return "\n".join(lines) + "\n" + uid_code()


def parse_hashes(out):
    """{board path: sha256 hex, None (missing), "" (board can't hash) or "~<size>"
    (not hashed: its size already shows it differs)}."""
    result = {}
    for line in out.splitlines():
        line = line.rstrip("\r")
        if not line.startswith(HASH_MARK + ":"):
            continue
        value, _, path = line[len(HASH_MARK) + 1:].partition(":")
        result[path] = None if value == "missing" else ("" if value == "nohash" else value.lower())
    return result


RM_MARK = "MPYWB_RM"


def remove_code(path, recursive=False):
    """Deletes a board file, or a folder (with everything in it when recursive).
    Prints MPYWB_RM:missing, MPYWB_RM:notempty:<entries> or MPYWB_RM:ok:<files>:<folders>."""
    return "\n".join([
        "import os",
        "def _rm(p):",
        " if os.stat(p)[0] & 0x4000:",
        "  n = [0, 1]",
        "  for e in os.listdir(p):",
        "   r = _rm(p + '/' + e)",
        "   n[0] += r[0]; n[1] += r[1]",
        "  os.rmdir(p)",
        "  return n",
        " os.remove(p)",
        " return [1, 0]",
        "_p = %s" % py_str(path),
        "try:",
        " _m = os.stat(_p)[0]",
        "except OSError:",
        " _m = None",
        "if _m is None:",
        " print('%s:missing')" % RM_MARK,
        "elif _m & 0x4000 and os.listdir(_p) and not %s:" % bool(recursive),
        " print('%s:notempty:%%d' %% len(os.listdir(_p)))" % RM_MARK,
        "else:",
        " _n = _rm(_p)",
        " print('%s:ok:%%d:%%d' %% (_n[0], _n[1]))" % RM_MARK,
    ])


def parse_remove(out):
    """("missing" | "notempty" | "ok", numbers) from remove_code's output."""
    for line in out.splitlines():
        if line.startswith(RM_MARK + ":"):
            parts = line.strip().split(":")[1:]
            return parts[0], [int(x) for x in parts[1:]]
    raise ValueError("unexpected answer from the board: %r" % out[-200:])


BOOT_MARK = "MPYWB_BOOT"


def disable_main_code(names=("main.py",)):
    """Renames /main.py (and the other names given) to <name>.disabled, or
    <name>.disabled2… if that exists, so the board starts at the REPL next time.
    Prints MPYWB_BOOT:<name>:<new name> for each renamed file, MPYWB_BOOT:<name>:-
    when there was none."""
    return "\n".join([
        "import os",
        "for _f in %s:" % ("[" + ", ".join(py_str("/" + n.lstrip("/")) for n in names) + "]"),
        " try:",
        "  os.stat(_f)",
        " except OSError:",
        "  print('%s:' + _f + ':-')" % BOOT_MARK,
        "  continue",
        " _t = _f + '.disabled'",
        " _i = 1",
        " while True:",
        "  try:",
        "   os.stat(_t)",
        "  except OSError:",
        "   break",
        "  _i += 1",
        "  _t = _f + '.disabled' + str(_i)",
        " os.rename(_f, _t)",
        " print('%s:' + _f + ':' + _t)" % BOOT_MARK,
    ])


def parse_disable_main(out):
    """{name: new name or None}."""
    got = {}
    for line in out.splitlines():
        if line.startswith(BOOT_MARK + ":"):
            _, name, new = line.strip().split(":", 2)
            got[name] = None if new == "-" else new
    return got


UID_MARK = "MPYWB_UID"


def uid_code():
    """Prints MPYWB_UID:<hex of machine.unique_id()>, or MPYWB_UID:unknown. The VS Code
    extension prints the same id (src/fileStatus.ts), so both keep the same record per board."""
    return "\n".join([
        "try:",
        " import machine, binascii",
        " print(%s + ':' + binascii.hexlify(machine.unique_id()).decode())" % py_str(UID_MARK),
        "except Exception:",
        " print(%s + ':unknown')" % py_str(UID_MARK),
    ])


def parse_uid(out):
    for line in out.splitlines():
        line = line.strip()
        if line.startswith(UID_MARK + ":"):
            return line[len(UID_MARK) + 1:].lower() or None
    return None
