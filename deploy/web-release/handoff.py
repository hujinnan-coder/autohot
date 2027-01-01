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
API = "aihot-api-1"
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
        if role in ("web", "api"):
            require(tagged == c["Image"], role + " tag drift")
        elif tagged != c["Image"]:
            print(role, "tag differs from running image, leaving untouched", flush=True)
        require(compose(files, "config", "--hash", role).split()[-1] ==
                labels["com.docker.compose.config-hash"], role + " compose drift")
        state[role] = dict(id=c["Id"], started=c["State"]["StartedAt"], tagged=tagged,
                           image=c["Image"], files=files, hashes=[digest(p) for p in files])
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


def checked_config(chain, role):
    service = json.loads(compose(chain, "config", "--format", "json"))["services"][role]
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


def verify_api():
    api = info(API)
    require(api["HostConfig"]["NetworkMode"] == NET and not api["HostConfig"]["PortBindings"]
            and api["Config"]["Cmd"] == ["node", "apps/api/src/main.ts"]
            and "check-retired.mjs" in str(api["Config"]["Entrypoint"])
            and any(m["Destination"] == "/check-retired.mjs" and not m["RW"] for m in api["Mounts"]),
            "unsupported API configuration")
    require(set(run("docker", "diff", API).splitlines()) <= {"A /check-retired.mjs"}, "live API edits")
    owner = subprocess.run(["lsof", "-nP", "-iTCP:3001", "-sTCP:LISTEN"],
                           capture_output=True, text=True, timeout=5)
    require(owner.returncode == 1 and not owner.stderr, "unexpected host listener on API port")
    run("docker", "exec", API, "grep", "-iw", "00000000:0BB9", "/proc/net/tcp")
    run("docker", "exec", WEB, "node", "-e",
        "if(new URL(process.env.API_BASE_URL).origin !== 'http://api:3001') process.exit(1)")


def external_connections(tcp):
    # Web listens on IPv4. Ignore container-local health probes and completed sockets.
    return sum(1 for row in tcp.splitlines()[1:] if (f := row.split())[1].endswith(":0BB8")
               and not f[2].startswith("0100007F:") and f[3] in ("01", "03", "08", "0C"))


def close_idle(cid):
    # Never signal an old image: SIGUSR2 without a handler terminates Node.
    run("docker", "exec", cid, "node", "-e", r"""
const read = path => require('node:fs').readFileSync(path, 'utf8');
const mask = read('/proc/1/status').match(/^SigCgt:\s*([a-f0-9]+)/mi);
const signal = require('node:os').constants.signals.SIGUSR2;
if (!mask || !(BigInt('0x'+mask[1]) & (1n << BigInt(signal-1))) ||
    !read('apps/web/server.ts').includes('process.on("SIGUSR2", () => server.closeIdleConnections())'))
  throw Error('Web idle drain handler unavailable');
process.kill(1, 'SIGUSR2');
""")


def drain(cid):
    # The CDN may keep using an old socket after new connections have switched.
    deadline = time.monotonic() + 150
    while time.monotonic() < deadline:
        if not external_connections(run("docker", "exec", cid, "cat", "/proc/net/tcp")):
            print("original Web connections drained", flush=True)
            return
        close_idle(cid)
        time.sleep(2)
    raise RuntimeError("old Web connections still active, API left in place")


def stop_preview(cid):
    if TABLE not in run("nft", "list", "tables") and run("docker", "ps", "-q", "--filter", "id=" + cid):
        run("docker", "stop", "-t", "20", cid)


def start_preview(chain, name, *args):
    cid = compose(chain, "run", "-d", "--no-deps", "--rm", "--pull", "never",
                  "--name", name, *args).splitlines()[-1]
    require(re.fullmatch("[a-f0-9]{64}", cid), "missing preview ID")
    return cid


def bridge(chain, name, candidate, stack):
    cid = start_preview(chain, "api-transition-" + name, "api", "node", "--input-type=module",
                        "-e", (HERE/"bridge.mjs").read_text())
    stack.callback(stop_preview, cid)
    ready(cid)
    c = info(cid)
    net = c["NetworkSettings"]["Networks"][NET]
    require(c["Image"] == candidate and not c["HostConfig"]["PortBindings"]
            and "api" not in (net["Aliases"] or []), "unexpected API preview")
    return cid, str(ipaddress.IPv4Address(net["IPAddress"]))


def replace(chain, expected, role):
    compose(chain, "up", "-d", "--no-deps", "--no-build", "--pull", "never",
            "--wait", "--wait-timeout", "55", role, timeout=85)
    target = WEB if role == "web" else API
    require(info(target)["Image"] == expected, role + " image mismatch")
    ready(target)
    if role == "api":
        verify_api()
    verify_web()


def unchanged(before):
    require(snapshot() == before, "another release detected")
    verify_web()


def protect_previous(role, expected):
    prefix = "autohot-local:" + role
    current = prefix + "-last-good"
    old = run("docker", "image", "ls", "--no-trunc", "--format", "{{.ID}}", current)
    if old and old != expected:
        require(re.fullmatch("sha256:[a-f0-9]{64}", old), "ambiguous rollback image")
        run("docker", "tag", old, prefix + "-previous-good")
    run("docker", "tag", expected, current)


def fingerprint(state):
    return hashlib.sha256(json.dumps(state, sort_keys=True).encode()).hexdigest()


def release(expected, candidate, canary, preview=False, role="web", baseline=None):
    require(all(re.fullmatch("sha256:[0-9a-f]{64}", i) for i in (expected, candidate)), "full IDs required")
    require(canary == (expected == candidate), "canary uses current image only")
    before = snapshot()
    if baseline is not None:
        require(fingerprint(before) == baseline, "approved baseline changed")
    require(before[role]["image"] == expected, "base changed")
    verify_web()
    if role == "api":
        verify_api()
        check_images(before["web"]["image"])
    check_images(expected, candidate)
    addr = origin()
    old = before[role]["files"]
    name = time.strftime("%Y%m%d%H%M%S-") + uuid.uuid4().hex[:8]
    folder = STATE/name
    folder.mkdir(mode=0o700, parents=True)
    (folder/"before.json").write_text(json.dumps(before))
    print("record", folder, "base", expected, "candidate", candidate, flush=True)
    chain = old
    if not canary:
        tag = "autohot-local:release-" + role + "-" + name
        run("docker", "tag", candidate, tag)
        override = folder/(role + ".yml")
        override.write_text(f"services:\n  {role}:\n    image: {tag}\n")
        # Replace only the override owned by this tool. Never drop another publisher's files.
        last = Path(old[-1])
        managed = last.name == (role + ".yml") and last.parent.parent == STATE
        chain = (old[:-1] if managed else old) + [str(override)]
        a, b = checked_config(old, role), checked_config(chain, role)
        require(image(a.pop("image")) == expected and image(b.pop("image")) == candidate
                and a == b, "non-image change")
    else:
        checked_config(old, role)
    with contextlib.ExitStack() as stack:
        web_chain, web_image, options = chain, candidate, []
        if role == "api":
            api_id, ip = bridge(chain, name, candidate, stack)
            web_chain, web_image = before["web"]["files"], before["web"]["image"]
            options = ["-e", "API_BASE_URL=http://" + ip + ":3001"]
        cid = start_preview(web_chain, "web-transition-" + name, "-p", "127.0.0.1::3000", *options, "web")
        stack.callback(stop_preview, cid)
        ready(cid)
        c = info(cid)
        require(c["Image"] == web_image and run("docker", "port", cid, "3000/tcp").startswith("127.0.0.1:"),
                "wrong preview")
        if role == "api":
            require(options[1] in c["Config"]["Env"], "wrong API target")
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
        started = time.monotonic()
        with divert("eth0", addr, target):
            confirm_traffic()
            ready(cid)
            if role == "api":
                drain(before["web"]["id"])
                ready(api_id)
                unchanged(before)
                verify_api()
                smoke(cid)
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
                if role == "api":
                    ready(api_id)
                    verify_api()
                require(time.monotonic() - started < 240, "insufficient handoff time for rollback")
                protect_previous(role, expected)
                try:
                    replace(chain, candidate, role)
                    smoke(WEB)
                except Exception:
                    # Do not roll a concurrent release back.
                    current = run("docker", "ps", "-aq", "--no-trunc", "--filter", f"name=^/aihot-{role}-1$")
                    if current:
                        live = info(current)
                        require(live["Image"] in (candidate, expected) and
                                live["Config"]["Labels"]["com.docker.compose.project.config_files"].split(",")
                                in (old, chain), role + " changed, rollback stopped")
                    require([digest(p) for p in old] == before[role]["hashes"] and
                            image(checked_config(old, role)["image"]) == expected, "rollback configuration changed")
                    check_images(expected)
                    listener = subprocess.run(["lsof", "-nP", "-iTCP:80", "-sTCP:LISTEN"],
                                              capture_output=True, text=True, timeout=5)
                    require(listener.returncode == 1 or "docker" in listener.stdout, "foreign listener")
                    replace(old, expected, role)
                    smoke(WEB)
                    (folder/"rollback.json").write_text(json.dumps(snapshot()))
                    raise
            print("handoff connections", hits(), flush=True)
        public()
        after = snapshot()
        require(all(after[k] == v for k, v in before.items() if k != role or canary) and
                after[role]["image"] == candidate and after[role]["files"] == chain, "postflight drift")
        (folder/"after.json").write_text(json.dumps(after))


@contextlib.contextmanager
def release_lock():
    with (ROOT/".release.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--service", choices=("web", "api"), required=True)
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
    with release_lock():
        release(args.expected, args.candidate or args.expected, args.canary or args.preview, args.preview, args.service)
