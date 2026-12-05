---
description: Make the board match the project (shows what would change first)
allowed-tools: Bash(python3:*)
---
What differs between the project and the board:

!`python3 "${CLAUDE_PLUGIN_ROOT}/bin/mpywb" sync --dry-run 2>&1 || true`

If nothing differs, say the board is up to date. If a file was changed ON THE BOARD (or on both sides), the
sync would overwrite that change: list those files and ask the user before syncing. Otherwise call the sync
tool (never with delete=true unless the user asks) and say what was uploaded.
