import { expect, test } from 'bun:test';
import { waitWhileWorking } from '@/lib/ai/tools/subagent';
import { answered, isUnanswered } from './answered';

const never = () => new Promise<never>(() => undefined);

test('a sandbox call nobody answers ends at its limit (#432)', async () => {
  const started = Date.now();
  const error = await answered({ limitMs: 50, run: never }).catch(
    (thrown: unknown) => thrown
  );
  expect(isUnanswered(error)).toBe(true);
  expect(Date.now() - started).toBeLessThan(1000);
});

test("the turn's abort ends it at once, and reaches the call", async () => {
  const turn = new AbortController();
  let reached = false;
  const pending = answered({
    abortSignal: turn.signal,
    limitMs: 60_000,
    run: (signal) => {
      signal.addEventListener('abort', () => {
        reached = true;
      });
      return never();
    },
  }).catch((thrown: unknown) => thrown);
  turn.abort(new Error('stopped'));
  expect(String(await pending)).toContain('stopped');
  expect(isUnanswered(await pending)).toBe(false);
  expect(reached).toBe(true);
});

test('an answer in time comes back, an error too', async () => {
  expect(
    await answered({ limitMs: 1000, run: () => Promise.resolve('ok') })
  ).toBe('ok');
  expect(
    answered({ limitMs: 1000, run: () => Promise.reject(new Error('no')) })
  ).rejects.toThrow('no');
});

test('waiting on a subagent holds the turn open, for its long waits too', async () => {
  const held: number[] = [];
  let open = 0;
  const job = { activeUntil: Date.now() + 600_000 };
  const result = await waitWhileWorking({
    extendAttemptDeadline: (extraMs) => {
      held.push(extraMs);
      open += 1;
      return () => {
        open -= 1;
      };
    },
    job,
    promise: Promise.resolve('report'),
  });
  expect(result).toBe('report');
  expect(held[0]).toBeGreaterThan(590_000);
  expect(open).toBe(0);
});
