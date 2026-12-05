# Publishing the plugin (checklist)

## Anthropic plugin directory

claude.ai/directory/manage → **Submit new** → **Plugin bundle**

- Repository: `DanielBustillos/mpy-workbench`, folder `plugin`
- Name: MPY Workbench
- Short description: Run, upload and debug MicroPython on a USB board (ESP32, Raspberry Pi Pico) from Claude (Code or Desktop), and install MicroPython on an ESP32.
- Long description:
  Claude writes the code, uploads it to the board, runs it, reads the output and the traceback, and fixes it.
  Installs MicroPython on an ESP32: reads the chip, picks the build that fits, backs up the board's files, flashes
  and puts them back, after the user agrees. Gets back a board a program took over.
  Works without VS Code and needs only Python (mpremote and esptool are installed on first use).
  Keeps the board in step with the project: files Claude edits are uploaded on save, and `diff` / `sync`
  compare the whole project with the board. If the MPY Workbench VS Code extension (0.4.5+) holds the port,
  the plugin shares its connection instead of fighting over it.
- Category: Developer tools / Hardware
- Icon: `plugin/.claude-plugin/icon.png` (1024 px)

## PyPI and the MCP registry (automatic)

`.github/workflows/publish-plugin.yml` publishes both, with no tokens.

One-time setup on pypi.org → Account → Publishing → Add a new pending publisher (GitHub):
project `mpy-workbench`, owner `DanielBustillos`, repository `mpy-workbench`,
workflow `publish-plugin.yml`, environment `pypi`.

Each release: bump the version in `pyproject.toml`, `mpywb/__init__.py`, `server.json`
(both fields) and `.claude-plugin/plugin.json` (`mcpb/manifest.json` gets its version from the build), merge, then:

```bash
git tag plugin-vX.Y.Z && git push origin plugin-vX.Y.Z
```
