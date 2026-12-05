---
description: Run a file on the board (uploads what changed first)
argument-hint: "[file, default main.py]"
---
Run `$ARGUMENTS` on the MicroPython board with the run_file tool (if no file was given: the file open or just
edited, else main.py). Then show the user the output, and for a traceback, the line that failed and a likely
fix. Don't edit files unless the user asks.
