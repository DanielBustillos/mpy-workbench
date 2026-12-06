"""Putting MicroPython on an ESP32 board: which firmware fits the chip, and flashing it.

esptool (installed on first use, deps.esptool_command) reads the chip; the firmware
comes from micropython.org's download page for that chip (ESP32_GENERIC_S3 and so on),
the newest stable build unless a version is asked for. Flashing erases the whole board,
so install_firmware first only says what it would do, keeps a copy of the board's files
in the project and puts them back afterwards.

Raspberry Pi Pico (RP2040/RP2350): not done yet. It is flashed by holding BOOTSEL while
plugging it in and copying a .uf2 file to the RPI-RP2 drive that appears.
"""
import hashlib
import os
import re
import subprocess
import time
import urllib.request

from . import deps, follow, portlock
from .board import BoardError, _port_vid, pick_port, port_exists
from .linkclient import find_link

SITE = "https://micropython.org"

# Chip family (as esptool names it) -> micropython.org board page
BOARDS = {
    "ESP32": "ESP32_GENERIC",
    "ESP32-S2": "ESP32_GENERIC_S2",
    "ESP32-S3": "ESP32_GENERIC_S3",
    "ESP32-C3": "ESP32_GENERIC_C3",
    "ESP32-C5": "ESP32_GENERIC_C5",
    "ESP32-C6": "ESP32_GENERIC_C6",
    "ESP32-H2": "ESP32_GENERIC_H2",
    "ESP32-P4": "ESP32_GENERIC_P4",
}
# Where the image goes when the page doesn't say (from each page's write_flash line)
OFFSETS = {"ESP32": "0x1000", "ESP32-S2": "0x1000", "ESP32-C5": "0x2000", "ESP32-P4": "0x2000"}
RASPBERRY_PI_VID = 0x2E8A


# --- reading esptool's answer (pure) ---

def parse_chip(text):
    """{chip, model, revision, features, psram_mb, flash_mb, usb, mac} from `esptool flash-id`
    (v4 or v5 output). chip is the family ("ESP32", "ESP32-S3"…); model the full name
    esptool gave (ESP32-D0WD-V3, ESP32-PICO-D4…)."""
    out = {}
    m = re.search(r"(?:Chip type:\s*|Chip is )(ESP32[-A-Z0-9]*)\s*(\((?!revision)[^)]*\))?\s*(?:\(revision (v[\d.]+)\))?", text)
    if m:
        name = m.group(1)
        fam = re.match(r"ESP32-(S2|S3|C2|C3|C5|C6|C61|H2|P4)\b", name)
        out["chip"] = "ESP32-" + fam.group(1) if fam else "ESP32"  # the classic ESP32 comes as ESP32-D0WD-V3…
        out["model"] = name
        out["package"] = (m.group(2) or "").strip("()")
        out["revision"] = m.group(3)
    m = re.search(r"Features:\s*(.+)", text)
    out["features"] = [f.strip() for f in m.group(1).split(",")] if m else []
    m = re.search(r"Embedded PSRAM (\d+)MB", text)
    out["psram_mb"] = int(m.group(1)) if m else 0
    m = re.search(r"Detected flash size:\s*(\d+)MB", text)
    out["flash_mb"] = int(m.group(1)) if m else None
    m = re.search(r"USB mode:\s*(.+)", text)
    out["usb"] = m.group(1).strip() if m else None
    m = re.search(r"MAC:\s*([0-9a-f:]{17})", text, re.I)
    out["mac"] = m.group(1).lower() if m else None
    return out


def pick_variant(info):
    """(board page, variant or "", why, notes): the firmware that fits this chip."""
    chip = info.get("chip")
    board = BOARDS.get(chip)
    if not board:
        return None, None, "MicroPython publishes no generic firmware for %s" % chip, []
    feats = " ".join(info.get("features", [])).lower()
    if chip == "ESP32-S3":
        if info.get("psram_mb", 0) >= 8:
            return board, "SPIRAM_OCT", "octal PSRAM inside the chip (%d MB)" % info["psram_mb"], []
        if info.get("psram_mb"):
            return board, "", "quad PSRAM inside the chip (%d MB), which the standard build uses" % info["psram_mb"], []
        return board, "", "no PSRAM inside the chip", [
            "A module marked N8R8 or N16R8 has octal PSRAM in the module, which esptool can't see: it needs the SPIRAM_OCT variant."]
    if chip == "ESP32":
        model = (info.get("model") or "").upper()
        if "D2WD" in model:
            return board, "D2WD", "ESP32-D2WD chip (2 MB of flash inside)", []
        if "single core" in feats:
            return board, "UNICORE", "single-core ESP32", []
        if info.get("psram_mb") or "psram" in feats:
            return board, "SPIRAM", "PSRAM inside the chip", []
        return board, "", "classic ESP32, no PSRAM seen", [
            "WROVER modules have PSRAM outside the chip, which esptool can't see: to use it, take the SPIRAM variant."]
    if chip == "ESP32-P4":
        notes = ["Boards with a C5 or C6 for Wi-Fi have their own variants (C5_WIFI, C6_WIFI)."]
        rev = info.get("revision") or ""
        if rev and _version(rev[1:]) < (3,):
            return board, "PRE_REV3", "P4 revision %s (before 3)" % rev, notes
        return board, "", "P4", notes
    return board, "", chip, []


def _version(v):
    return tuple(int(x) for x in re.findall(r"\d+", v))


def parse_download_page(page, board):
    """{"builds": [{name, variant, date, version, url}], "offset"}: the stable .bin builds
    on a micropython.org download page, newest first (preview builds are left out)."""
    builds, seen = [], set()
    pat = r'resources/firmware/(%s(?:-([A-Z0-9_]+))?-(\d{8})-(v\d+\.\d+\.\d+)\.bin)"' % re.escape(board)
    for fname, variant, date, version in re.findall(pat, page):
        if fname in seen:
            continue
        seen.add(fname)
        builds.append({"name": board + ("-" + variant if variant else ""), "variant": variant or "",
                       "date": date, "version": version, "url": "%s/resources/firmware/%s" % (SITE, fname)})
    builds.sort(key=lambda b: (_version(b["version"]), b["date"]), reverse=True)
    m = re.search(r"write[-_]flash\s+(?:-z\s+)?(0x[0-9a-fA-F]+|0)\b", page)
    return {"builds": builds, "offset": m.group(1) if m else None}


def choose_build(builds, name, version=None):
    """The newest stable build called `name` (e.g. ESP32_GENERIC_S3-SPIRAM_OCT), or the
    one with `version` ("1.28.0" or "v1.28.0"); None if there is none."""
    want = None if not version else "v" + version.lstrip("vV")
    for b in builds:
        if b["name"] == name and (want is None or b["version"] == want):
            return b
    return None


def variants_by_name(builds):
    """{build name: newest version} for every variant on the page."""
    out = {}
    for b in builds:
        out.setdefault(b["name"], b["version"])
    return out


def describe_chip(info):
    lines = ["Chip: %s%s%s" % (info.get("model") or info.get("chip"),
                                (" (" + info["package"] + ")") if info.get("package") else "",
                                (", revision " + info["revision"]) if info.get("revision") else "")]
    if info.get("features"):
        lines.append("Features: " + ", ".join(info["features"]))
    lines.append("Flash: %s MB; PSRAM inside the chip: %s MB; USB: %s" % (
        info.get("flash_mb") or "?", info.get("psram_mb") or 0, info.get("usb") or "USB-serial bridge chip"))
    return lines


# --- esptool and micropython.org ---

def _cache_dir():
    return os.path.join(deps.data_dir(), "firmware")


def esptool(port, args, timeout=180):
    """(exit code, output) of `esptool --port PORT args…`."""
    cmd, env = deps.esptool_command()
    full = cmd + (["--port", port] if port else []) + list(args)
    try:
        r = subprocess.run(full, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                           encoding="utf-8", errors="replace", timeout=timeout)
    except subprocess.TimeoutExpired:
        return 124, "esptool did not finish in %d s" % timeout
    return r.returncode, r.stdout


def _esptool_failure(port, out):
    tail = "\n".join(l for l in out.strip().splitlines()[-6:] if l.strip())
    hint = ""
    if re.search(r"Failed to connect|No serial data received|Invalid head of packet|Wrong boot mode", out):
        hint = ("\nThe board did not go into its download mode by itself. Ask the user to hold the BOOT button, "
                "press and release RESET (or EN), let go of BOOT, and then try again.")
    elif re.search(r"could not open|No such file|Device not configured|Errno 2|Errno 6", out, re.I):
        hint = ("\nThe port went away or could not be opened. Check that the board is still plugged in "
                "(with a data cable) and try again; list_ports shows the ports.")
    elif re.search(r"busy|Resource busy|Permission denied|in use", out, re.I):
        hint = "\nAnother program has the port (a serial monitor, Thonny, the Arduino IDE): close it and try again."
    return "esptool could not use the board on %s:\n%s%s" % (port, tail, hint)


def read_chip(port):
    """parse_chip of `esptool flash-id` (it only reads; the board restarts afterwards)."""
    code, out = esptool(port, ["flash-id"], timeout=90)
    info = parse_chip(out)
    if code or not info.get("chip"):
        raise BoardError(_esptool_failure(port, out))
    return info



# --- downloading ---
# python.org's Python on macOS comes without certificates ("Install Certificates.command"
# is a separate step), so urllib fails to verify micropython.org. Then use certifi's
# certificates if it's installed, else curl, which uses the system's. Never unverified.

def _cert_error(e):
    import ssl
    while e is not None:
        if isinstance(e, ssl.SSLCertVerificationError) or "CERTIFICATE_VERIFY_FAILED" in str(e):
            return True
        e = getattr(e, "reason", None) if not isinstance(e, ssl.SSLError) else None
    return False


def _certifi_context():
    try:
        import certifi
        import ssl
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        return None


def _curl(url, dest, timeout):
    import shutil
    import subprocess
    curl = shutil.which("curl")
    if not curl:
        return None
    args = [curl, "-fsSL", "--max-time", str(timeout), url]
    if dest:
        args += ["-o", dest]
    r = subprocess.run(args, capture_output=True, timeout=timeout + 10)
    if r.returncode:
        raise OSError("curl: %s" % (r.stderr.decode("utf-8", "replace").strip() or "exit %d" % r.returncode))
    return dest or r.stdout


def _get(url, dest=None, timeout=20):
    """The body of `url` (bytes), or with `dest` the path it was saved to."""
    def with_urllib(context):
        with urllib.request.urlopen(url, timeout=timeout, context=context) as r:
            if not dest:
                return r.read()
            with open(dest, "wb") as f:
                while True:
                    chunk = r.read(64 * 1024)
                    if not chunk:
                        return dest
                    f.write(chunk)
    try:
        return with_urllib(None)
    except Exception as e:
        if not _cert_error(e):
            raise
        first = e
    ctx = _certifi_context()
    if ctx is not None:
        return with_urllib(ctx)
    got = _curl(url, dest, timeout if not dest else 300)
    if got is None:
        raise first
    return got


def download_page(board):
    url = "%s/download/%s/" % (SITE, board)
    try:
        page = _get(url).decode("utf-8", "replace")
    except Exception as e:
        raise BoardError("Could not read %s (%s). This computer needs internet to get the firmware." % (url, e))
    return parse_download_page(page, board)


def fetch(build):
    """Local path of the build's .bin, downloaded once into the plugin's cache."""
    dest = os.path.join(_cache_dir(), build["url"].rsplit("/", 1)[-1])
    if os.path.exists(dest):
        return dest
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    tmp = dest + ".part"
    try:
        _get(build["url"], tmp, timeout=300)
    except Exception as e:
        raise BoardError("Could not download %s: %s" % (build["url"], e))
    os.replace(tmp, dest)
    return dest


def image_chip(path):
    """The chip an ESP image is built for ("ESP32-C3"…), from `esptool image-info`; None if it isn't one."""
    code, out = esptool(None, ["image-info", path], timeout=60)
    m = re.search(r"Detected image type:\s*(ESP32[-A-Z0-9]*)", out)
    return m.group(1) if code == 0 and m else None


# --- holding the port ---

class _HeldPort:
    """The port for esptool: no other MPY Workbench command, follower or VS Code link on it."""

    def __init__(self, port):
        self.port = port

    def __enter__(self):
        if find_link(self.port):
            raise BoardError("VS Code's MPY Workbench has %s open. Ask the user to run 'MPY Workbench: Release Serial "
                             "Port' (or close VS Code), then try again." % self.port)
        portlock.acquire(self.port)
        try:
            follow.stop(self.port, "the firmware tool needed the port")
        except BaseException:
            portlock.release(self.port)
            raise
        return self

    def __exit__(self, *exc):
        portlock.release(self.port)


def _check_port(port):
    port = pick_port(port)
    if not port_exists(port):
        raise BoardError("There is no %s on this computer (unplugged?). list_ports shows the ports." % port)
    if _port_vid(port) == RASPBERRY_PI_VID:
        raise BoardError(
            "This is a Raspberry Pi board (Pico): installing its firmware is not supported yet. The user can do it by hand: "
            "unplug it, hold BOOTSEL while plugging it back in, and copy the .uf2 from "
            "https://micropython.org/download/RPI_PICO/ (RPI_PICO2 for a Pico 2, _W for the wireless ones) to the RPI-RP2 drive.")
    return port


def _current_micropython(port):
    """(version line, {board path: size}) if the board answers as MicroPython, else (None, None)."""
    from .tools import open_board
    try:
        with open_board(port, "the firmware tool needed the board") as b:
            i = b.info()
            files, _dirs = b.walk("/")
        return "MicroPython %s on %s" % (i["version"], i["machine"]), files
    except Exception:
        return None, None


def _plan(port, info, build, offset, files, keep_files=True):
    lines = ["Plan for %s (nothing done yet):" % port]
    lines += describe_chip(info)
    lines.append("Firmware: %s, MicroPython %s, written at %s\n  %s" % (build["name"], build["version"], offset, build["url"]))
    if files is None:
        lines.append("The board does not answer as MicroPython now, so there are no files to keep.")
    elif files and not keep_files:
        lines.append("keep_files is false: the %d files on the board are erased and not kept." % len(files))
    elif files:
        lines.append("Erasing removes the %d file(s) on the board; they are copied into the project first and put back "
                     "afterwards: %s" % (len(files), ", ".join(sorted(files)[:12]) + (" …" if len(files) > 12 else "")))
    else:
        lines.append("The board has no files.")
    return lines


# --- the tools ---

def _step(msg):
    """A progress line on stderr for the VS Code extension (MPYWB_PROGRESS=1), which shows it while it works."""
    if os.environ.get("MPYWB_PROGRESS") == "1":
        import sys
        sys.stderr.write("MPYWB_STEP:%s\n" % msg)
        sys.stderr.flush()


def firmware_data(port=None):
    """firmware_info as data: {port, chip: parse_chip, current, files, board, fits: build or None,
    why, notes, offset, up_to_date, others: {build name: newest version}, unsupported}."""
    port = _check_port(port)
    _step("Asking the board whether it runs MicroPython")
    current, files = _current_micropython(port)
    _step("Reading the chip with esptool")
    with _HeldPort(port):
        info = read_chip(port)
    board, variant, why, notes = pick_variant(info)
    out = {"port": port, "chip": info, "current": current, "files": sorted(files) if files else [], "board": board,
           "fits": None, "why": why, "notes": notes, "offset": None, "up_to_date": False, "others": {}, "unsupported": None}
    if not board:
        out["unsupported"] = why
        return out
    _step("Looking up %s on micropython.org" % board)
    page = download_page(board)
    name = board + ("-" + variant if variant else "")
    best = choose_build(page["builds"], name)
    out["fits"] = best
    out["offset"] = page["offset"] or OFFSETS.get(info["chip"], "0")
    out["up_to_date"] = bool(best and current and current.split(" on ")[0] == "MicroPython " + best["version"].lstrip("v"))
    out["others"] = {n: v for n, v in variants_by_name(page["builds"]).items() if n != name}
    out["name"] = name
    return out


def tool_firmware_info(port=None):
    """What chip the board has, what runs on it now and which MicroPython build fits it."""
    d = firmware_data(port)
    lines = ["Port: %s" % d["port"]] + describe_chip(d["chip"])
    lines.append("Now running: %s" % (d["current"] or "not MicroPython (or a program that doesn't let the REPL in)"))
    if d["unsupported"]:
        return "\n".join(lines + [d["unsupported"]])
    best, name = d["fits"], d["name"]
    if d["up_to_date"]:
        lines.append("It already has the newest stable MicroPython (%s); the build that fits is %s." % (best["version"], name))
    elif best:
        lines.append("Fits: %s, MicroPython %s (%s), written at %s\n  %s" % (name, best["version"], d["why"], d["offset"], best["url"]))
    else:
        lines.append("No stable %s build found on %s/download/%s/" % (name, SITE, d["board"]))
    if d["others"]:
        lines.append("Other builds for this chip: " + ", ".join("%s (%s)" % (n, v) for n, v in sorted(d["others"].items())))
    lines += ["Note: " + n for n in d["notes"]]
    files = d["files"]
    if files:
        lines.append("%d file%s on the board (install_firmware keeps a copy and puts them back)." % (len(files), "" if len(files) == 1 else "s"))
    return "\n".join(lines)


def _wait_for_port(port, seconds=30):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if port_exists(port):
            return True
        time.sleep(0.5)
    return False


def _backup(port, files, project):
    """Copies the board's files into .mpy-workbench/backups/<time>/; returns that folder."""
    from .tools import open_board
    folder = os.path.join(project, ".mpy-workbench", "backups", time.strftime("%Y%m%d-%H%M%S"))
    with open_board(port, "the firmware tool needed the board") as b:
        for path in sorted(files):
            data = b.read_bytes(path)
            dest = os.path.join(folder, *path.strip("/").split("/"))
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "wb") as f:
                f.write(data)
    ignore = os.path.join(project, ".mpy-workbench", ".gitignore")
    try:
        have = open(ignore, encoding="utf-8").read().split()
    except OSError:
        have = []
    if "backups/" not in have:
        with open(ignore, "a", encoding="utf-8") as f:
            f.write("backups/\n")
    return folder


def _restore(port, folder, files):
    """Puts the backed-up files back; returns how many."""
    from .tools import open_board
    with open_board(port, "the firmware tool needed the board") as b:
        for path in sorted(files):
            b.put(os.path.join(folder, *path.strip("/").split("/")), path)
    return len(files)


def _new_version(port, seconds=30):
    """MicroPython version line once the flashed board answers (it formats its flash on first boot)."""
    from .tools import open_board
    end = time.monotonic() + seconds
    last = None
    while time.monotonic() < end:
        if port_exists(port):
            try:
                with open_board(port, "the firmware tool needed the board") as b:
                    i = b.info()
                return "MicroPython %s on %s" % (i["version"], i["machine"])
            except Exception as e:
                last = e
        time.sleep(1)
    raise BoardError("The firmware was written, but the board did not answer as MicroPython within %d s (%s). "
                     "Ask the user to press its reset button or plug it in again, then call board_info." % (seconds, last))


def tool_install_firmware(port=None, firmware=None, version=None, confirm=False, keep_files=True, project=None):
    """Erases the board and writes MicroPython. Without confirm, only says what it would do."""
    from .tools import project_dir
    port = _check_port(port)
    project = project or project_dir()
    _step("Asking the board whether it runs MicroPython")
    current, files = _current_micropython(port)
    _step("Reading the chip with esptool")
    with _HeldPort(port):
        info = read_chip(port)
    board, variant, why, notes = pick_variant(info)
    if not board:
        raise BoardError(why)
    if firmware:
        name = firmware.strip()
        if not (name == board or name.startswith(board + "-")):
            raise BoardError("%s is not a build for this %s; its builds are %s or %s-<variant> (firmware_info lists them)."
                             % (name, info["chip"], board, board))
    else:
        name = board + ("-" + variant if variant else "")
    page = download_page(board)
    build = choose_build(page["builds"], name, version)
    if not build:
        have = variants_by_name(page["builds"])
        raise BoardError("No stable build %s%s on %s/download/%s/. There are: %s" % (
            name, " " + version if version else "", SITE, board,
            ", ".join("%s (newest %s)" % (n, v) for n, v in sorted(have.items())) or "none"))
    offset = page["offset"] or OFFSETS.get(info["chip"], "0")
    plan = _plan(port, info, build, offset, files, keep_files)
    plan += ["Note: " + n for n in notes] if not firmware else []
    if not confirm:
        return "\n".join(plan + ["", "Erasing cannot be undone. Show this plan to the user and call install_firmware again "
                                     "with confirm=true only after they agree."])

    done = []
    folder = None
    if keep_files and files:
        _step("Copying the board's %d file(s) to the project" % len(files))
        folder = _backup(port, files, project)
        done.append("Copied the board's %d file(s) to %s" % (len(files), os.path.relpath(folder, project)))
    _step("Downloading %s" % build["url"].rsplit("/", 1)[-1])
    path = fetch(build)
    kind = image_chip(path)
    if kind != info["chip"]:
        raise BoardError("The downloaded %s is %s, not an image for %s: nothing was written to the board."
                         % (os.path.basename(path), "an image for " + kind if kind else "not a valid ESP image", info["chip"]))
    with open(path, "rb") as f:
        sha = hashlib.sha256(f.read()).hexdigest()
    done.append("Downloaded %s (%d KB, sha256 %s…), checked: image for %s" % (
        os.path.basename(path), os.path.getsize(path) // 1024, sha[:12], kind))
    with _HeldPort(port):
        _step("Erasing the flash")
        code, out = esptool(port, ["erase-flash"], timeout=180)
        if code:
            raise BoardError(_esptool_failure(port, out) + "\n\nSo far: " + "; ".join(done)
                             + ". The board may be partly erased: run install_firmware again.")
        done.append("Erased the flash")
        time.sleep(1)
        _wait_for_port(port, 15)
        _step("Writing MicroPython %s" % build["version"])
        code, out = esptool(port, ["--baud", "460800", "write-flash", offset, path], timeout=300)
        if code:  # some USB-serial chips can't do 460800
            code, out = esptool(port, ["write-flash", offset, path], timeout=600)
        if code:
            raise BoardError(_esptool_failure(port, out) + "\n\nSo far: " + "; ".join(done)
                             + ". The board is erased and has no firmware now: run install_firmware again.")
        m = re.search(r"Wrote \d+ bytes.*?in ([\d.]+) seconds", out)
        done.append("Wrote %s at %s%s and esptool verified it" % (build["name"], offset, " in %s s" % m.group(1) if m else ""))
    _step("Waiting for MicroPython to start")
    time.sleep(2)
    _wait_for_port(port, 30)
    now = _new_version(port)
    done.append("The board answers: " + now)
    if folder:
        _step("Putting the files back")
        try:
            n = _restore(port, folder, files)
            done.append("Put back the %d file(s) (the copy stays in %s)" % (n, os.path.relpath(folder, project)))
        except Exception as e:
            done.append("Could not put the files back (%s); they are in %s" % (e, os.path.relpath(folder, project)))
    return "MicroPython installed on %s.\n- %s" % (port, "\n- ".join(done))
