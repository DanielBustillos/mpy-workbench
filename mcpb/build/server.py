"""MPY Workbench MCP server, as run by the MCP bundle (Claude Desktop)."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

# Optional settings left empty may arrive empty or as the unreplaced "${user_config...}".
for name in ("MPYWB_PORT", "CLAUDE_PROJECT_DIR"):
    value = os.environ.get(name, "")
    if not value.strip() or value.startswith("${"):
        os.environ.pop(name, None)

from mpywb.mcp_server import main  # noqa: E402

if __name__ == "__main__":
    main()
