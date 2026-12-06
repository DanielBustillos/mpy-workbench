import json
import os
import os.path
from datetime import datetime, timezone


class Journal:
    """Append-only JSON-lines journal kept under `folder`."""

    def __init__(self, folder):
        self.folder = folder
        os.makedirs(folder, exist_ok=True)
        self.path = os.path.join(folder, "journal.jsonl")

    def write(self, event, **data):
        rec = {"event": event, **data}
        with open(self.path, "a") as f:
            f.write(json.dumps(rec, sort_keys=True, separators=(",", ":")) + "\n")
        return rec

    def read(self):
        if not os.path.exists(self.path):
            return []
        with open(self.path) as f:
            return [json.loads(line) for line in f if line.strip()]

    def clear(self):
        if os.path.exists(self.path):
            os.remove(self.path)

    @staticmethod
    def stamp(seconds):
        return datetime.fromtimestamp(seconds, tz=timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
