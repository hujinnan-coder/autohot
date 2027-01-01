"""One-shot handoff for AUTOHOT's IPv4 Docker origin. Run via systemd-run."""
import argparse
import contextlib
import fcntl
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import subprocess
import time
import signal
import uuid

ROOT = Path("/root/myhot")
STATE = Path("/var/lib/autohot-web-release")
HERE = Path(__file__).resolve().parent
WEB = "aihot-web-1"
TABLE = "autohot_web_handoff"
NET = "aihot_default"


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def run(*args, data=None, timeout=60):
    return subprocess.run(args, input=data, text=True, stdout=subprocess.PIPE,
                          check=True, timeout=timeout).stdout.strip()


def info(name):
    return json.loads(run("docker", "inspect", "--type", "container", name))[0]


def image(tag):
    return run("docker", "image", "inspect", "-f", "{{.Id}}", tag)


def compose(chain, *args, timeout=60):
    flags = [v for path in chain for v in ("-f", str(path))]
    return run("docker", "compose", "-p", "aihot", *flags, *args, timeout=timeout)


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def snapshot():
    state = {}
    for role in ("web", "api", "worker", "db", "setup"):
        c = info("aihot-" + role + "-1")
        labels = c["Config"]["Labels"]
        files = labels["com.docker.compose.project.config_files"].split(",")
        require(labels["com.docker.compose.project"] == "aihot" and
                labels["com.docker.compose.service"] == role and
                files[0] == str(ROOT/"docker-compose.yml"), "unexpected project or chain")
        require(c["State"]["Status"] == ("exited" if role == "setup" else "running") and
                c["State"].get("Health", {}).get("Status", "healthy") == "healthy", role + " state")
        # --no-deps never starts other services. Record both IDs to catch concurrent retags.
        tagged = image(c["Config"]["Image"])
        if role == "web":
            require(tagged == c["Image"], "web tag drift")
        elif tagged != c["Image"]:
            print(role, "tag differs from running image, leaving untouched", flush=True)
        require(compose(files, "config", "--hash", role).split()[-1] ==
                labels["com.docker.compose.config-hash"], role + " compose drift")
        state[role] = dict(id=c["Id"], tagged=tagged, image=c["Image"], files=files, hashes=[digest(p) for p in files])
    state["checks"] = [digest(ROOT/"deploy"/name) for name in ("check-image.sh", "check-retired.mjs")]
    return state


def verify_web():
    web = info(WEB)
    require(web["HostConfig"]["PortBindings"] == {"3000/tcp": [{"HostIp": "", "HostPort": "80"}]}
            and web["HostConfig"]["NetworkMode"] == NET, "unsupported Web ingress")
    require(any(m["Destination"] == "/check-retired.mjs" and not m["RW"] for m in web["Mounts"])
            and "check-retired.mjs" in str(web["Config"]["Entrypoint"]), "retired check missing")
    require(set(run("docker", "diff", WEB).splitlines()) <= {"A /check-retired.mjs"}, "live Web edits")
    require("docker" in run("lsof", "-nP", "-iTCP:80", "-sTCP:LISTEN"), "unexpected port owner")
    run("docker", "exec", WEB, "grep", "-iw", "00000000:0BB8", "/proc/net/tcp")
    run("docker", "exec", WEB, "node", "-e",
        "if(!process.env.ORIGIN_PULL_SECRET || process.env.TRUST_PROXY!=='true') process.exit(1)")


def checked_config(chain):
    service = json.loads(compose(chain, "config", "--format", "json"))["services"]["web"]
    require(any(m.get("source") == "retired-check" for m in service["configs"]), "missing retired-check")
    return service


def check_images(*ids):
    run(ROOT/"deploy/check-image.sh", *ids, timeout=120)


def ready(cid):
    for _ in range(35):
        c = info(cid)
        require(c["State"]["Running"], "candidate stopped")
        if c["State"]["Health"]["Status"] == "healthy":
            return
        time.sleep(1)
    raise RuntimeError("Web not healthy")


def smoke(cid):
    result = run("docker", "exec", "-i", "-w", "/app", cid, "node", "--input-type=module-typescript",
                 "-", "--base", "http://127.0.0.1:3000", data=(HERE/"smoke.ts").read_text(), timeout=100)
    require("all checks passed" in result, "smoke incomplete")
    print("smoke", cid[:12], result.count("✓"), flush=True)


def assets(cid):
    # Existing tabs may still request chunks from before this release.
    return set(run("docker", "exec", cid, "sh", "-ec",
                   "cd apps/web/build/client/assets && sha256sum *.js *.css").splitlines())


def origin():
    routes = json.loads(run("ip", "-j", "-4", "route", "get", "1.1.1.1"))
    require(routes[0]["dev"] == "eth0" and not run("ip", "-6", "route", "show", "default"),
            "ingress changed, check IPv6 and interface")
    return routes[0]["prefsrc"]


def rules(interface, addr, target):
    # One IPv4 destination only. The timed element expires even if the deployer dies.
    require(re.fullmatch("[a-z0-9_-]{1,15}", interface), "unexpected interface")
    addr, target = ipaddress.IPv4Address(addr), ipaddress.IPv4Address(target)
    return f"""create table ip {TABLE}
add set ip {TABLE} origin {{ type ipv4_addr; flags timeout; }}
add element ip {TABLE} origin {{ {addr} timeout 600s }}
add chain ip {TABLE} incoming {{ type nat hook prerouting priority -101; }}
add rule ip {TABLE} incoming iifname "{interface}" ip daddr @origin tcp dport 80 counter dnat to {target}:3000
"""


@contextlib.contextmanager
def divert(interface, addr, target):
    data = rules(interface, addr, target)
    run("nft", "-c", "-f", "-", data=data)
    run("nft", "-f", "-", data=data)
    try:
        yield
    finally:
        run("nft", "delete", "table", "ip", TABLE)


def hits():
    text = run("nft", "list", "chain", "ip", TABLE, "incoming")
    return int(re.search(r"counter packets (\d+)", text)[1])


def public():
    from probe import measure
    sample = measure()
    print(json.dumps(sample), flush=True)
    require(sample["status"] == 200 and sample["curl"] == 0, "public probe failed")


def confirm_traffic():
    # A fresh HTTPS client connection can still reuse the CDN's origin socket.
    for attempt in range(21):
        if attempt:
            time.sleep(1)
        public()
        if hits() > 0:
            return
    raise RuntimeError("no handoff traffic")


def replace(chain, expected):
    compose(chain, "up", "-d", "--no-deps", "--no-build", "--pull", "never",
            "--wait", "--wait-timeout", "55", "web", timeout=85)
    require(info(WEB)["Image"] == expected, "Web image mismatch")
    ready(WEB)


def unchanged(before):
    require(snapshot() == before, "another release detected")
    verify_web()


def release(expected, candidate, canary, preview=False):
    require(all(re.fullmatch("sha256:[0-9a-f]{64}", i) for i in (expected, candidate)), "full IDs required")
    require(canary == (expected == candidate), "canary uses current image only")
    before = snapshot()
    require(before["web"]["image"] == expected, "base changed")
    verify_web()
    check_images(expected, candidate)
    addr = origin()
    old = before["web"]["files"]
    name = time.strftime("%Y%m%d%H%M%S-") + uuid.uuid4().hex[:8]
    folder = STATE/name
    folder.mkdir(mode=0o700, parents=True)
    (folder/"before.json").write_text(json.dumps(before))
    print("record", folder, "base", expected, "candidate", candidate, flush=True)
    chain = old
    if not canary:
        tag = "autohot-local:release-web-" + name
        run("docker", "tag", candidate, tag)
        override = folder/"web.yml"
        override.write_text(f"services:\n  web:\n    image: {tag}\n")
        # Replace only the override owned by this tool. Never drop another publisher's files.
        last = Path(old[-1])
        managed = last.name == "web.yml" and last.parent.parent == STATE
        chain = (old[:-1] if managed else old) + [str(override)]
        a, b = checked_config(old), checked_config(chain)
        require(image(a.pop("image")) == expected and image(b.pop("image")) == candidate
                and a == b, "non-image change")
    else:
        checked_config(old)
    cid = compose(chain, "run", "-d", "--no-deps", "--rm", "--pull", "never",
                  "--name", "web-transition-" + name, "-p", "127.0.0.1::3000", "web").splitlines()[-1]
    require(re.fullmatch("[a-f0-9]{64}", cid), "missing preview ID")
    try:
        ready(cid)
        c = info(cid)
        require(c["Image"] == candidate and run("docker", "port", cid, "3000/tcp").startswith("127.0.0.1:"),
                "wrong preview")
        require(assets(WEB) <= assets(cid), "missing or changed historical assets")
        smoke(cid)
        unchanged(before)
        target = c["NetworkSettings"]["Networks"][NET]["IPAddress"]
        require(any(f"-d {target}/32 " in line and "--dport 3000 -j ACCEPT" in line
                    for line in run("iptables", "-S", "DOCKER").splitlines()), "preview not published")
        require(TABLE not in run("nft", "list", "tables"), "pending handoff")
        public()
        if preview:
            run("nft", "-c", "-f", "-", data=rules("eth0", addr, target))
            print("preview passed, no traffic changes")
            return
        ready(cid)
        with divert("eth0", addr, target):
            confirm_traffic()
            ready(cid)
            if canary:
                for _ in range(12):
                    time.sleep(1)
                    public()
                smoke(cid)
            else:
                check_images(expected, candidate)
                unchanged(before)
                ready(cid)
                require(image(tag) == candidate, "candidate tag changed")
                run("docker", "tag", expected, "autohot-local:web-last-good")
                try:
                    replace(chain, candidate)
                    verify_web()
                    smoke(WEB)
                except Exception:
                    # Do not roll a concurrent release back.
                    current = run("docker", "ps", "-aq", "--no-trunc", "--filter", "name=^/aihot-web-1$")
                    if current:
                        live = info(current)
                        require(live["Image"] in (candidate, expected) and
                                live["Config"]["Labels"]["com.docker.compose.project.config_files"].split(",")
                                in (old, chain), "foreign Web, rollback stopped")
                    require([digest(p) for p in old] == before["web"]["hashes"] and
                            image(checked_config(old)["image"]) == expected, "rollback configuration changed")
                    check_images(expected)
                    listener = subprocess.run(["lsof", "-nP", "-iTCP:80", "-sTCP:LISTEN"],
                                              capture_output=True, text=True, timeout=5)
                    require(listener.returncode == 1 or "docker" in listener.stdout, "foreign listener")
                    replace(old, expected)
                    smoke(WEB)
                    raise
            print("handoff connections", hits(), flush=True)
        public()
        after = snapshot()
        require(all(after[k] == v for k, v in before.items() if k != "web" or canary) and
                after["web"]["image"] == candidate and after["web"]["files"] == chain, "postflight drift")
        (folder/"after.json").write_text(json.dumps(after))
    finally:
        # Docker stop sends SIGTERM. Web closes idle sockets and drains in-flight requests.
        if TABLE not in run("nft", "list", "tables") and run("docker", "ps", "-q", "--filter", "id=" + cid):
            run("docker", "stop", "-t", "20", cid)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--expected", required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--candidate")
    mode.add_argument("--canary", action="store_true")
    mode.add_argument("--preview", action="store_true")
    args = parser.parse_args()
    def interrupted(*_):
        raise InterruptedError("release interrupted")

    signal.signal(signal.SIGTERM, interrupted)
    os.umask(0o077)
    os.chdir(ROOT)
    with (ROOT/".release.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        release(args.expected, args.candidate or args.expected, args.canary or args.preview, args.preview)
