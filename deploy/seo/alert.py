"""Consume public patrol snapshots without granting the crawler Docker access."""
import argparse
import fcntl
import json
import re
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path("/var/lib/autohot-seo-alert")
REPORT = Path("/var/lib/autohot-seo/latest.json")
LIMIT = timedelta(hours=7)
STALE = "巡检报告缺失、异常或超过 7 小时"
SEND = """
import { readFileSync } from "node:fs";
import { sendAlert } from "./packages/backend/src/notify/feishu.ts";
const lines = JSON.parse(readFileSync(0, "utf8"));
try {
  console.log(await sendAlert("AUTOHOT SEO 巡检", lines));
} catch {
  process.exitCode = 1;
}
"""


def route(path):
    if re.fullmatch(r"/daily/\d{4}-\d{2}-\d{2}", path):
        return "/daily/*"
    for prefix in ("/items/", "/story/", "/stories/day/"):
        if path.startswith(prefix):
            return prefix + "*"
    if not re.fullmatch(r"[a-zA-Z0-9/?.=&_-]{1,100}", path):
        raise ValueError("unexpected route")
    return path


def problem(item):
    reason = item["reason"].split(" × ")[0]
    if reason.startswith("HTTP "):
        reason = "HTTP 错误"
    elif not re.fullmatch(r"[\u4e00-\u9fffA-Za-z0-9 、.]{1,80}", reason):
        reason = "抓取或解析异常"
    return route(item["path"]) + " " + reason


def evaluate(state, report, now):
    previous = set(state.get("previous", []))
    active = set(state.get("active", []))
    sent = set(state.get("sent", []))
    last = datetime.fromisoformat(state["at"]) if "at" in state else None
    try:
        at = datetime.fromisoformat(report["at"])
        if last and at < last and now - last <= LIMIT:
            return []
        if not timedelta() <= now - at <= LIMIT or (last and at < last):
            raise ValueError("stale")
        problems = {problem(x) for x in report["issues"] + report["warnings"]}
        checked = {route(p) for p in report["pages"]}
        if not problems and ("/" not in checked or len(report["maps"]) < 7):
            raise ValueError("incomplete")
    except (ValueError, KeyError, TypeError, AttributeError):
        active.add(STALE)
    else:
        active.discard(STALE)
        if at != last:
            # A missing sample or failed request cannot establish recovery.
            if not report["issues"]:
                active = {p for p in active if p in problems or
                          (p.split()[0].endswith("/*") and p.split()[0] not in checked)}
            if last and at - last <= LIMIT:
                active.update(previous & problems)
            state.update(at=report["at"], previous=sorted(problems))
    state["active"] = sorted(active)
    local = now.astimezone(timezone(timedelta(hours=8)))
    if local.hour < 8 or active == sent:
        return []
    lines = []
    for name, keys in (("异常", active - sent), ("恢复", sent - active)):
        if keys:
            lines.append(f"{name} {len(keys)} 项")
            lines.extend(sorted(keys)[:5])
    if active - sent:
        lines.append("请检查对应页面或巡检记录，持续期间不重复提醒。")
    return lines + ["详情见服务器 autohot-seo.service 日志"]


def deliver(lines):
    try:
        result = subprocess.run(["docker", "exec", "-i", "aihot-worker-1", "node",
                                 "--input-type=module", "-e", SEND],
                                input=json.dumps(lines), capture_output=True, text=True, timeout=50)
    except OSError:
        return "unavailable"
    except subprocess.TimeoutExpired:
        return "unknown"
    return result.stdout.strip().split("\n")[-1] if not result.returncode else "unknown"


def process(state, report, now, save, send):
    lines = evaluate(state, report, now)
    if "inflight" in state:
        save(state)
        raise RuntimeError("SEO alert delivery uncertain, reconcile inflight before resuming")
    if not lines:
        save(state)
        return
    # A direct webhook has no idempotency key. Never replay an ambiguous request.
    state["inflight"] = state["active"]
    save(state)
    status = send(lines)
    if status == "sent":
        state["sent"] = state.pop("inflight")
    elif status in ("disabled", "unavailable"):
        del state["inflight"]
    save(state)
    if status != "sent":
        raise RuntimeError("SEO alert not confirmed, inspect channel and state")
    print("SEO alert sent")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    path = ROOT / "state.json"

    def save(state):
        temp = path.with_suffix(".tmp")
        temp.write_text(json.dumps(state, ensure_ascii=False))
        temp.replace(path)

    with (ROOT / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = json.loads(path.read_text()) if path.exists() else {}
        try:
            with REPORT.open("rb") as source:
                report = json.loads(source.read(1024 * 1024))
        except (OSError, ValueError):
            report = {}
        now = datetime.now(timezone.utc)
        if args.dry_run:
            print(evaluate(state, report, now), "inflight" in state)
            return
        process(state, report, now, save, deliver)
        print("SEO active=%d sent=%d" % (len(state["active"]), len(state.get("sent", []))))


if __name__ == "__main__":
    main()
