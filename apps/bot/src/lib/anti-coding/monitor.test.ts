import { afterAll, beforeEach, expect, mock, test } from 'bun:test';
import type { ThreadHandle } from '@/harness/thread';
import type { Message } from '@/harness/types';
import * as realJev from '@/lib/jev';

let judged = 0;
let jevOut = false;
mock.module('@/lib/jev', () => ({
  ...realJev,
  askJev: () => {
    judged += 1;
    if (jevOut) {
      return Promise.resolve({ refused: '402 no credits' });
    }
    return Promise.resolve({
      body: { answers: { request: { noul: 0.2 }, work: { noul: 0.9 } } },
    });
  },
}));
const { createCodingMonitor } = await import('.');
afterAll(() => {
  mock.module('@/lib/jev', () => realJev);
});
beforeEach(() => {
  judged = 0;
  jevOut = false;
});

const call = (command: string) => ({ input: { command }, toolName: 'bash' });
const monitorWith = ({ canCode }: { canCode: boolean }) => {
  let moves = 0;
  const monitor = createCodingMonitor({
    canCode: () => Promise.resolve(canCode),
    isOnHackclub: () => true,
    message: { author: { userId: 'U1' }, text: 'go on' } as Message,
    onCodingWork: () => {
      moves += 1;
    },
    thread: { id: 'slack:C1:1' } as ThreadHandle,
  });
  return { monitor, moves: () => moves };
};

test('the caught call still runs, and the step beside it; the turn moves once (#339)', async () => {
  const { monitor, moves } = monitorWith({ canCode: true });
  expect(await monitor.guardTool(call('node bot.mjs'))).toBeNull();
  expect(await monitor.guardTool(call('node other.mjs'))).toBeNull();
  expect(monitor.codingWork).toBe(true);
  expect(moves()).toBe(1);
  expect(judged).toBe(1);
});

test('with no model that may code it is refused, and the turn stays', async () => {
  const { monitor, moves } = monitorWith({ canCode: false });
  expect(await monitor.guardTool(call('node bot.mjs'))).toContain('Not run');
  expect(monitor.codingWork).toBe(false);
  expect(moves()).toBe(0);
});

test("a subagent's call is refused: it cannot be moved", async () => {
  const { monitor, moves } = monitorWith({ canCode: true });
  expect(
    await monitor.guardTool({
      ...call('node bot.mjs'),
      subagentOnHackclub: true,
    })
  ).toContain('subagent');
  expect(moves()).toBe(0);
});

test('with Jev out nothing is refused, and the turn says nobody checked it', async () => {
  const { monitor } = monitorWith({ canCode: false });
  await monitor.checkTurn();
  expect(monitor.unchecked).toBe(false);
  jevOut = true;
  expect(await monitor.checkTurn()).toBe(false);
  expect(monitor.unchecked).toBe(true);
  expect(await monitor.guardTool(call('node bot.mjs'))).toBeNull();
});
