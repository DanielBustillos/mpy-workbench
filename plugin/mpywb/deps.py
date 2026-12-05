"""Makes mpremote (and pyserial) importable, installing them on first use. esptool,
needed only to put MicroPython on a board (firmware.py), is installed the same way into
a folder of its own and run as a separate process.

They go into a folder of their own, never into the user's Python:
  $CLAUDE_PLUGIN_DATA/pylib-<python version>   when run by the Claude Code plugin
  ~/.cache/mpy-workbench/pylib-<python version> otherwise
A recent enough mpremote already installed in the user's Python is used as is.
"""
import os
import shutil
import subprocess
import sys

MIN_MPREMOTE = (1, 26)
PACKAGES = ["mpremote>=1.26"]


def data_dir():
    return os.environ.get("CLAUDE_PLUGIN_DATA") or os.path.join(os.path.expanduser("~"), ".cache", "mpy-workbench")


def lib_dir():
    return os.path.join(data_dir(), "pylib-%d.%d" % sys.version_info[:2])


def _version_tuple(v):
    out = []
    for part in v.split(".")[:2]:
        digits = "".join(ch for ch in part if ch.isdigit())
        out.append(int(digits or 0))
    return tuple(out)


def _usable():
    try:
        from importlib.metadata import version
        import mpremote.transport_serial  # noqa: F401
        import serial.tools.list_ports  # noqa: F401
        return _version_tuple(version("mpremote")) >= MIN_MPREMOTE
    except Exception:
        return False


def _forget_modules():
    for name in list(sys.modules):
        if name == "mpremote" or name.startswith("mpremote.") or name == "serial" or name.startswith("serial."):
            del sys.modules[name]


def _install(target, log, packages=PACKAGES):
    os.makedirs(target, exist_ok=True)
    uv = shutil.which("uv")
    attempts = []
    attempts.append([sys.executable, "-m", "pip", "install", "--quiet", "--disable-pip-version-check", "--upgrade", "--target", target] + packages)
    if uv:
        attempts.append([uv, "pip", "install", "--quiet", "--python", sys.executable, "--target", target] + packages)
    errors = []
    for cmd in attempts:
        log("mpy-workbench: installing %s into %s (first use only)..." % (", ".join(packages), target))
        r = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        if r.returncode == 0:
            return
        errors.append("%s: %s" % (os.path.basename(cmd[0]), (r.stderr or r.stdout).strip().splitlines()[-1:] or ["failed"]))
    name = packages[0].split(">")[0].split("=")[0]
    raise RuntimeError(
        "Could not install %s automatically (%s). Install it yourself with: %s -m pip install -U %s"
        % (name, "; ".join(str(e) for e in errors), sys.executable, name)
    )


def ensure(log=lambda msg: print(msg, file=sys.stderr)):
    """Makes `import mpremote` work. Raises RuntimeError with what to do if it can't."""
    target = lib_dir()
    if os.path.isdir(target) and target not in sys.path:
        sys.path.insert(0, target)
        _forget_modules()
    if _usable():
        return
    _install(target, log)
    if target not in sys.path:
        sys.path.insert(0, target)
    _forget_modules()
    if not _usable():
        raise RuntimeError("mpremote was installed into %s but can't be imported by %s" % (target, sys.executable))


ESPTOOL_PACKAGES = ["esptool>=5,<6"]


def esptool_dir():
    return os.path.join(data_dir(), "esptool-%d.%d" % sys.version_info[:2])


def esptool_command(log=lambda msg: print(msg, file=sys.stderr)):
    """(command list, environment) that runs esptool 5, installing it on first use.
    esptool 5 is wanted for its command names (flash-id, write-flash…), so one already
    installed in the user's Python is not used."""
    target = esptool_dir()
    env = dict(os.environ)
    env["PYTHONPATH"] = target + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    env["PYTHONIOENCODING"] = "utf-8"
    env["NO_COLOR"] = "1"
    cmd = [sys.executable, "-m", "esptool"]

    def works():
        r = subprocess.run(cmd + ["version"], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        return r.returncode == 0 and "v5." in r.stdout

    if not (os.path.isdir(target) and works()):
        _install(target, log, ESPTOOL_PACKAGES)
        if not works():
            raise RuntimeError("esptool was installed into %s but %s can't run it" % (target, sys.executable))
    return cmd, env
