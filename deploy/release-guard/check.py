"""Offline CI lint for direct production switches. Local Docker tests stay allowed."""
import re
import subprocess
from pathlib import Path


def unsafe(source):
    source = re.sub(r"(?m)^[ \t]*(?:#|//).*", "", source)
    text = re.sub(r"""["'\[\],]""", " ", source.replace("\\\n", " "))
    text = re.sub(r"[ \t]+", " ", text)
    return bool(re.search(
        r"\b(?:docker[- ]compose|compose|dc)\b[^\n]{0,300}?\b(?:up|down|stop|restart|rm|kill|start|create|pause|unpause)\b"
        r"|\bdocker (?:container )?(?:restart|kill|stop|rm|rename|pause|unpause|start)\b"
        r"|--force-recreate|/containers/[^/ ]+/(?:stop|restart|kill)", text))


def main():
    bad = []
    for name in subprocess.check_output(["git", "ls-files", "-z"], text=True).split("\0"):
        p = Path(name)
        if not p.is_file() or p.suffix not in (".py", ".sh", ".service", ".yml", ".yaml", ".js", ".ts", ".mjs"):
            continue
        if name in ("deploy/web-release/handoff.py", "deploy/release-guard/check.py",
                    "deploy/release-guard/test_guard.py"):
            continue
        source = p.read_text()
        production = name.startswith("deploy/") or re.search(
            r"autohot-server|/root/myhot|aihot-(?:api|web|worker|db)-1|autohot-local|autohot\.tech", source)
        if production and unsafe(source):
            bad.append(name)
    if bad:
        raise SystemExit("Use autohot-release for production: " + ", ".join(bad))


if __name__ == "__main__":
    main()
