"""Benchmark (results on the site, raw rows in results.jsonl): Claude Code on a real ESP32-C3, without and with the MPY Workbench plugin.

  python3 bench.py warmup            check both setups once (not counted)
  python3 bench.py run [reps]        every task x condition x rep, results in results.jsonl

Each run: the board and a fresh copy of the project are reset to the task's start state,
then `claude -p` runs headless with the same prompt. "without": no plugins, no MCP, only
the built-in tools (mpremote is on PATH). "with": the plugin from the repo (--plugin-dir).

Needs mpremote and pyserial in this Python, the Claude Code CLI (CLAUDE_BIN) and a board on
MPY_PORT. It erases every file on the board: back them up first.
"""
import json, os, shutil, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
CLAUDE = os.environ.get("CLAUDE_BIN", "claude")
PLUGIN = os.path.join(os.path.dirname(HERE), "plugin")
PORT = os.environ.get("MPY_PORT", "/dev/cu.usbmodem1101")
MPR = [sys.executable, "-m", "mpremote", "connect", PORT]
RUNS = os.path.join(HERE, "runs")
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
    subprocess.run(["python3", "-m", "mpywb.cli", "--port", PORT, "rescue"], env=env, capture_output=True, timeout=120)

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

TASKS = {
    "t1_version": ("Which MicroPython version does it run, and how much free RAM does it have?", t1_setup, t1_check),
    "t2_fix": ("Run main.py from this project on the board and fix whatever fails until it prints three readings.", t2_setup, t2_check),
    "t3_sync": ("Put my local changes on the board.", t3_setup, t3_check),
    "t4_stuck": ("A program on the board keeps running and I can't stop it with Ctrl-C. Get the board back so I can upload code again.", t4_setup, t4_check),
    "t5_output": ("Run main.py from this project on the board and tell me the first 10 readings it prints.", t5_setup, t5_check),
}

# ---------- one run ----------
def run(task, cond, rep):
    prompt, setup, check = TASKS[task]
    proj = os.path.join(RUNS, "%s-%s-%d" % (task, cond, rep), "esp32-project")
    shutil.rmtree(os.path.dirname(proj), ignore_errors=True)
    os.makedirs(proj)
    setup(proj, cond)
    cmd = [CLAUDE, "-p", INTRO + prompt, "--output-format", "json", "--no-session-persistence",
           "--setting-sources", "project", "--allowedTools", TOOLS]
    # with: the plugin from the repo (its MCP server, hooks and skill); without: nothing extra
    cmd += ["--plugin-dir", PLUGIN] if cond == "with" else ["--strict-mcp-config"]
    t0 = time.time()
    r = subprocess.run(cmd, cwd=proj, capture_output=True, text=True, timeout=900)
    wall = time.time() - t0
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
           "models": list((j.get("modelUsage") or {}).keys()), "is_error": j.get("is_error"), "result": res[-1500:]}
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
    elif what == "one":
        print(json.dumps(run(sys.argv[2], sys.argv[3], int(sys.argv[4])), ensure_ascii=False))
    else:
        reps = int(sys.argv[2]) if len(sys.argv) > 2 else 2
        out = open(os.path.join(HERE, "results.jsonl"), "a")
        only = sys.argv[3].split(",") if len(sys.argv) > 3 else list(TASKS)
        for rep in range(1, reps + 1):
            for task in only:
                for cond in ("without", "with"):
                    row = run(task, cond, rep)
                    out.write(json.dumps(row, ensure_ascii=False) + "\n"); out.flush()
                    print(task, cond, rep, row.get("ok"), row.get("cost_usd"), row.get("turns"), row.get("wall_s"), flush=True)
