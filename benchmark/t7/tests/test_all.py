# Runs on the board (exec this file) and on a computer (python3 tests/test_all.py).
# Do not change this file: the library has to pass it as it is.
import sys
if "lib" not in sys.path:
    sys.path.insert(0, "lib")

from msched import load_config, Scheduler, Stats, Journal
from msched.config import parse
from msched.stats import fib

RESULTS = []


def check(name, cond):
    RESULTS.append((name, bool(cond)))
    print(("PASS " if cond else "FAIL ") + name)


def run(name, fn):
    try:
        fn()
    except Exception as e:
        RESULTS.append((name, False))
        print("FAIL %s: %s: %s" % (name, type(e).__name__, e))


CFG = """
# global
name = greenhouse
tick_ms = 0x40
tags = a, b ,c

[job:water]
every = 300
pin = 5
enabled = true

[job:log]
every = 60
ratio = 0.5;
label = "temp log"
"""


def t_config():
    c = parse(CFG)
    check("config name", c.name == "greenhouse")
    check("config hex", c.tick_ms == 64)
    check("config tags", c.tags == ["a", "b", "c"])
    check("config jobs", c.job_names() == ["log", "water"])
    check("config types", c.jobs["water"] == {"every": 300, "pin": 5, "enabled": True})
    check("config float and quotes", c.jobs["log"]["ratio"] == 0.5 and c.jobs["log"]["label"] == "temp log")
    try:
        parse("this is not valid")
        check("config bad line", False)
    except ValueError:
        check("config bad line", True)


def t_file_config():
    with open("cfg_test.ini", "w") as f:
        f.write(CFG)
    c = load_config("cfg_test.ini")
    import os
    os.remove("cfg_test.ini")
    check("config from file", c.tick_ms == 64 and len(c.jobs) == 2)


def t_scheduler():
    s = Scheduler()
    seen = []
    s.add("b", lambda: seen.append("b"), at=10)
    s.add("a", lambda: seen.append("a"), at=10)
    s.add("tick", lambda: seen.append("t"), at=0, every=4)
    check("pending order", s.pending() == ["tick", "b", "a"])
    s.run_until(10)
    check("run order", seen == ["t", "t", "t", "b", "a"])
    check("now", s.now == 10)

    def boom():
        raise RuntimeError("no sensor")
    s.add("bad", boom, at=1)
    h = s.run_until(12)
    check("failure recorded", (11, "bad", "RuntimeError: no sensor") in h)
    check("repeating job kept", "tick" in s.pending() and "bad" not in s.pending())


def t_stats():
    st = Stats(window=3)
    for name, v in [("x", 1), ("y", 9), ("x", 4), ("x", 2), ("y", 7)]:
        st.add(name, v)
    s = st.summary()
    check("stats window", s["n"] == 3 and s["min"] == 2 and s["max"] == 7)
    check("stats mean", s["mean"] == 4.33)
    check("stats median", s["median"] == 4)
    check("stats top", s["top"] == "x")
    check("fib", fib(30) == 832040)


def t_journal():
    j = Journal("data/msched")
    j.clear()
    j.write("start", job="water", n=1)
    j.write("stop", job="water", ok=True)
    rows = j.read()
    check("journal rows", rows == [{"event": "start", "job": "water", "n": 1}, {"event": "stop", "job": "water", "ok": True}])
    with open(j.path) as f:
        first = f.readline().strip()
    check("journal compact sorted", first == '{"event":"start","job":"water","n":1}')
    check("journal stamp", Journal.stamp(1700000000) == "2023-11-14 22:13:20")
    j.clear()
    check("journal clear", j.read() == [])


for name, fn in [("config", t_config), ("file config", t_file_config), ("scheduler", t_scheduler),
                 ("stats", t_stats), ("journal", t_journal)]:
    run(name, fn)

failed = [n for n, ok in RESULTS if not ok]
print("%d passed, %d failed" % (len(RESULTS) - len(failed), len(failed)))
if not failed:
    print("ALL PASSED")
