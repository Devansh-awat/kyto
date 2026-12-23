#!/usr/bin/env python3
"""Give kyto a small slice of the proxy scan in ~/proxy (owner's call 2026-12-23):
the 10 best by reputation, and 100 random ones from outside the top 100.

Runs on the host from cron, after the scan (see .claude/OPS.md). Proxies with a
username in them are skipped: that is somebody's own account, not an open proxy.
"""

import csv
import json
import random
import subprocess
from pathlib import Path

LATEST = Path.home() / "proxy" / "latest"
TARGET = "/var/kytosites/.proxies.json"
BEST = 10
NOT_FROM_TOP = 100
RANDOM = 100


def main() -> None:
    ranked = [
        line.strip()
        for line in (LATEST / "by_reputation.txt").read_text().splitlines()
        if line.strip() and "@" not in line
    ]
    rest = ranked[NOT_FROM_TOP:]
    chosen = ranked[:BEST] + random.sample(rest, min(RANDOM, len(rest)))
    with (LATEST / "proxies.csv").open(newline="") as file:
        details = {row["proxy"]: row for row in csv.DictReader(file)}
    proxies = [
        {
            "anonymity": details[proxy]["anonymity"],
            "country": details[proxy]["exit_country"],
            "latencyMs": float(details[proxy]["latency_ms"] or 0),
            "network": details[proxy]["network_type"],
            "proxy": proxy,
        }
        for proxy in chosen
        if proxy in details
    ]
    if len(proxies) <= BEST:
        raise SystemExit(f"only {len(proxies)} proxies in the scan; keeping the old list")
    meta = json.loads((LATEST / "meta.json").read_text())
    payload = json.dumps({"generated": meta["generated"], "proxies": proxies})
    subprocess.run(
        [
            "sudo", "-n", "k3s", "kubectl", "-n", "gmail-personal", "exec", "-i",
            "deploy/kyto", "--", "sh", "-c",
            f"cat > {TARGET}.new && mv {TARGET}.new {TARGET}",
        ],
        check=True,
        input=payload,
        text=True,
        timeout=60,
    )
    print(f"{meta['generated']}: sent {len(proxies)}")


main()
