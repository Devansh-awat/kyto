#!/usr/bin/env python3
"""Index what every workspace emoji looks like, so kyto can say which one a
picture is (owner's call 2026-12-23, #398).

Runs on the host from cron each night (see .claude/OPS.md): kyto's own server
has no image library and little memory to spare. Only new or changed emoji are
downloaded; a removed one drops out.
"""

import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "apps/bot/src/lib/emoji-match"))

from picture import describe, opened  # noqa: E402

CACHE = Path.home() / ".cache" / "kyto-emoji" / "index.tsv"
TARGET = "/var/kytosites/.emoji-index.tsv"
KUBECTL = ["sudo", "-n", "k3s", "kubectl", "-n", "gmail-personal", "exec"]
WORKERS = 24
SAVE_EVERY = 5000
LIST = """
const answer = await fetch('https://slack.com/api/emoji.list', {
  headers: { authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}` },
});
const { emoji, error } = await answer.json();
if (!emoji) throw new Error(error);
console.log(JSON.stringify(emoji));
"""


def look(item: tuple[str, str]) -> tuple[str, str, str] | None:
    name, url = item
    try:
        with urlopen(Request(url, headers={"User-Agent": "kyto"}), timeout=20) as reply:
            return name, url, describe(opened(reply.read(2_000_000)))
    except Exception:  # noqa: BLE001 - one broken image must not end the run
        return None


def save(rows: dict[str, tuple[str, str]]) -> str:
    text = "".join(f"{n}\t{u}\t{d}\n" for n, (u, d) in sorted(rows.items()))
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    fresh = CACHE.with_suffix(".new")
    fresh.write_text(text)
    fresh.replace(CACHE)
    return text


def main() -> None:
    listed = subprocess.run(
        [*KUBECTL, "deploy/kyto", "--", "bun", "-e", LIST],
        capture_output=True,
        check=True,
        text=True,
        timeout=180,
    )
    emoji = {
        name: url
        for name, url in json.loads(listed.stdout).items()
        if url.startswith("https://")
    }
    if len(emoji) < 1000:
        raise SystemExit(f"Slack listed only {len(emoji)} emoji; keeping the old index")
    rows: dict[str, tuple[str, str]] = {}
    if CACHE.exists():
        for line in CACHE.read_text().splitlines():
            name, url, look_ = line.split("\t")
            if emoji.get(name) == url:
                rows[name] = (url, look_)
    todo = [item for item in emoji.items() if item[0] not in rows]
    failed = 0
    with ThreadPoolExecutor(WORKERS) as pool:
        for done, seen in enumerate(pool.map(look, todo), 1):
            if seen:
                rows[seen[0]] = seen[1:]
            else:
                failed += 1
            if done % SAVE_EVERY == 0:
                save(rows)
                print(f"{done}/{len(todo)}", flush=True)
    text = save(rows)
    subprocess.run(
        [*KUBECTL, "-i", "deploy/kyto", "--", "sh", "-c",
         f"cat > {TARGET}.new && mv {TARGET}.new {TARGET}"],
        check=True,
        input=text,
        text=True,
        timeout=300,
    )
    print(f"{len(rows)} indexed, {len(todo)} looked at, {failed} failed")


main()
