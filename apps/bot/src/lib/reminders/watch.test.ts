import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import type { Reminder, ReminderWatchState } from '@repo/db/queries';
import * as realQueries from '@repo/db/queries';
import * as realUrl from '@/lib/ai/tools/url';
import { WatchEndedError } from '@/lib/errors/watch-ended';
import * as realBash from './bash';

const saved: { end?: boolean; fired: boolean; state: ReminderWatchState }[] =
  [];
let page: string | Error = '';
let command = { exitCode: 0, ms: 4000, stderr: '', stdout: '' };
mock.module('@repo/db/queries', () => ({
  ...realQueries,
  saveWatchCheck: (check: (typeof saved)[number]) => {
    saved.push(check);
    return Promise.resolve();
  },
}));
mock.module('@/lib/ai/tools/url', () => ({
  ...realUrl,
  fetchPageText: () =>
    typeof page === 'string' ? Promise.resolve(page) : Promise.reject(page),
}));
mock.module('./bash', () => ({
  ...realBash,
  runReminderCommand: () => Promise.resolve(command),
}));
const { checkWatch, judgeWatch, WATCH_SANDBOX_MS } = await import('./watch');
afterAll(() => {
  mock.module('@repo/db/queries', () => realQueries);
  mock.module('@/lib/ai/tools/url', () => realUrl);
  mock.module('./bash', () => realBash);
});
beforeEach(() => {
  saved.length = 0;
});

const reminder = (over: Partial<Reminder>) =>
  ({
    id: 'r1',
    kind: 'script',
    runCount: 0,
    text: 'back in stock!',
    url: 'https://shop.test/x',
    watchState: null,
    ...over,
  }) as Reminder;

test('one ping when it becomes true, not one per check', () => {
  const watch = { is: 'contains' as const, text: 'In stock' };
  let state: ReminderWatchState = {};
  const fires: boolean[] = [];
  for (const output of [
    'Out of stock',
    'IN  STOCK',
    'in stock',
    'gone',
    'in stock',
  ]) {
    const checked = judgeWatch({ output, state, watch });
    fires.push(checked.fire);
    ({ state } = checked);
  }
  expect(fires).toEqual([false, true, false, false, true]);
});

test("an empty answer never counts as 'gone' or 'changed'", () => {
  expect(
    judgeWatch({
      output: ' \n',
      state: {},
      watch: { is: 'lacks', text: 'sold out' },
    }).fire
  ).toBe(false);
  expect(
    judgeWatch({ output: '', state: { seen: 'a' }, watch: { is: 'changed' } })
      .fire
  ).toBe(false);
});

test("'changed' compares only the lines asked about", () => {
  const watch = { is: 'changed' as const, text: 'price' };
  const first = judgeWatch({
    output: 'views 10\nPrice: $5',
    state: {},
    watch,
  });
  expect(first.fire).toBe(false);
  const same = judgeWatch({
    output: 'views 11\nprice:  $5',
    state: first.state,
    watch,
  });
  expect(same.fire).toBe(false);
  const moved = judgeWatch({
    output: 'views 12\nPrice: $4',
    state: same.state,
    watch,
  });
  expect(moved).toMatchObject({ detail: 'Price: $4', fire: true });
});

test('a check that keeps failing is told once, on the third', async () => {
  page = new Error('Fetch failed: 500');
  const watch = { is: 'contains' as const, text: 'x' };
  const run = (fails: number) =>
    checkWatch({ reminder: reminder({ watchState: { fails } }), watch });
  expect(await run(0)).toBeNull();
  expect(await run(1)).toBeNull();
  expect(run(2)).rejects.toThrow('3 checks in a row');
  expect(await run(3)).toBeNull();
});

test('a command watch stops after an hour of sandbox time', async () => {
  const watch = { is: 'contains' as const, text: 'yes' };
  const bash = (sandboxMs: number) =>
    checkWatch({
      reminder: reminder({
        command: 'curl x',
        kind: 'bash',
        watchState: { sandboxMs },
      }),
      watch,
    });
  command = { exitCode: 1, ms: 4000, stderr: '', stdout: 'no' };
  expect(await bash(WATCH_SANDBOX_MS - 1)).toBeNull();
  expect(saved.at(-1)?.state.sandboxMs).toBe(WATCH_SANDBOX_MS + 3999);
  await bash(WATCH_SANDBOX_MS).then(
    () => expect.unreachable(),
    (error: unknown) => expect(error).toBeInstanceOf(WatchEndedError)
  );
  expect(saved.at(-1)).toMatchObject({ end: true, fired: false });
});

test('what it posts names the page once', async () => {
  page = 'now In Stock';
  expect(
    await checkWatch({
      reminder: reminder({}),
      watch: { is: 'contains', text: 'in stock' },
    })
  ).toBe('back in stock!\n\nhttps://shop.test/x');
  expect(saved.at(-1)?.fired).toBe(true);
});
