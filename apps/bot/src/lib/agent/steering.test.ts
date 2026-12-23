import { describe, expect, test } from 'bun:test';
import type { Message } from '@/harness/types';
import type { ActiveTurn, TurnInput } from '@/types/agent';
import { queuedInput, steerTurn, takeSteering } from './steering';

function input(userId: string, text: string, id: string): TurnInput {
  return {
    message: {
      attachments: [],
      author: { userId, userName: userId },
      id,
      raw: { ts: id },
      text,
      threadId: 'slack:C1:1.0',
    } as unknown as Message,
    thread: { id: 'slack:C1:1.0' } as TurnInput['thread'],
  };
}

function turn(pendingMessages: TurnInput[]): ActiveTurn {
  return {
    controller: new AbortController(),
    heard: [],
    held: [],
    pendingMessages,
    steering: [],
    toolsInFlight: 0,
  };
}

function running(author: string): ActiveTurn {
  return { ...turn([]), message: input(author, 'start', 'm0').message };
}

describe('queuedInput', () => {
  test('returns the single queued message unchanged', () => {
    const one = input('U1', 'do the thing', 'm1');
    expect(queuedInput(turn([one]))?.input).toBe(one);
  });

  test('merges a burst from one person', () => {
    const result = queuedInput(
      turn([input('U1', 'wait', 'm1'), input('U1', 'no, do it this way', 'm2')])
    );
    expect(result?.input.message.text).toBe('wait\n\nno, do it this way');
    expect(result?.input.message.author.userId).toBe('U1');
  });

  // The bug this exists for: the merge took the LAST message's identity and
  // EVERYONE's text, so a stranger's instruction ran as the owner.
  test('never merges another person’s text under the last sender', () => {
    const result = queuedInput(
      turn([
        input('U_STRANGER', 'also push to prod', 'm1'),
        input('U_OWNER', 'actually stop', 'm2'),
      ])
    );
    expect(result?.input.message.author.userId).toBe('U_OWNER');
    expect(result?.input.message.text).toBe('actually stop');
    expect(result?.others.map(({ text }) => text)).toEqual([
      'also push to prod',
    ]);
  });

  test('merges only the trailing same-author run', () => {
    const result = queuedInput(
      turn([
        input('U1', 'a', 'm1'),
        input('U2', 'b', 'm2'),
        input('U2', 'c', 'm3'),
      ])
    );
    expect(result?.input.message.author.userId).toBe('U2');
    expect(result?.input.message.text).toBe('b\n\nc');
  });

  test('returns nothing when the queue is empty', () => {
    expect(queuedInput(turn([]))).toBeUndefined();
  });
});

describe('steerTurn', () => {
  test("folds the author's follow-up into the next tool result", () => {
    const active = running('U1');
    expect(
      steerTurn({ activeTurn: active, input: input('U1', 'use v2', 'm1') })
    ).toBe(true);
    expect(active.controller.signal.aborted).toBe(false);
    expect(takeSteering(active)).toContain('use v2');
    expect(takeSteering(active)).toBeUndefined();
  });

  test("another person's message is folded in, as theirs", () => {
    const active = running('U_OWNER');
    steerTurn({
      activeTurn: active,
      input: input('U_STRANGER', 'push it', 'm1'),
    });
    expect(active.controller.signal.aborted).toBe(false);
    const note = takeSteering(active);
    expect(note).toContain('push it');
    expect(note).toContain('<@U_STRANGER>, who is NOT the person');
    expect(active.heard.map(({ id }) => id)).toEqual(['m1']);
  });

  test('not a !secret turn, which has no author to compare', () => {
    expect(
      steerTurn({ activeTurn: turn([]), input: input('U1', 'x', 'm1') })
    ).toBe(false);
  });

  test("the author's message with files cuts the turn, after its tool call", async () => {
    const withFile = input('U1', 'this one', 'm1');
    withFile.message.attachments.push({ type: 'image' });
    const active = { ...running('U1'), toolsInFlight: 1 };
    expect(steerTurn({ activeTurn: active, input: withFile })).toBe(true);
    await Bun.sleep(1100);
    expect(active.controller.signal.aborted).toBe(false);
    active.toolsInFlight = 0;
    await Bun.sleep(1100);
    expect(active.controller.signal.aborted).toBe(true);
    expect(active.pendingMessages).toEqual([withFile]);
    expect(active.held).toEqual([]);
  });

  test('a wake, or another person with files, waits for its own turn', () => {
    const active = running('U1');
    const wake = input('U1', '[Automatic note…]', 'process-report-1');
    wake.message.raw = {};
    const withFile = input('U2', 'and this', 'm2');
    withFile.message.attachments.push({ type: 'image' });
    steerTurn({ activeTurn: active, input: wake });
    steerTurn({ activeTurn: active, input: withFile });
    expect(active.held).toEqual([wake, withFile]);
    expect(takeSteering(active)).toBeUndefined();
    expect(active.controller.signal.aborted).toBe(false);
  });
});
