import re
from dataclasses import dataclass, field
from typing import Dict, List

_LINE = re.compile(r"^\s*(?P<key>[A-Za-z_][\w.]*)\s*=\s*(?P<value>.*?)\s*$")
_SECTION = re.compile(r"^\s*\[(?P<name>[^\]]+)\]\s*$")


@dataclass
class Config:
    name: str = "msched"
    tick_ms: int = 100
    jobs: Dict[str, Dict[str, str]] = field(default_factory=dict)
    tags: List[str] = field(default_factory=list)

    def job_names(self) -> List[str]:
        return sorted(self.jobs)


def _value(text: str):
    text = text.removesuffix(";").strip()
    if text.lower() in ("true", "false"):
        return text.lower() == "true"
    try:
        return int(text, 0)
    except ValueError:
        pass
    try:
        return float(text)
    except ValueError:
        return text.strip('"')


def parse(text: str) -> Config:
    cfg = Config()
    section = None
    for raw in text.splitlines():
        line = raw.split("#", 1)[0]
        if not line.strip():
            continue
        if m := _SECTION.match(line):
            section = m.group("name").strip()
            if section.startswith("job:"):
                cfg.jobs.setdefault(section.removeprefix("job:"), {})
            continue
        m = _LINE.match(line)
        if not m:
            raise ValueError(f"bad line: {raw!r}")
        key, value = m["key"], _value(m["value"])
        if section is None:
            if key == "tags":
                cfg.tags = [t.strip() for t in str(value).split(",") if t.strip()]
            else:
                setattr(cfg, key, value)
        elif section.startswith("job:"):
            cfg.jobs[section.removeprefix("job:")][key] = value
    return cfg


def load_config(path: str) -> Config:
    with open(path, encoding="utf-8") as f:
        return parse(f.read())
