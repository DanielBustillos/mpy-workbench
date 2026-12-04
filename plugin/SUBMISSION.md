# Publishing the plugin (checklist)

## Anthropic plugin directory

claude.ai/directory/manage → **Submit new** → **Plugin bundle**

- Repository: `DanielBustillos/mpy-workbench`, folder `plugin`
- Name: MPY Workbench
- Short description: Run, upload and debug MicroPython on a USB board (ESP32, Raspberry Pi Pico) from Claude Code.
- Long description:
  Claude writes the code, uploads it to the board, runs it, reads the output and the traceback, and fixes it.
  Works without VS Code and needs only Python (mpremote is installed on first use).
  Keeps the board in step with the project: files Claude edits are uploaded on save, and `diff` / `sync`
  compare the whole project with the board. If the MPY Workbench VS Code extension (0.4.5+) holds the port,
  the plugin shares its connection instead of fighting over it.
- Category: Developer tools / Hardware
- Icon: `plugin/.claude-plugin/icon.png` (1024 px)

## PyPI

```bash
cd plugin && rm -rf dist && uv build && uvx twine check dist/*
uvx twine upload dist/*        # asks for the PyPI token (__token__)
```

## MCP registry (after PyPI)

```bash
cd plugin
mcp-publisher login github     # opens the browser, sign in as DanielBustillos
mcp-publisher publish
```

`server.json` and `pyproject.toml` versions must match the version on PyPI.
