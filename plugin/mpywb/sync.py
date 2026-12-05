"""Keeps the board in step with the project folder, like the VS Code extension does.
Pure logic (which files, which are ignored, what differs): no board needed, so it is
unit-tested. The board work is in tools.py.

Ignore rules come from the same file the extension uses, .mpy-workbench/.mpyignore, and
from .mpyignore at the project root. One glob per line, # for comments:
  *.md        any .md file          docs/       the docs folder
  /secret.py  only at the root      **/test_*   test files anywhere
"""
import hashlib
import os
import re

# The extension's defaults, plus folders that never belong on a board
DEFAULT_IGNORE = [
    ".git/", ".hg/", ".svn/", ".vscode/", ".idea/", ".claude/", ".mpy-workbench/",
    "node_modules/", "dist/", "out/", "build/", "__pycache__/", ".venv/", "venv/",
    ".DS_Store", "*.pyc", ".mpyignore", ".gitignore",
]
IGNORE_FILES = (os.path.join(".mpy-workbench", ".mpyignore"), ".mpyignore")


def glob_to_regex(pattern):
    """Same rules as the extension's globToRegExp (src/sync.ts)."""
    p = pattern.strip()
    anchored = p.startswith("/")
    if anchored:
        p = p[1:]
    p = re.sub(r"([.+^${}()|\[\]\\])", r"\\\1", p)
    p = p.replace("**", "\0").replace("*", "[^/]*").replace("?", "[^/]").replace("\0", ".*")
    trailing = p.endswith("/")
    core = p[:-1] if trailing else p
    return re.compile(("^" if anchored else "(^|.*/)") + core + ("(?:/.*)?$" if trailing else "$"))


def load_ignore(project):
    patterns = list(DEFAULT_IGNORE)
    for name in IGNORE_FILES:
        try:
            with open(os.path.join(project, name), encoding="utf-8") as f:
                patterns += [l.strip() for l in f if l.strip() and not l.strip().startswith("#")]
        except OSError:
            pass
    regs = [glob_to_regex(p) for p in patterns]

    def ignored(rel, is_dir=False):
        rel = rel.replace("\\", "/").strip("/")
        if is_dir:
            rel += "/"
        return any(r.search(rel) or r.search(rel.rstrip("/")) for r in regs)

    return ignored


def local_files(project, ignored=None):
    """{project-relative path: absolute path} of the files that belong on the board."""
    ignored = ignored or load_ignore(project)
    out = {}
    for root, dirs, files in os.walk(project):
        rel_root = os.path.relpath(root, project).replace(os.sep, "/")
        rel_root = "" if rel_root == "." else rel_root + "/"
        dirs[:] = sorted(d for d in dirs if not ignored(rel_root + d, True))
        for f in sorted(files):
            rel = rel_root + f
            if not ignored(rel):
                out[rel] = os.path.join(root, f)
    return out


def file_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(65536), b""):
            h.update(block)
    return h.hexdigest()


def compare(local_hashes, board_hashes, board_files, ignored=lambda rel, is_dir=False: False):
    """What differs between the project and the board.
    local_hashes: {rel: sha}; board_hashes: {"/rel": sha | None | ""} for those files;
    board_files: every file path on the board ("/rel"). Board files that the ignore
    rules cover (e.g. boot.py if listed) are not reported as board-only.
    Returns {"same", "differs", "local_only", "board_only", "unknown"} → sorted lists of rel paths."""
    res = {"same": [], "differs": [], "local_only": [], "board_only": [], "unknown": []}
    for rel, sha in local_hashes.items():
        b = board_hashes.get("/" + rel)
        if b is None:
            res["local_only"].append(rel)
        elif b == "":
            res["unknown"].append(rel)
        elif b == sha:
            res["same"].append(rel)
        else:
            res["differs"].append(rel)
    for path in board_files:
        rel = path.lstrip("/")
        if rel not in local_hashes and not ignored(rel):
            res["board_only"].append(rel)
    for k in res:
        res[k].sort()
    return res


# What the board and the project held the last time they matched, so a file that now
# differs can be told apart: changed in the project, changed on the board, or both.
SYNCED_FILE = os.path.join(".mpy-workbench", "synced.json")


def load_synced(project):
    """{board path: [sha256, size]} of each file the last time the board and the project had the same bytes."""
    import json

    try:
        with open(os.path.join(project, SYNCED_FILE), encoding="utf-8") as f:
            data = json.load(f)
        return {k: [v[0], int(v[1])] for k, v in data.items()
                if isinstance(v, list) and len(v) == 2 and isinstance(v[0], str) and isinstance(v[1], int)}
    except (OSError, ValueError, AttributeError):
        return {}


def save_synced(project, updates=None, removed=()):
    """Records files that now match ({board path: [sha256, size]}) and forgets removed ones. Never raises."""
    import json

    data = load_synced(project)
    new = dict(data)
    new.update(updates or {})
    for path in removed:
        new.pop(path, None)
    if new == data:
        return
    path = os.path.join(project, SYNCED_FILE)
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(new, f, separators=(",", ":"), sort_keys=True)
        os.replace(tmp, path)
    except OSError:
        pass


def changes(c, local_hashes, board_hashes, synced):
    """Which side changed since the last sync, for each file compare() did not find the same.
    Returns {rel: reason}; reason is one of:
      project_changed  the project copy changed, the board still has the last synced copy
      board_changed    the board copy changed, the project still has the last synced copy
      both_changed     both changed since the last sync
      no_record        differs, but no earlier sync from this project is known
      new_in_project   only in the project and never synced: new
      deleted_on_board only in the project, but it was synced before: deleted from the board
      new_on_board     only on the board and never synced from this project
      deleted_in_project only on the board, but it was synced before: deleted from the project"""
    out = {}
    for rel in c["differs"]:
        last = synced.get("/" + rel)
        local, board = local_hashes.get(rel), board_hashes.get("/" + rel)
        if not last:
            out[rel] = "no_record"
        elif board == last:
            out[rel] = "project_changed"
        elif local == last:
            out[rel] = "board_changed"
        else:
            out[rel] = "both_changed"
    for rel in c["local_only"]:
        out[rel] = "deleted_on_board" if ("/" + rel) in synced else "new_in_project"
    for rel in c["board_only"]:
        out[rel] = "deleted_in_project" if ("/" + rel) in synced else "new_on_board"
    return out
