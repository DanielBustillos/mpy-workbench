# Benchmark: Claude Code with and without MPY Workbench

Five tasks on an ESP32-C3 (MicroPython 1.29), each run twice without the plugin and twice with it, with Claude Code (Opus 5.5) headless. The summary is on the site (section "Benchmark"); every run is a row in `results.jsonl` (cost, time, turns, tokens, Claude's last message and the check).

```bash
CLAUDE_BIN=/path/to/claude MPY_PORT=/dev/cu.usbmodem1101 python3 bench.py run 2
```

`bench.py` erases every file on the board before each run. Back up your files first.
