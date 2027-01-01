"""Root-only authorization. Never accept an image, path or flag from the SSH client."""
import argparse
import json
import os
from pathlib import Path
import re
import secrets
import signal
import time

import handoff as h

STORE = Path("/var/lib/autohot-permits")


def path(ticket):
    h.require(re.fullmatch("[0-9a-f]{32}", ticket), "invalid permit")
    return STORE / (ticket + ".json")


def load(ticket):
    data = json.loads(path(ticket).read_text())
    h.require(data["version"] == str(h.HERE) and time.time() < data["expires"], "expired permit")
    return data


def issue(args):
    role = args.service
    state = h.snapshot()
    before = state[role]["image"]
    h.require(args.expected == before, "base changed")
    candidate = args.candidate or before
    if args.candidate:
        h.require(re.fullmatch("sha256:[0-9a-f]{64}", candidate) and candidate != before
                  and h.image(candidate) == candidate, "need distinct verified local image ID")
    mode = "preview" if args.preview else "canary" if args.canary else "candidate"
    ticket = secrets.token_hex(16)
    data = dict(role=role, expected=before, candidate=candidate, mode=mode,
                baseline=h.fingerprint(state), version=str(h.HERE), expires=int(time.time()) + 900)
    with path(ticket).open("x") as file:
        json.dump(data, file)
    return ticket


def execute(ticket):
    data = load(ticket)
    # Consume under the same lock as the canonical release. Never retry after an uncertain outcome.
    path(ticket).rename(path(ticket).with_suffix(".used"))
    print("permit", ticket[:8], data["role"], data["mode"], flush=True)
    h.release(data["expected"], data["candidate"], data["mode"] != "candidate",
              data["mode"] == "preview", data["role"], baseline=data["baseline"])


def main():
    parser = argparse.ArgumentParser()
    actions = parser.add_subparsers(dest="action", required=True)
    grant = actions.add_parser("issue")
    grant.add_argument("--service", choices=("web", "api"), required=True)
    grant.add_argument("--expected", required=True)
    mode = grant.add_mutually_exclusive_group(required=True)
    mode.add_argument("--preview", action="store_true")
    mode.add_argument("--canary", action="store_true")
    mode.add_argument("--candidate")
    for name in ("execute", "revoke"):
        actions.add_parser(name).add_argument("ticket")
    args = parser.parse_args()
    h.require(os.geteuid() == 0, "administrator required")
    os.umask(0o077)
    os.chdir(h.ROOT)
    def interrupted(*_):
        raise InterruptedError("release interrupted")
    signal.signal(signal.SIGTERM, interrupted)
    with h.release_lock():
        if args.action == "issue":
            print(issue(args))
        elif args.action == "revoke":
            path(args.ticket).rename(path(args.ticket).with_suffix(".revoked"))
        else:
            execute(args.ticket)


if __name__ == "__main__":
    main()
