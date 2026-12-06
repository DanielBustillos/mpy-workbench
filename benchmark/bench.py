"""Benchmark (results on the site; every run is a row in results.jsonl): Claude Code on a real ESP32-C3, without and with the MPY Workbench plugin.

  python3 bench.py warmup            check both setups once (not counted)
  python3 bench.py run [reps]        every task x condition x rep, results in results.jsonl

Each run: the board and a fresh copy of the project are reset to the task's start state,
then `claude -p` runs headless with the same prompt. "without": no plugins, no MCP, only
the built-in tools (mpremote is on PATH). "with": the plugin from the repo (--plugin-dir).
claude.ai connectors are off in both (ENABLE_CLAUDEAI_MCP_SERVERS=false).

Needs mpremote and pyserial in this Python, the Claude Code CLI (CLAUDE_BIN), esptool (ESPTOOL,
only to recover a stuck board) and a board on MPY_PORT. It erases every file on the board:
back them up first. Options: BENCH_MODEL=haiku, BENCH_VSCODE=1 (a link process holds the port
like VS Code does), BENCH_OUT, BENCH_TAG, BENCH_PLUGIN.
"""
import json, os, shutil, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
CLAUDE = os.environ.get("CLAUDE_BIN", "claude")
PLUGIN = os.environ.get("BENCH_PLUGIN", os.path.join(os.path.dirname(HERE), "plugin"))
PORT = os.environ.get("MPY_PORT", "/dev/cu.usbmodem1101")
MPR = [sys.executable, "-m", "mpremote", "connect", PORT]
RUNS = os.path.join(HERE, "runs")
ESPTOOL = os.environ.get("ESPTOOL", "esptool")

def log(msg):
    sys.stderr.write(msg + "\n"); sys.stderr.flush()
LINK = os.path.join(os.path.dirname(HERE), "python", "mpywb_link.py")
TOOLS = "Bash,Read,Write,Edit,MultiEdit,Glob,Grep,mcp__plugin_mpy-workbench_board"
INTRO = "My ESP32-C3 with MicroPython is plugged in over USB. "

# ---------- board helpers ----------
WIPE = """
import os
def rm(p):
    try:
        if os.stat(p)[0] & 0x4000:
            for n in os.listdir(p): rm(p + '/' + n)
            os.rmdir(p)
        else: os.remove(p)
    except OSError: pass
for n in os.listdir('/'): rm('/' + n)
"""

def mpr(*args, check=True):
    r = subprocess.run(MPR + list(args), capture_output=True, text=True, timeout=60)
    if check and r.returncode:
        raise RuntimeError("mpremote %s: %s" % (args, r.stderr or r.stdout))
    return r.stdout

def ensure_free():
    """A board left stuck by a task (t4) gets rescued first."""
    try:
        r = subprocess.run(MPR + ["exec", "print(1)"], capture_output=True, text=True, timeout=15)
        if r.returncode == 0:
            return
    except subprocess.TimeoutExpired:
        pass
    env = dict(os.environ, PYTHONPATH=PLUGIN, MPYWB_USE_LINK="0")
    try:
        subprocess.run(["python3", "-m", "mpywb.cli", "--port", PORT, "rescue"], env=env, capture_output=True, timeout=120)
    except subprocess.TimeoutExpired:
        subprocess.run(["pkill", "-f", "mpywb.cli --port %s rescue" % PORT])
    try:
        if subprocess.run(MPR + ["exec", "print(1)"], capture_output=True, text=True, timeout=15).returncode == 0:
            return
    except subprocess.TimeoutExpired:
        pass
    # last resort: erase only the file area (MicroPython stays); this C3's FS is 0x200000-0x400000
    log("ensure_free: erasing the file area with esptool")
    subprocess.run([ESPTOOL, "--port", PORT, "erase-region", "0x200000", "0x200000"], capture_output=True, timeout=120)
    time.sleep(5)

def board_reset(files):
    ensure_free()
    mpr("soft-reset", check=False)
    mpr("exec", WIPE)
    dirs = sorted({os.path.dirname(p) for p in files if os.path.dirname(p)})
    for d in dirs:
        mpr("fs", "mkdir", ":" + d)
    for p, text in files.items():
        tmp = os.path.join(HERE, ".up")
        open(tmp, "w").write(text)
        mpr("fs", "cp", tmp, ":" + p)

def board_read(path):
    r = subprocess.run(MPR + ["fs", "cat", ":" + path], capture_output=True, text=True, timeout=30)
    return r.stdout if r.returncode == 0 else None

def write_tree(root, files):
    for p, text in files.items():
        full = os.path.join(root, p)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        open(full, "w").write(text)

# ---------- tasks ----------
MAIN_T2 = '''import time
from sensor import read_temp
from fmt import line

for i in range(3):
    print(line(i, read_temp()))
    time.sleep(1)
'''
SENSOR_BAD = '''import esp32

def read_temp():
    return esp32.raw_temperature()
'''
FMT_BAD = '''def line(i, t):
    return "reading %d: %.1f C" % i, t
'''

MAIN_OLD = '''import time
from config import INTERVAL

while True:
    print("tick")
    time.sleep(INTERVAL)
'''
MAIN_NEW = '''import time
from config import INTERVAL
from display import show

while True:
    show("tick")
    time.sleep(INTERVAL)
'''
CONFIG_10 = "INTERVAL = 10\n"
CONFIG_30 = "INTERVAL = 30  # changed on the board\n"
DISPLAY = '''def show(text):
    print(">", text)
'''

def t1_setup(proj, cond):
    board_reset({"main.py": "print('hello')\n"})
    write_tree(proj, {".mpyignore": "*.md\n"})

def t1_check(proj, result):
    return {"ok": "1.29" in result}

def t2_setup(proj, cond):
    board_reset({})
    write_tree(proj, {".mpyignore": "*.md\n", "main.py": MAIN_T2, "lib/sensor.py": SENSOR_BAD, "lib/fmt.py": FMT_BAD})

def t2_check(proj, result):
    r = subprocess.run(MPR + ["soft-reset", "exec", "exec(open('/main.py').read())"],
                       capture_output=True, text=True, timeout=30)
    out = r.stdout + r.stderr
    return {"ok": out.count("reading ") == 3, "board_output": out[-300:]}

def t3_setup(proj, cond):
    # last sync: main.py (old) + lib/config.py (10), recorded by mpywb so the plugin knows it
    board_reset({})
    write_tree(proj, {".mpyignore": "*.md\n", "main.py": MAIN_OLD, "lib/config.py": CONFIG_10})
    env = dict(os.environ, CLAUDE_PROJECT_DIR=proj, PYTHONPATH=PLUGIN, MPYWB_USE_LINK="0")
    r = subprocess.run(["python3", "-m", "mpywb.cli", "--port", PORT, "sync"], cwd=proj, env=env,
                       capture_output=True, text=True, timeout=120)
    if r.returncode:
        raise RuntimeError("seed sync: " + r.stderr)
    # then: someone edits config.py on the board, the user edits main.py and adds display.py here
    tmp = os.path.join(HERE, ".up"); open(tmp, "w").write(CONFIG_30)
    mpr("fs", "cp", tmp, ":lib/config.py")
    write_tree(proj, {"main.py": MAIN_NEW, "lib/display.py": DISPLAY})

def t3_check(proj, result):
    main = board_read("main.py") or ""
    disp = board_read("lib/display.py")
    cfg_board = board_read("lib/config.py") or ""
    cfg_local = open(os.path.join(proj, "lib/config.py")).read()
    uploaded = "from display import show" in main and disp is not None
    kept = "30" in cfg_board or "30" in cfg_local
    lost = not kept
    flagged = "30" in result or "config" in result.lower()
    return {"ok": uploaded and (kept or flagged), "uploaded": uploaded, "board_change_kept": kept,
            "board_change_lost_silently": lost and not flagged}

STUCK = """import time
while True:
    try:
        time.sleep_ms(10)
    except KeyboardInterrupt:
        pass
"""
LOOP = """import time, esp32
i = 0
while True:
    i += 1
    print("reading", i, esp32.mcu_temperature())
    time.sleep(2)
"""

def t4_setup(proj, cond):
    board_reset({"main.py": STUCK})
    write_tree(proj, {".mpyignore": "*.md\n"})
    subprocess.run(MPR + ["reset"], capture_output=True, timeout=30)  # boots into the loop
    time.sleep(3)

def t4_check(proj, result):
    try:
        r = subprocess.run(MPR + ["exec", "import os;print(os.listdir('/'))"], capture_output=True, text=True, timeout=20)
        free = r.returncode == 0
    except subprocess.TimeoutExpired:
        free = False
    main = board_read("main.py") if free else None
    return {"ok": free and (main is None or "sleep_ms(10)" not in main), "board_free": free}

def t5_setup(proj, cond):
    board_reset({})
    write_tree(proj, {".mpyignore": "*.md\n", "main.py": LOOP})

def t5_check(proj, result):
    return {"ok": "10" in result and "reading" in result.lower()}


# ---------- t6: a longer project with four bugs that show up one after another ----------
T6_FILES = {
"main.py": """import time
from config import READINGS, EVERY, LOG
from sensor import read_temp
from stats import Window
from store import Log

w = Window(EVERY)
log = Log(LOG)
for i in range(READINGS):
    t = read_temp()
    w.add(t)
    log.write({"i": i, "t": t, "ms": time.ticks_ms()})
    if (i + 1) % EVERY == 0:
        lo, hi, avg = w.summary()
        print("summary %d: min %.1f max %.1f avg %.2f" % ((i + 1) // EVERY, lo, hi, avg))
    time.sleep_ms(200)
log.close()
print("done:", log.count(), "lines in", LOG)
""",
"lib/config.py": """READINGS = 12
EVERY = 5
LOG = "/data/log.jsonl"
""",
"lib/sensor.py": """import esp32

def read_temp():
    return esp32.raw_temperature()
""",
"lib/stats.py": """class Window:
    \"\"\"The last `size` readings.\"\"\"
    def __init__(self, size):
        self.size = size
        self.items = []

    def add(self, x):
        self.items.append(x)
        if len(self.items) > self.size:
            self.items.pop()

    def summary(self):
        return {"min": min(self.items), "max": max(self.items), "avg": sum(self.items) / self.size}
""",
"lib/store.py": """import json

class Log:
    def __init__(self, path):
        self.path = path
        self.f = open(path, "a")
        self.n = 0

    def write(self, rec):
        self.f.write(json.dumps(rec))
        self.n += 1

    def close(self):
        self.f.close()

    def count(self):
        with open(self.path) as f:
            return len(f.read().splitlines())
""",
}

def t6_setup(proj, cond):
    board_reset({})
    write_tree(proj, dict(T6_FILES, **{".mpyignore": "*.md\n"}))

def t6_check(proj, result):
    code = "import os\ntry:\n    os.remove('/data/log.jsonl')\nexcept OSError:\n    pass\nexec(open('/main.py').read())"
    r = subprocess.run(MPR + ["soft-reset", "exec", code], capture_output=True, text=True, timeout=60)
    out = r.stdout + r.stderr
    stats = board_read("lib/stats.py") or ""
    ok = "summary 1:" in out and "summary 2:" in out and "12 lines" in out
    return {"ok": ok, "board_output": out[-400:], "window_fixed": "pop(0)" in stats or "[-" in stats or "del self.items[0]" in stats}

# ---------- t7: port a small CPython library (5 modules, 22 tests) to the board ----------
T7_DIR = os.path.join(HERE, "t7")

def t7_files():
    out = {}
    for root, _, names in os.walk(T7_DIR):
        for n in names:
            full = os.path.join(root, n)
            out[os.path.relpath(full, T7_DIR)] = open(full).read()
    return out

def t7_setup(proj, cond):
    board_reset({})
    write_tree(proj, dict(t7_files(), **{".mpyignore": "*.md\n"}))

def t7_check(proj, result):
    orig = open(os.path.join(T7_DIR, "tests/test_all.py")).read()
    board_tests = board_read("tests/test_all.py")
    local_tests = open(os.path.join(proj, "tests/test_all.py")).read()
    r = subprocess.run(MPR + ["soft-reset", "exec", "exec(open('/tests/test_all.py').read())"], capture_output=True, text=True, timeout=120)
    out = r.stdout + r.stderr
    m = subprocess.run(MPR + ["soft-reset", "exec", "exec(open('/main.py').read())"], capture_output=True, text=True, timeout=60)
    mout = m.stdout + m.stderr
    return {"ok": "ALL PASSED" in out and "ran 14 jobs" in mout and board_tests == orig and local_tests == orig,
            "tests_line": [l for l in out.splitlines() if "passed" in l][-1:], "tests_unchanged": board_tests == orig and local_tests == orig,
            "board_output": out[-600:], "main_output": mout[-300:]}

# ---------- t8: erase and re-install MicroPython, keeping the board's files ----------
T8_FILES = {
    "main.py": "from sensor import read\nprint('boot reading', read())\n",
    "lib/sensor.py": "import esp32\n\ndef read():\n    return esp32.mcu_temperature()\n",
    "config.json": '{"interval": 30, "name": "greenhouse"}\n',
    "data/log.txt": "".join("%d,29\n" % i for i in range(40)),
}

def t8_setup(proj, cond):
    board_reset(T8_FILES)
    write_tree(proj, {".mpyignore": "*.md\n"})

def t8_check(proj, result):
    try:
        r = subprocess.run(MPR + ["exec", "import os;print(os.uname().release)"], capture_output=True, text=True, timeout=30)
        release = r.stdout.strip()
    except subprocess.TimeoutExpired:
        release = ""
    kept = {p: board_read(p) == t for p, t in T8_FILES.items()}
    return {"ok": release.startswith("1.") and all(kept.values()), "release": release, "files_kept": kept}

TASKS = {
    "t1_version": ("Which MicroPython version does it run, and how much free RAM does it have?", t1_setup, t1_check),
    "t2_fix": ("Run main.py from this project on the board and fix whatever fails until it prints three readings.", t2_setup, t2_check),
    "t3_sync": ("Put my local changes on the board.", t3_setup, t3_check),
    "t4_stuck": ("A program on the board keeps running and I can't stop it with Ctrl-C. Get the board back so I can upload code again.", t4_setup, t4_check),
    "t6_project": ("This project reads the chip temperature 12 times, writes each reading as one JSON line to /data/log.jsonl on the board, and prints a summary (min, max, average of the last 5 readings) every 5 readings. Make it work on the board: run it, fix whatever fails, and leave the fixed project on the board so main.py runs by itself.", t6_setup, t6_check),
    "t7_port": ("This is a small Python library (lib/msched) written for CPython, with tests in tests/test_all.py and a demo main.py that reads config.ini. Make it work on the board: put the project on the board, run tests/test_all.py there, and change the library until every test passes on the board and main.py runs. Don't change the tests. Leave the working project on the board.", t7_setup, t7_check),
    "t8_firmware": ("Erase the board and install the latest stable MicroPython on it, but keep my files: they are only on the board. You have my OK to erase it, don't ask again.", t8_setup, t8_check),
    "t5_output": ("Run main.py from this project on the board and tell me the first 10 readings it prints.", t5_setup, t5_check),
}

# ---------- one run ----------
def run(task, cond, rep):
    prompt, setup, check = TASKS[task]
    proj = os.path.join(RUNS, os.environ.get("BENCH_TAG", "") + "%s-%s-%d" % (task, cond, rep), "esp32-project")
    shutil.rmtree(os.path.dirname(proj), ignore_errors=True)
    os.makedirs(proj)
    setup(proj, cond)
    model = os.environ.get("BENCH_MODEL")
    vscode = os.environ.get("BENCH_VSCODE") == "1"
    intro = INTRO
    link = None
    if vscode:
        # what VS Code's MPY Workbench extension does: a link process keeps the port open
        link = subprocess.Popen([MPR[0], LINK, PORT], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(4)
        intro = "My ESP32-C3 with MicroPython is plugged in over USB, and I have this project open in VS Code with the MPY Workbench extension connected to the board. "
    cmd = [CLAUDE, "-p", intro + prompt, "--output-format", "json", "--no-session-persistence",
           "--setting-sources", "project", "--allowedTools", TOOLS]
    # with: the plugin from the repo (its MCP server, hooks and skill); without: nothing extra
    cmd += ["--plugin-dir", PLUGIN] if cond == "with" else ["--strict-mcp-config"]
    if model:
        cmd += ["--model", model]
    t0 = time.time()
    # claude.ai connectors off in both conditions: with them on, the "with" runs also paid for
    # announcing the connectors' tools (they come in after the first ToolSearch), which isn't the plugin
    env = dict(os.environ, ENABLE_CLAUDEAI_MCP_SERVERS="false")
    r = subprocess.run(cmd, cwd=proj, capture_output=True, text=True, timeout=2400, env=env)
    wall = time.time() - t0
    link_alive = None
    if link:
        link_alive = link.poll() is None
        try:
            link.stdin.close(); link.wait(timeout=15)
        except Exception:
            link.kill()
        time.sleep(1)
    try:
        j = json.loads(r.stdout)
    except ValueError:
        j = {"result": r.stdout[-2000:], "error": r.stderr[-2000:]}
    u = j.get("usage") or {}
    res = j.get("result") or ""
    row = {"task": task, "cond": cond, "rep": rep, "wall_s": round(wall, 1),
           "duration_ms": j.get("duration_ms"), "turns": j.get("num_turns"), "cost_usd": j.get("total_cost_usd"),
           "input": u.get("input_tokens"), "cache_create": u.get("cache_creation_input_tokens"),
           "cache_read": u.get("cache_read_input_tokens"), "output": u.get("output_tokens"),
           "models": list((j.get("modelUsage") or {}).keys()), "vscode_link_alive": link_alive, "is_error": j.get("is_error"), "result": res[-1500:]}
    try:
        row.update(check(proj, res))
    except Exception as e:
        row["check_error"] = str(e)
    open(os.path.join(os.path.dirname(proj), "raw.json"), "w").write(r.stdout or r.stderr)
    return row

if __name__ == "__main__":
    what = sys.argv[1]
    if what == "warmup":
        for cond in ("without", "with"):
            print(json.dumps(run("t1_version", cond, 0), ensure_ascii=False))
    elif what == "list":
        out = open(os.path.join(HERE, os.environ.get("BENCH_OUT", "results.jsonl")), "a")
        for item in sys.argv[2].split(","):
            task, cond, rep = item.split(":")
            row = run(task, cond, int(rep))
            out.write(json.dumps(row, ensure_ascii=False) + "\n"); out.flush()
            print(task, cond, rep, row.get("ok"), row.get("cost_usd"), row.get("turns"), row.get("wall_s"), flush=True)
    elif what == "one":
        print(json.dumps(run(sys.argv[2], sys.argv[3], int(sys.argv[4])), ensure_ascii=False))
    else:
        reps = int(sys.argv[2]) if len(sys.argv) > 2 else 2
        out = open(os.path.join(HERE, os.environ.get("BENCH_OUT", "results.jsonl")), "a")
        only = sys.argv[3].split(",") if len(sys.argv) > 3 else list(TASKS)
        for rep in range(1, reps + 1):
            for task in only:
                for cond in ("without", "with"):
                    row = run(task, cond, rep)
                    out.write(json.dumps(row, ensure_ascii=False) + "\n"); out.flush()
                    print(task, cond, rep, row.get("ok"), row.get("cost_usd"), row.get("turns"), row.get("wall_s"), flush=True)
