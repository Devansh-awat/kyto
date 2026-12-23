import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createLogger } from '@repo/logging';
import dotenv from 'dotenv';
import { defaultBuildLogger, Template } from 'e2b';
import { sandboxConfig } from '../config';
import { NOVNC_URL } from '../live-view';

dotenv.config({
  path: resolve(
    fileURLToPath(new URL('../../../../apps/bot/.env', import.meta.url))
  ),
  quiet: true,
});

const JADX_URL =
  'https://github.com/skylot/jadx/releases/download/v1.5.7/jadx-1.5.7.zip';

const logger = await createLogger({ fileLogging: false });

function args() {
  const { values } = parseArgs({
    allowPositionals: false,
    args: process.argv.slice(2),
    options: {
      help: {
        short: 'h',
        type: 'boolean',
      },
      template: {
        short: 't',
        type: 'string',
      },
      // Rebuild every layer, e.g. after a CA compromise (E2B's eMudhra
      // advisory, 2026-10-21): a cached layer keeps the old trust store.
      'skip-cache': {
        type: 'boolean',
      },
    },
    strict: true,
  });

  if (values.help) {
    process.stdout.write(
      'Usage: bun run build:template -- [--template <name>] [--skip-cache]\n'
    );
    process.exit(0);
  }

  return values;
}

async function main(): Promise<void> {
  const apiKey = process.env.E2B_API_KEY;
  if (!apiKey) {
    throw new Error('E2B_API_KEY is required to build the sandbox template.');
  }

  const options = args();
  const template = options.template?.trim() || sandboxConfig.template;
  logger.info({ template }, '[sandbox] building e2b template');

  const build = await Template.build(
    Template()
      .fromBaseImage()
      .setEnvs({ HOME: '/home/user' })
      .setUser('root')
      .runCmd('apt-get update')
      .aptInstall(
        [
          'curl',
          'ca-certificates',
          'fd-find',
          'ripgrep',
          'imagemagick',
          'ffmpeg',
          'python3-pip',
          'python3-pil',
          'expect',
          'zip',
          'unzip',
          'jq',
          // DNS and registration lookups (dig, whois): the sandbox is not root,
          // so the model cannot install them at runtime.
          'dnsutils',
          'whois',
          // OCR: vision models misread small print and logos, and a leading
          // question made one "see" the text it was asked about (#291).
          'tesseract-ocr',
          'tesseract-ocr-eng',
          // Native debugging: without it kyto once wrote a ptrace debugger by
          // hand (#373).
          'gdb',
          // jadx, below, needs a Java runtime (#399).
          'openjdk-17-jre-headless',
          // MIDI to audio with a real General MIDI soundfont, for the music
          // kyto writes itself (#409).
          'fluidsynth',
          'fluid-soundfont-gm',
          'sudo',
          // A real display for the stealth browser: some anti-bot checks flag
          // headless Chromium even with CloakBrowser's fingerprint patches. The
          // display itself is started by `kyto-display` (see display.ts), which
          // needs Xvfb present here. procps gives it pgrep, which is how it tells
          // a live server from a stale lock file; xauth is xvfb-run's dependency,
          // kept for any script that still reaches for it.
          'xvfb',
          'xauth',
          'procps',
          // The watch-only live view of that display (src/live-view.ts), which
          // otherwise installs these at first use. NOT Debian's `novnc`: it
          // depends on the distro nodejs purged below, and went with it.
          'x11vnc',
          'websockify',
        ],
        { noInstallRecommends: true }
      )
      .runCmd([
        'if command -v fdfind >/dev/null 2>&1; then ln -sf "$(command -v fdfind)" /usr/local/bin/fd; fi',
        // eMudhra's CA key was compromised (E2B advisory, 2026-10-21) and
        // Debian 12's ca-certificates still ships its emSign roots: distrust
        // them in the system store, which curl, git, apt and OpenSSL read.
        "sed -i -E 's#^(mozilla/emSign.*)$#!\\1#' /etc/ca-certificates.conf && update-ca-certificates --fresh >/dev/null",
        'apt-get purge -y nodejs nodejs-doc || true',
        'apt-get autoremove -y || true',
        'curl -fsSL https://deb.nodesource.com/setup_24.x | bash -',
        'apt-get install -y nodejs',
        'ln -sf /usr/bin/node /usr/local/bin/node && ln -sf /usr/bin/npm /usr/local/bin/npm && ln -sf /usr/bin/npx /usr/local/bin/npx',
        'node --version | grep -E "^v2[4-9]" || (echo "ERROR: Node 24+ required, got $(node --version)" && exit 1)',
        'npm config --global set prefix /usr/local',
        'python3 -m pip install --no-cache-dir --break-system-packages --no-user --upgrade pip',
        'python3 -m pip install --no-cache-dir --break-system-packages --no-user pillow matplotlib numpy pandas requests yt-dlp scipy soundfile mido pretty_midi',
        // Heap capped under the sandbox's 1 GB, or one APK got it killed (#399).
        `curl -fsSL -o /tmp/jadx.zip ${JADX_URL} && unzip -q /tmp/jadx.zip -d /opt/jadx && rm /tmp/jadx.zip && printf '#!/bin/sh\\nexport JAVA_OPTS="\${JAVA_OPTS:--Xmx700m}"\\nexec /opt/jadx/bin/jadx -j 1 "$@"\\n' > /usr/local/bin/jadx && chmod +x /usr/local/bin/jadx`,
        // codeMode runs its TypeScript with bun; it installs bun itself into a
        // sandbox from an older template (#63).
        'bash -lc "curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash"',
        'npm install -g agent-browser',
        'bash -lc "yes | agent-browser install --with-deps"',
        // The browser tool drives agent-browser against CloakBrowser's stealth
        // Chromium over CDP. Cache the ~200MB binary under the sandbox user's
        // HOME at build time so the first browse of a thread isn't a download.
        // Pinned: 0.7.0 (2026-11-01) refuses to install without a license key,
        // which failed the CA rebuild. 0.6.5 checks a license only for Pro.
        'npm install -g cloakbrowser@0.6.5',
        'bash -lc "HOME=/home/user cloakbrowser install"',
        // The live view's web client (src/live-view.ts fetches it too, for a
        // sandbox from an older template).
        `mkdir -p /opt/novnc && curl -sfL ${NOVNC_URL} | tar xz -C /opt/novnc --strip-components=1`,
        'chown -R user:user /home/user',
      ])
      .setUser('user')
      .setWorkdir('/home/user'),
    template,
    {
      apiKey,
      onBuildLogs: defaultBuildLogger(),
      skipCache: options['skip-cache'] ?? false,
    }
  );

  logger.info(
    {
      buildId: build.buildId,
      name: build.name,
      templateId: build.templateId,
    },
    '[sandbox] built e2b template'
  );
}

main().catch((error: unknown) => {
  logger.error({ err: error }, '[sandbox] failed to build e2b template');
  process.exit(1);
});
