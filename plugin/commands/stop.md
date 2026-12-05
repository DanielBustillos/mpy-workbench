---
description: Stop the program running on the board (Ctrl-C)
allowed-tools: Bash(python3:*)
---
!`python3 "${CLAUDE_PLUGIN_ROOT}/bin/mpywb" stop 2>&1 || true`

Tell the user in one line, in their language, what happened (above). Don't call tools.
