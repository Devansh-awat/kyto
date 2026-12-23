import { describe, expect, test } from 'bun:test';
import {
  clearTurn,
  getTurn,
  setTurn,
  stopAllTurns,
  stopChannelTurns,
} from '@/lib/agent/turns';
import type { ActiveTurn } from '@/types/agent';

describe('stopAllTurns', () => {
  test('aborts every turn and waits for them to clear', async () => {
    const turn: ActiveTurn = {
      controller: new AbortController(),
      heard: [],
      held: [],
      pendingMessages: [],
      steering: [],
      toolsInFlight: 0,
    };
    setTurn({ threadId: 'slack:C1:1', turn });
    turn.controller.signal.addEventListener('abort', () => {
      setTimeout(() => clearTurn({ threadId: 'slack:C1:1', turn }), 50);
    });
    const started = Date.now();
    await stopAllTurns({ settleMs: 2000 });
    expect(turn.controller.signal.aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('gives up after settleMs when a turn never clears', async () => {
    const turn: ActiveTurn = {
      controller: new AbortController(),
      heard: [],
      held: [],
      pendingMessages: [],
      steering: [],
      toolsInFlight: 0,
    };
    setTurn({ threadId: 'slack:C2:1', turn });
    const started = Date.now();
    await stopAllTurns({ settleMs: 200 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    clearTurn({ threadId: 'slack:C2:1', turn });
  });
});

describe('stopChannelTurns', () => {
  test("stops every turn in the channel, both kytos', and nothing else", () => {
    const make = (): ActiveTurn => ({
      controller: new AbortController(),
      heard: [],
      held: [],
      pendingMessages: [],
      steering: [],
      toolsInFlight: 0,
    });
    const app = make();
    const account = make();
    const channelLevel = make();
    const elsewhere = make();
    const lookalike = make();
    setTurn({ threadId: 'slack:C7:1.0', turn: app });
    setTurn({ threadId: 'slack:C7:1.0#user', turn: account });
    setTurn({ threadId: 'slack:C7', turn: channelLevel });
    setTurn({ threadId: 'slack:C8:1.0', turn: elsewhere });
    setTurn({ threadId: 'slack:C77:1.0', turn: lookalike });
    stopChannelTurns({ channelId: 'C7', source: 'test' });
    expect(app.controller.signal.aborted).toBe(true);
    expect(account.controller.signal.aborted).toBe(true);
    expect(channelLevel.controller.signal.aborted).toBe(true);
    expect(elsewhere.controller.signal.aborted).toBe(false);
    expect(lookalike.controller.signal.aborted).toBe(false);
    for (const [threadId, turn] of [
      ['slack:C7:1.0', app],
      ['slack:C7:1.0#user', account],
      ['slack:C7', channelLevel],
      ['slack:C8:1.0', elsewhere],
      ['slack:C77:1.0', lookalike],
    ] as const) {
      clearTurn({ threadId, turn });
    }
    expect(getTurn({ threadId: 'slack:C7:1.0' })).toBeUndefined();
  });
});
