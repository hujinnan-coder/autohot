"""Offline Linux integration exercise. Run only under unshare --net."""
import http.client
import http.server
import os
import subprocess
import threading
import time

from handoff import TABLE, divert, hits, require, run

# This process starts in a disposable network namespace, and the client in a child namespace.
require(os.readlink("/proc/self/ns/net") != os.readlink("/proc/1/ns/net"), "need unshare --net")
require(run("ip", "-br", "link").split()[0] == "lo" and len(run("ip", "-o", "link").splitlines()) == 1, "not an empty namespace")
run("ip", "link", "set", "lo", "up")
client = subprocess.Popen(["unshare", "--net", "sleep", "90"])
try:
    pid = str(client.pid)
    for _ in range(50):
        if os.readlink(f"/proc/{pid}/ns/net") != os.readlink("/proc/self/ns/net"):
            break
        time.sleep(.02)
    require(os.readlink(f"/proc/{pid}/ns/net") != os.readlink("/proc/self/ns/net"), "client isolation")
    prefix = ["nsenter", "-t", pid, "-n"]
    run("ip", "link", "add", "ingress", "type", "veth", "peer", "name", "reader")
    run("ip", "link", "set", "reader", "netns", pid)
    run("ip", "addr", "add", "192.0.2.1/30", "dev", "ingress")
    run("ip", "link", "set", "ingress", "up")
    run(*prefix, "ip", "addr", "add", "192.0.2.2/30", "dev", "reader")
    run(*prefix, "ip", "link", "set", "reader", "up")
    run("ip", "addr", "add", "192.0.2.9/32", "dev", "lo")

    def listen(address, port, label):
        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                if isinstance(label, int):
                    upstream = http.client.HTTPConnection("127.0.0.1", label, timeout=1)
                    upstream.request("GET", "/")
                    data = upstream.getresponse().read()
                    upstream.close()
                else:
                    data = label.encode()
                self.send_response(200)
                self.end_headers()
                self.wfile.write(data)

        server = http.server.HTTPServer((address, port), Handler)
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .02}, daemon=True).start()
        return server

    def get(port=80):
        return run(*prefix, "curl", "-q", "--noproxy", "*", "-fsS", "--max-time", "2",
                   f"http://192.0.2.1:{port}/")

    old = listen("192.0.2.1", 80, "old")
    spare = listen("192.0.2.9", 3000, "candidate")
    other = listen("192.0.2.1", 8080, "unrelated")
    for fail in (True, False):
        require(get() == "old", "baseline")
        with divert("ingress", "192.0.2.1", "192.0.2.9"):
            require(get() == "candidate" and hits() > 0, "handoff")
            old.shutdown()
            old.server_close()
            for _ in range(40):
                require(get() == "candidate", "gap")
            require(get(8080) == "unrelated", "unrelated port")
            old = listen("192.0.2.1", 80, "old" if fail else "new")
        require(get() == ("old" if fail else "new"), "postflight")
        require(TABLE not in run("nft", "list", "tables"), "leaked rule")
        print("rollback" if fail else "publish", "40/40 during gap, unrelated port intact")
    for server in (old, spare):
        server.shutdown()
        server.server_close()
    live = listen("127.0.0.1", 3001, "api-old")
    bridge = listen("127.0.0.1", 3002, "api-preview")
    web = listen("192.0.2.1", 80, 3001)
    transition = listen("192.0.2.9", 3000, 3002)
    for fail in (True, False):
        require(get() == "api-old", "API baseline")
        with divert("ingress", "192.0.2.1", "192.0.2.9"):
            require(get() == "api-preview" and hits() > 0, "API handoff")
            live.shutdown()
            live.server_close()
            for _ in range(40):
                require(get() == "api-preview", "API gap")
            require(get(8080) == "unrelated", "unrelated port")
            live = listen("127.0.0.1", 3001, "api-old" if fail else "api-new")
        require(get() == ("api-old" if fail else "api-new"), "API postflight")
        require(TABLE not in run("nft", "list", "tables"), "leaked API rule")
        print("API rollback" if fail else "API publish", "40/40 with primary API offline")
finally:
    client.terminate()
    client.wait()
