---
description: Board status: chip, port, and which project files are out of date
allowed-tools: Bash(python3:*)
---
What the MicroPython board reports right now:

!`python3 "${CLAUDE_PLUGIN_ROOT}/bin/mpywb" status 2>&1 || true`

Sum this up for the user in a few short lines, in their language: which board and port, and which files are
out of date and on which side. If no board answered, say so and what to check (cable, port). Don't call tools.
