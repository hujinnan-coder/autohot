"""Daily label cleanup. No global prune: untagged candidates may still be in flight."""
from datetime import date, timedelta
import fcntl
import os
from pathlib import Path
import re
import subprocess

LOCK = Path("/root/myhot/.release.lock")


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True, timeout=30).strip()


def protected():
    containers = docker("ps", "-aq", "--no-trunc").split()
    if not containers:
        raise RuntimeError("empty container inventory")
    ids = set(docker("inspect", "--type", "container", "-f", "{{.Image}}", *containers).split())
    for ref in ("web-last-good", "web-previous-good", "api-last-good", "api-previous-good", "worker-recovery"):
        ids.add(docker("image", "inspect", "-f", "{{.Id}}", "autohot-local:" + ref))
    return ids


def clean(cutoff, dry):
    initial = protected()
    for line in docker("image", "ls", "--no-trunc", "--format",
                       "{{.Repository}}:{{.Tag}} {{.ID}} {{.CreatedAt}}").splitlines():
        ref, image, created, *_ = line.split()
        if not re.match(r"^(?:autohot-local|aihot-app):(?:release|rollback)-", ref):
            continue
        if date.fromisoformat(created) >= cutoff or image in initial or image in protected():
            continue
        if docker("image", "inspect", "-f", "{{.Id}}", ref) != image:
            raise RuntimeError("changed tag " + ref)
        print("dry" if dry else "untag", ref, image, flush=True)
        if not dry:
            docker("image", "rm", ref)


def main():
    days = max(2, int(os.getenv("KEEP_DAYS", "2")))
    with LOCK.open("r") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print("skip active release")
            return
        if subprocess.run(["pgrep", "-f", r"docker-compose|docker-buildx|docker (build|compose)|buildctl"],
                          stdout=subprocess.DEVNULL).returncode != 1:
            print("skip active build")
            return
        clean(date.today() - timedelta(days=days), os.getenv("DRY", "0") != "0")
        print("label check complete, build cache managed by the P0 timer")


if __name__ == "__main__":
    main()
