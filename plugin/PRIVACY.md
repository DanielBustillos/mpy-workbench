# Privacy policy: MPY Workbench plugin

_Last updated: December 4, 2026_

The MPY Workbench plugin runs entirely on your computer. It collects nothing, has no
account, no analytics and no telemetry, and sends nothing to its author or to any server
run by its author.

## What it does with your data

- **Your project files** are read on your computer and copied over USB to the
  MicroPython board you plugged in. They go nowhere else.
- **The board's output** (what your program prints, tracebacks, file listings) is passed
  to Claude in the conversation, like any other tool result.
- **The VS Code extension link**: when the MPY Workbench extension holds the board, the
  plugin talks to it on `127.0.0.1` (this computer only), with a random token stored in
  `~/.mpy-workbench/links/`, readable only by your user.

## Network

The only network access is the first time the plugin runs, if `mpremote` (MicroPython's
official tool) is not installed: it downloads it from the Python Package Index
(`pypi.org`, `files.pythonhosted.org`) with `pip`. PyPI's own privacy policy applies to
that download.

## Contact

Questions: [open an issue](https://github.com/DanielBustillos/mpy-workbench/issues).
