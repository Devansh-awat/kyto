import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { HostedApp } from '@repo/db/queries';
import type { AppRequest } from '@/lib/hosting';

type NewHostedApp = Parameters<typeof realQueries.createHostedApp>[0];

import * as realQueries from '@repo/db/queries';

const env = {
  HOSTING_ORCHARD_PROJECT: 'b85a4ba7-5e13-4503-9601-1dd69515ae87',
  HOSTING_ORCHARD_TOKEN: 'orch_test',
  HOSTING_ORCHARD_URL: 'https://orchard.test/apiv1',
  OWNER_USER_ID: 'UOWNER',
  SITES_PUBLIC_HOST: 'kyto.test',
  SITES_ROOT: `/tmp/kyto-hosting-test-${process.pid}`,
};
const { env: realEnv } = await import('@/env');
mock.module('@/env', () => ({ env: { ...realEnv, ...env } }));

let rows: HostedApp[] = [];
mock.module('@repo/db/queries', () => ({
  ...realQueries,
  createHostedApp: (app: NewHostedApp) => {
    if (rows.some(({ name }) => name === app.name)) {
      return Promise.resolve(undefined);
    }
    const row: HostedApp = {
      createdAt: new Date(),
      deploymentId: null,
      editors: [],
      envCiphertext: null,
      envNames: [],
      expiresAt: null,
      status: 'waiting',
      updatedAt: new Date(),
      warnedAt: null,
      ...app,
      id: rows.length + 1,
    };
    rows.push(row);
    return Promise.resolve(row);
  },
  getHostedApp: (where: object) =>
    Promise.resolve(
      rows.find((row) => {
        const values = new Map(Object.entries(row));
        return Object.entries(where).every(
          ([key, value]) => values.get(key) === value
        );
      })
    ),
  listHostedApps: () => Promise.resolve(rows),
  updateHostedApp: ({ id, ...change }: Partial<HostedApp>) => {
    rows = rows.map((row) => (row.id === id ? { ...row, ...change } : row));
    return Promise.resolve(rows.find((row) => row.id === id));
  },
}));

const asked: { payload: Record<string, unknown> }[] = [];
const realRequests = await import('@/lib/approvals/request');
mock.module('@/lib/approvals/request', () => ({
  ...realRequests,
  requestApproval: (request: { payload: Record<string, unknown> }) => {
    asked.push(request);
    return Promise.resolve({ id: asked.length, message: 'queued' });
  },
}));

const realFetch = globalThis.fetch;
let calls: { body: string; method: string; path: string }[] = [];
globalThis.fetch = Object.assign(
  (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      body: String(init?.body ?? ''),
      method: init?.method ?? 'GET',
      path: String(url).replace(env.HOSTING_ORCHARD_URL, ''),
    });
    return Promise.resolve(Response.json({ id: 'dep-1', namespace: 'ns' }));
  },
  { preconnect: realFetch.preconnect }
);
afterAll(() => {
  globalThis.fetch = realFetch;
});

const { dueAction, hostFolder, mayControl, startApprovedApp } = await import(
  '@/lib/hosting'
);
const { handleHostedCode, parseEnvFile } = await import('./bundle');
const { bootCommand } = await import('./runtimes');

const request: AppRequest = {
  bundle: {
    bytes: new TextEncoder().encode('v1'),
    files: ['bot.py'],
    hash: 'hash-1',
    variables: [{ key: 'TOKEN', value: 's3cret' }],
  },
  description: 'a bot',
  keepData: false,
  name: 'my-bot',
  runtime: 'python',
  startCommand: 'python bot.py',
  threadId: 'slack:C1:1',
  userId: 'UASKER',
  web: false,
};

beforeEach(() => {
  rows = [];
  calls = [];
  asked.length = 0;
});

describe('hosting an app', () => {
  test('waits for the owner, then starts exactly what they were shown', async () => {
    expect(await hostFolder(request)).toBe('queued');
    expect(calls).toEqual([]);
    expect(rows[0]?.envCiphertext).not.toContain('s3cret');
    // Changed while the owner was deciding: the first yes no longer fits.
    await hostFolder({
      ...request,
      bundle: { ...request.bundle, hash: 'hash-2' },
    });
    const [first, second] = asked;
    expect((await startApprovedApp(first?.payload)).ok).toBe(false);
    expect(calls).toEqual([]);
    expect((await startApprovedApp(second?.payload)).ok).toBe(true);
    expect(calls[0]?.path).toBe(
      `/projects/${env.HOSTING_ORCHARD_PROJECT}/deployments`
    );
    expect(calls[0]?.body).toContain('s3cret');
    expect(rows[0]).toMatchObject({
      deploymentId: 'dep-1',
      envCiphertext: null,
      status: 'running',
    });
  });

  test('a stranger can neither update nor control it, an added person can', async () => {
    await hostFolder(request);
    await expect(
      hostFolder({
        ...request,
        userId: 'USTRANGER',
      })
    ).rejects.toThrow("somebody else's app");
    const [app] = rows;
    if (!app) {
      throw new Error('no app');
    }
    expect(mayControl({ app, userId: 'USTRANGER' })).toBe(false);
    expect(
      mayControl({ app: { ...app, editors: ['UFRIEND'] }, userId: 'UFRIEND' })
    ).toBe(true);
    expect(mayControl({ app, userId: 'UOWNER' })).toBe(true);
  });

  test('new code keeps the variables it does not mention, and what was approved', async () => {
    await hostFolder(request);
    await startApprovedApp(asked[0]?.payload);
    calls = [];
    await hostFolder({
      ...request,
      bundle: {
        ...request.bundle,
        hash: 'hash-2',
        variables: [{ key: 'MODE', value: 'fast' }],
      },
    });
    expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'PUT /deployments/dep-1/env',
      'POST /deployments/dep-1/restart',
    ]);
    expect(JSON.parse(calls[0]?.body ?? '').env.slice(0, 2)).toEqual([
      { key: 'TOKEN' },
      { key: 'MODE', value: 'fast' },
    ]);
    await expect(hostFolder({ ...request, web: true })).rejects.toThrow(
      'was approved as python'
    );
  });

  test('a full house keeps the approval for later', async () => {
    await hostFolder(request);
    const [app] = rows;
    if (!app) {
      throw new Error('no app');
    }
    for (const id of [2, 3, 4, 5]) {
      rows.push({ ...app, id, name: `app-${id}`, status: 'running' });
    }
    const result = await startApprovedApp(asked[0]?.payload);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('4 places are taken');
    expect(rows[0]?.status).toBe('stopped');
    expect(calls).toEqual([]);
  });
});

test('code is served only to whoever has its key', async () => {
  await hostFolder(request);
  const get = async (path: string) =>
    (await handleHostedCode(new Request(`https://kyto.test${path}`), path))
      ?.status;
  expect(await get(`/_hosted/${rows[0]?.bundleKey}`)).toBe(200);
  expect(await get(`/_hosted/${'0'.repeat(64)}`)).toBe(404);
  expect(await get('/_hosted/1.tgz')).toBe(404);
  expect(await get('/my-site/')).toBeUndefined();
});

test('reads a .env file, but not the names kyto sets itself', () => {
  expect(
    parseEnvFile(
      '# a comment\nTOKEN="a b"\nexport KEY=x=y\nPORT=1\n\nAPP_START=rm\nEMPTY='
    )
  ).toEqual([
    { key: 'TOKEN', value: 'a b' },
    { key: 'KEY', value: 'x=y' },
    { key: 'EMPTY', value: '' },
  ]);
});

test('an app is warned a day ahead, stopped, and removed a month later', () => {
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const app = {
    expiresAt: new Date(now + 3 * day),
    status: 'running',
    updatedAt: new Date(now),
    warnedAt: null,
  };
  expect(dueAction({ app, now })).toBeUndefined();
  expect(dueAction({ app, now: now + 2.5 * day })).toBe('warn');
  expect(
    dueAction({ app: { ...app, warnedAt: new Date() }, now: now + 2.5 * day })
  ).toBeUndefined();
  expect(dueAction({ app, now: now + 3 * day })).toBe('stop');
  const stopped = { ...app, expiresAt: null, status: 'stopped' };
  expect(dueAction({ app: stopped, now: now + 29 * day })).toBeUndefined();
  expect(dueAction({ app: stopped, now: now + 31 * day })).toBe('remove');
});

test("the person's command never enters the script itself", () => {
  for (const runtime of ['bun', 'node', 'python'] as const) {
    const parsed: unknown = JSON.parse(bootCommand(runtime));
    expect(parsed).toEqual([
      'sh',
      '-c',
      expect.stringContaining('"$APP_START"'),
    ]);
  }
});
