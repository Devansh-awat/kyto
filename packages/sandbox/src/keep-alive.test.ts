import { afterAll, expect, mock, setSystemTime, test } from 'bun:test';

const calls: string[] = [];
const fake = {
  commands: {
    run: () => Promise.resolve({ exitCode: 0, stderr: '', stdout: '' }),
  },
  connect: ({ timeoutMs }: { timeoutMs: number }) => {
    calls.push(`connect for ${timeoutMs / 60_000} min`);
    return Promise.resolve(fake);
  },
  files: { makeDir: () => Promise.resolve(true) },
  pause: () => {
    calls.push('pause');
    return Promise.resolve();
  },
  sandboxId: 'sb-keep-alive',
};
const real = await import('@e2b/code-interpreter');
mock.module('@e2b/code-interpreter', () => ({
  ...real,
  Sandbox: { create: () => Promise.resolve(fake) },
}));
const { LazySandbox } = await import('./lazy-sandbox');

afterAll(() => {
  setSystemTime();
  mock.restore();
});

const quiet = () => undefined;

test('a long wait never runs a sandbox past its hour (#396)', async () => {
  const lazy = new LazySandbox({
    apiKey: 'k',
    logger: { error: quiet, info: quiet, warn: quiet } as never,
    sessionId: 's',
  });
  const wait = 45 * 60_000;
  // Nothing was started, so there is nothing to keep alive or to pay for.
  await lazy.keepAlive({ ms: wait });
  expect(calls).toEqual([]);

  await lazy.run({ command: 'true' });
  calls.length = 0;
  await lazy.keepAlive({ ms: wait });
  expect(calls).toEqual(['connect for 50 min']);

  // 20 minutes in, 45 more would cross it: reset the hour first.
  calls.length = 0;
  setSystemTime(Date.now() + 20 * 60_000);
  await lazy.keepAlive({ ms: wait });
  expect(calls).toEqual(['pause', 'connect for 50 min']);
});
