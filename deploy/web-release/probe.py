"""Read-only timing samples from the release host. No cookies or credentials."""
import argparse
import json
import subprocess
import time

URL = "https://www.autohot.tech/api/health"
FIELDS = "http_code time_namelookup time_connect time_appconnect time_starttransfer time_total remote_ip".split()


def measure():
    result = subprocess.run(["curl", "-q", "-sS", "--max-time", "12", "-o", "/dev/null",
                             "-w", " ".join("%{" + f + "}" for f in FIELDS), URL],
                            text=True, capture_output=True, timeout=16)
    code, dns, tcp, tls, first, end, *ip = result.stdout.split()
    points = [0] + [round(float(x)*1000) for x in (dns, tcp, tls, first, end)]
    stages = {}
    for k, a, b in zip(("dns", "connect", "tls", "wait", "body"), points, points[1:]):
        if result.returncode and not b:
            stages[k] = None
            break
        stages[k] = max(0, b-a)
    return dict(at=int(time.time()), status=int(code), curl=result.returncode,
                edge=ip[0] if ip else None, ms=points[-1], phases=stages)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--count", type=int, default=30)
    args = parser.parse_args()
    failed = False
    for _ in range(args.count):
        sample = measure()
        print(json.dumps(sample), flush=True)
        failed |= sample["status"] != 200 or sample["curl"] != 0
        time.sleep(1)
    raise SystemExit(int(failed))
