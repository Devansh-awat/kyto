// How an app starts: a stock image fetches the app's code from kyto and runs
// it. Nothing is ever BUILT for it on the owner's server, where a build would
// run a stranger's commands outside gVisor.

interface Runtime {
  /** Downloads $APP_CODE_URL to /tmp/app.tgz with what the image already has. */
  fetch: string;
  image: string;
  install: string;
}

export const RUNTIMES = {
  bun: {
    fetch: `bun -e 'const r = await fetch(process.env.APP_CODE_URL); if (!r.ok) throw new Error("code: " + r.status); await Bun.write("/tmp/app.tgz", r)'`,
    image: 'oven/bun:1-debian',
    install: 'if [ -f package.json ]; then bun install --production; fi',
  },
  node: {
    fetch: `node -e 'fetch(process.env.APP_CODE_URL).then(async (r) => { if (!r.ok) throw new Error("code: " + r.status); require("fs").writeFileSync("/tmp/app.tgz", Buffer.from(await r.arrayBuffer())) })'`,
    image: 'node:24-bookworm-slim',
    install:
      'if [ -f package-lock.json ]; then npm ci --omit=dev --no-audit --no-fund; elif [ -f package.json ]; then npm install --omit=dev --no-audit --no-fund; fi',
  },
  python: {
    fetch: `python3 -c 'import os, urllib.request as u; u.urlretrieve(os.environ["APP_CODE_URL"], "/tmp/app.tgz")'`,
    image: 'python:3.13-slim-bookworm',
    install:
      'if [ -f requirements.txt ]; then pip install -q --no-cache-dir --root-user-action=ignore -r requirements.txt; fi',
  },
} as const satisfies Record<string, Runtime>;

export type RuntimeName = keyof typeof RUNTIMES;

export const isRuntime = (name: string): name is RuntimeName =>
  name in RUNTIMES;

/** What the container runs. The person's own command comes from $APP_START. */
export function bootCommand(runtime: RuntimeName): string {
  const { fetch, install } = RUNTIMES[runtime];
  return JSON.stringify([
    'sh',
    '-c',
    `set -e; mkdir -p /app; cd /app; ${fetch}; tar -xzf /tmp/app.tgz; rm /tmp/app.tgz; ${install}; exec sh -c "$APP_START"`,
  ]);
}
