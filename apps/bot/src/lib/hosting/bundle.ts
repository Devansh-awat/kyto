import { createHash } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import nodePath from 'node:path';
import type { SandboxContext } from '@repo/ai';
import { getHostedApp } from '@repo/db/queries';
import { shellQuote } from '@/lib/ai/tools/workspace-files';
import { sitesRoot } from '@/lib/sites/paths';
import type { EnvVar } from './orchard';

// An app's code, from the sandbox to the app. It waits on kyto's volume, in a
// folder the sites server never serves, and the app fetches it at every start
// from an address only it knows.

const PREFIX = '/_hosted/';
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_LISTED = 40;
const KEY = /^[0-9a-f]{64}$/u;
// Installed again where the app runs, or never meant to leave the sandbox.
// `.env` is read into the app's variables instead of being stored in a file.
const LEFT_OUT = [
  '.env',
  '.git',
  '.venv',
  '__pycache__',
  'node_modules',
  'venv',
];
const VARIABLE =
  /^\s*(?:export\s+)?(?<name>[A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?<value>.*?)\s*$/u;
const QUOTED = /^(?<quote>['"])(?<value>.*)\1$/su;
// Set by kyto itself.
const RESERVED = new Set(['APP_CODE_URL', 'APP_START', 'APP_VERSION', 'PORT']);

export interface Bundle {
  bytes: Uint8Array;
  files: string[];
  hash: string;
  variables: EnvVar[];
}

const bundlePath = (id: number) =>
  nodePath.join(sitesRoot(), '.hosted', `${id}.tgz`);

export const codeUrl = ({ host, key }: { host: string; key: string }) =>
  `https://${host}${PREFIX}${key}`;

export function parseEnvFile(text: string): EnvVar[] {
  const variables = new Map<string, string>();
  for (const line of text.split('\n')) {
    const [, key, raw = ''] = VARIABLE.exec(line) ?? [];
    if (key && !RESERVED.has(key)) {
      variables.set(key, QUOTED.exec(raw)?.[2] ?? raw);
    }
  }
  return [...variables].map(([key, value]) => ({ key, value }));
}

/** Packs a sandbox folder. Throws a sentence the model can act on. */
export async function packFolder({
  context,
  folder,
}: {
  context: SandboxContext;
  folder: string;
}): Promise<Bundle> {
  const from = nodePath.posix.resolve(context.sessionWorkDir, folder);
  const archive = `/tmp/hosted-${crypto.randomUUID()}.tgz`;
  const exclude = LEFT_OUT.map((name) => `--exclude=${name}`).join(' ');
  // Fixed owner, order and times, so the same files make the same bundle.
  const packed = await context.session.run({
    command: `cd ${shellQuote(from)} && tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner ${exclude} -cf - . | gzip -n > ${archive} && stat -c %s ${archive} && tar -tzf ${archive} | grep -v '/$'`,
  });
  if (packed.exitCode !== 0) {
    throw new Error(
      `Could not pack ${from}: ${packed.stderr.trim().slice(0, 300) || 'it has no files'}`
    );
  }
  const [size = '0', ...files] = packed.stdout.trim().split('\n');
  if (Number(size) > MAX_BYTES) {
    throw new Error(
      `${from} is ${(Number(size) / 1024 / 1024).toFixed(1)} MB packed; an app's code may be ${MAX_BYTES / 1024 / 1024} MB. Leave data, models and build output out.`
    );
  }
  const [bytes, envFile] = await Promise.all([
    context.session.readBinaryFile({ path: archive }),
    context.session.readBinaryFile({ path: nodePath.posix.join(from, '.env') }),
  ]);
  await context.session.run({ command: `rm -f ${archive}` });
  if (!bytes) {
    throw new Error(`Packed ${from} but could not read it back.`);
  }
  return {
    bytes,
    files: files.map((file) => file.replace(/^\.\//u, '')),
    hash: createHash('sha256').update(bytes).digest('hex'),
    variables: envFile ? parseEnvFile(new TextDecoder().decode(envFile)) : [],
  };
}

export const listFiles = (files: string[]): string =>
  files.length > MAX_LISTED
    ? `${files.slice(0, MAX_LISTED).join(', ')} and ${files.length - MAX_LISTED} more`
    : files.join(', ');

export async function saveBundle({
  bytes,
  id,
}: {
  bytes: Uint8Array;
  id: number;
}): Promise<void> {
  const path = bundlePath(id);
  await mkdir(nodePath.dirname(path), { recursive: true });
  await writeFile(`${path}.new`, bytes);
  await rename(`${path}.new`, path);
}

export async function deleteBundle(id: number): Promise<void> {
  await rm(bundlePath(id), { force: true });
}

/** An app fetching its own code (lib/sites/server). Null: not one of these. */
export async function handleHostedCode(
  request: Request,
  pathname: string
): Promise<Response | null> {
  if (!pathname.startsWith(PREFIX)) {
    return null;
  }
  const key = pathname.slice(PREFIX.length);
  const app =
    request.method === 'GET' && KEY.test(key)
      ? await getHostedApp({ bundleKey: key })
      : undefined;
  const file = app ? Bun.file(bundlePath(app.id)) : undefined;
  return file && (await file.exists())
    ? new Response(file, { headers: { 'Cache-Control': 'no-store' } })
    : new Response('Not found', { status: 404 });
}
