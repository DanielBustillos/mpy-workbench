"""Builds mcpb/out/mpy-workbench-<version>.mcpb, a one-click MCP bundle for Claude Desktop.

    python3 mcpb/build.py

Copies the plugin's mpywb package next to server.py, writes manifest.json and
pyproject.toml with the plugin's version, and packs them with the mcpb CLI (npx).
"""
import json
import os
import shutil
import subprocess
import sys
import tomllib

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
PLUGIN = os.path.join(ROOT, "plugin")
BUILD = os.path.join(HERE, "build")
DIST = os.path.join(HERE, "out")


def main():
    with open(os.path.join(PLUGIN, "pyproject.toml"), "rb") as f:
        project = tomllib.load(f)["project"]
    version = project["version"]
    shutil.rmtree(BUILD, ignore_errors=True)
    os.makedirs(BUILD)
    shutil.copytree(os.path.join(PLUGIN, "mpywb"), os.path.join(BUILD, "mpywb"),
                    ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    shutil.copy(os.path.join(HERE, "server.py"), BUILD)
    icon = os.path.join(BUILD, "icon.png")
    shutil.copy(os.path.join(PLUGIN, ".claude-plugin", "icon.png"), icon)
    if shutil.which("sips"):  # macOS: 512 px is plenty for the install dialog
        subprocess.run(["sips", "-Z", "512", icon], check=True, capture_output=True)
    shutil.copy(os.path.join(ROOT, "LICENSE"), BUILD)
    with open(os.path.join(HERE, "manifest.json")) as f:
        manifest = json.load(f)
    manifest["version"] = version
    with open(os.path.join(BUILD, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=2, ensure_ascii=False)
        f.write("\n")
    with open(os.path.join(BUILD, "pyproject.toml"), "w") as f:
        f.write('[project]\nname = "mpy-workbench-mcpb"\nversion = "%s"\nrequires-python = ">=3.10"\n'
                'dependencies = %s\n' % (version, json.dumps(project["dependencies"])))
        # uv resolves for every Python the range allows; mpremote's dependencies need 3.10+
    os.makedirs(DIST, exist_ok=True)
    out = os.path.join(DIST, "mpy-workbench-%s.mcpb" % version)
    npx = shutil.which("npx") or "npx"
    subprocess.run([npx, "--yes", "@anthropic-ai/mcpb", "validate", os.path.join(BUILD, "manifest.json")], check=True)
    subprocess.run([npx, "--yes", "@anthropic-ai/mcpb", "pack", BUILD, out], check=True)
    print(out)


if __name__ == "__main__":
    sys.exit(main())
