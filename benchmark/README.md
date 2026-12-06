# Benchmark: Claude Code with and without MPY Workbench

Seven tasks on an ESP32-C3 (MicroPython 1.29), each run twice without the plugin and twice with it, with Claude Code (Opus 5.5) headless and claude.ai connectors off in both. The summary is on the site (section "Benchmark").

- `results.jsonl`: every run (cost, time, turns, tokens, Claude's last message and the check).
- `results-trimmed-plugin.jsonl`: the four costliest tasks again with the plugin after its skill and descriptions were shortened.
- `t7/`: the CPython library the porting task starts from.

```bash
CLAUDE_BIN=/path/to/claude MPY_PORT=/dev/cu.usbmodem1101 python3 bench.py run 2
```

`bench.py` erases every file on the board before each run. Back up your files first.

An earlier version of these results left claude.ai connectors on only in the "with" runs. Claude Code then announced every connector's tools the first time it loaded one of the plugin's, so the plugin looked 61% more expensive. With both sides equal it is 6%.
