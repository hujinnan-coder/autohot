"""Reconcile Docker lifecycle changes with completed production handoffs."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import subprocess
import time

ROOT = Path("/var/lib/autohot-release-guard")
RECORDS = Path("/var/lib/autohot-web-release")
LOCK = Path("/root/myhot/.release.lock")
ROLES = ("web", "api", "worker", "db")
SEND = """
import { readFileSync } from "node:fs";
import { sendAlert } from "./packages/backend/src/notify/feishu.ts";
console.log(await sendAlert("AUTOHOT 发布巡检", JSON.parse(readFileSync(0, "utf8"))));
"""


def inspect():
    names = ["aihot-" + r + "-1" for r in ROLES]
    fmt = ('{{.Name}} {{.Id}} {{.Image}} {{.State.StartedAt}} {{.State.Status}} '
           '{{with index .State "Health"}}{{.Status}}{{else}}none{{end}}')
    result = subprocess.run(["docker", "inspect", "--type", "container", "-f", fmt, *names],
                            timeout=12, capture_output=True, text=True)
    if result.returncode and "No such" not in result.stderr:
        raise RuntimeError("Docker inspection unavailable")
    current = {role: ["", "", "", "missing"] for role in ROLES}
    for line in result.stdout.splitlines():
        name, cid, image, started, status, health = line.split()
        role = ROLES[names.index(name.lstrip("/"))]
        current[role] = [cid, image, started, health if status == "running" else status]
    return current


def identity(row):
    return [row["id"], row["image"], row["started"]]


def authorized(previous, current, since, records=RECORDS):
    # Accept only the exact chain of recorded transitions, not every change while locked.
    expected = {r: previous[r][:3] for r in ROLES}
    receipts = [p for pattern in ("*/after.json", "*/rollback.json") for p in records.glob(pattern)
                if p.stat().st_mtime >= since - 2]
    for path in sorted(receipts, key=lambda p: p.stat().st_mtime_ns):
        before = json.loads((path.parent/"before.json").read_text())
        after = json.loads(path.read_text())
        for r in ("web", "api"):
            if identity(before[r]) == expected[r]:
                expected[r] = identity(after[r])
    return {r for r in ROLES if expected[r] == current[r][:3]}


def events(since, now):
    # Bound replay after downtime. Identity comparisons cover missed restarts.
    if since >= now:
        return set()
    args = ["docker", "events", "--since", str(max(since, now - 900)), "--until", str(now),
            "--filter", "type=container", "--format", "{{.Actor.Attributes.name}}"]
    for action in ("die", "stop", "destroy", "restart", "start", "pause", "unpause", "rename"):
        args.extend(["--filter", "event=" + action])
    names = subprocess.check_output(args, timeout=10, text=True).splitlines()
    return {r for r in ROLES if "aihot-" + r + "-1" in names}


def reconcile(state, current, now, records=RECORDS, changes=()):
    previous = state["current"]
    allowed = authorized(previous, current, state["at"], records)
    problems = set()
    for r, row in current.items():
        if r not in allowed or (r in changes and row[:3] == previous[r][:3]):
            problems.add(r)
        if row[3] not in ("healthy", "none"):
            problems.add(r)
    state.update(current=current, at=now)
    if problems:
        state["quiet"] = 0
        state["incident"] = sorted(set(state.get("incident", [])) | problems)
    elif state.get("incident"):
        state["quiet"] += 1
        if state["quiet"] >= 2 and (state.get("sent") or "inflight" in state):
            del state["incident"]
    return sorted(problems)


def deliver(lines):
    result = subprocess.run(["docker", "exec", "-i", "aihot-worker-1", "node",
                             "--input-type=module", "-e", SEND], input=json.dumps(lines),
                            text=True, capture_output=True, timeout=45)
    return result.stdout.strip().split("\n")[-1] if not result.returncode else "unknown"


def notify(state, save, send):
    roles = state.get("incident", [])
    sent = state.get("sent", [])
    if "inflight" in state:
        raise RuntimeError("uncertain delivery, reconcile before retry")
    if roles == sent:
        return
    lines = ["发现未登记的容器变动或服务异常，请核对发布日志" if roles else
             "连续两轮服务正常，未再发现未登记变动", "涉及服务 " + "、".join(roles or sent)]
    state["inflight"] = roles
    save(state)
    status = send(lines)
    if status == "sent":
        state["sent"] = state.pop("inflight")
    elif status == "disabled":
        del state["inflight"]
    save(state)
    if status != "sent":
        raise RuntimeError("inspect release alert channel")


def save(state):
    tmp = ROOT/"state.tmp"
    tmp.write_text(json.dumps(state))
    tmp.replace(ROOT/"state.json")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true", help="read only, never send")
    args = parser.parse_args()
    os.umask(0o077)
    with (ROOT/"watch.lock").open("a") as gate, LOCK.open("r") as lock:
        try:
            fcntl.flock(gate, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            print("busy, deferred")
            return
        path = ROOT/"state.json"
        now = time.time()
        current = inspect()
        state = json.loads(path.read_text()) if path.exists() else dict(current=current, at=now)
        changes = events(state.get("cursor", int(now)), int(now))
        state["cursor"] = int(now)
        problems = reconcile(state, current, now, changes=changes)
        print("release audit", problems, {r: c[3] for r, c in current.items()}, flush=True)
        if args.check:
            if problems:
                raise SystemExit(1)
            return
        save(state)
        fcntl.flock(lock, fcntl.LOCK_UN)
        if current["worker"][3] in ("healthy", "none"):
            notify(state, save, deliver)


if __name__ == "__main__":
    main()
