"""One local request per systemd socket connection, with a fixed release command."""
import json
import pwd
import re
import socket
import struct
import subprocess
import sys

sys.path.insert(0, "/opt/autohot-release/current/web-release")
import permit

USER = "autohot-publish"
LAUNCH = "/usr/local/sbin/autohot-release"


def handle(cmd):
    if cmd == b"recent":
        entries = []
        for folder in sorted(permit.h.STATE.iterdir(), reverse=True):
            if not re.fullmatch("[0-9]{14}-[a-f0-9]{8}", folder.name):
                continue
            result = "rollback" if (folder/"rollback.json").exists() else "after"
            if not (folder/(result + ".json")).exists():
                continue
            before = json.loads((folder/"before.json").read_text())
            after = json.loads((folder/(result + ".json")).read_text())
            for role in ("web", "api"):
                if before[role]["id"] != after[role]["id"]:
                    entries.append(f"{folder.name[:14]} {role} {result}")
            if len(entries) >= 5:
                break
        return b"OK " + (" | ".join(entries[:5]) or "no recorded switches").encode()
    if re.fullmatch(rb"propose (web|api) sha256:[a-f0-9]{64} sha256:[a-f0-9]{64}", cmd):
        # Untrusted references, not approvals. Only the administrator can issue a permit.
        print(cmd.decode(), file=sys.stderr, flush=True)
        return b"OK recorded for review"
    if cmd == b"status":
        output = subprocess.check_output(
            ["/usr/bin/docker", "inspect", "--type", "container", "-f",
             "{{.Name}} {{.Image}} {{.State.Status}} {{.State.Health.Status}}",
             "aihot-web-1", "aihot-api-1"], timeout=8, stderr=subprocess.DEVNULL)
        rows = output.splitlines()
        if len(rows) == 2 and all(re.fullmatch(rb"/aihot-(web|api)-1 sha256:[a-f0-9]{64} [a-z]+ [a-z]+", row)
                                  for row in rows):
            return b"OK " + b" | ".join(rows)
        return b"UNAVAILABLE"
    if not re.fullmatch(b"run [0-9a-f]{32}", cmd):
        return b"DENIED"
    ticket = cmd[4:].decode()
    permit.load(ticket)
    result = subprocess.run([LAUNCH, "--permit", ticket], stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1100)
    return b"OK completed" if result.returncode == 0 else b"FAILED"


def main():
    with socket.fromfd(0, socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(4)
        _, uid, _ = struct.unpack("3i", client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        if uid != pwd.getpwnam(USER).pw_uid:
            return
        cmd = client.makefile("rb").read(160)
        try:
            reply = handle(cmd)
        except (ValueError, KeyError, RuntimeError, OSError, subprocess.SubprocessError):
            reply = b"DENIED"
        print("publish", uid, "status" if cmd == b"status" else "request", reply.split()[0].decode(),
              file=sys.stderr, flush=True)
        client.sendall(reply + b"\n")


if __name__ == "__main__":
    main()
