import {
  afterEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test';
import { createLogger } from '@repo/logging/logger';
import { SlackHarness } from './harness';
import type { StreamChunk } from './types';

const logger = await createLogger({ isProduction: true, logLevel: 'error' });

// Slack's side of a streamed message: refuses one that would pass `limit`.
function fakeSlack({ limit }: { limit: number }) {
  const harness = new SlackHarness({ botToken: 'xoxb-test', logger });
  const messages = new Map<string, string>();
  let next = 0;
  const add = (ts: string, chunks: unknown) => {
    const text = (Array.isArray(chunks) ? chunks : [])
      .map((chunk: { text?: string }) => chunk.text ?? '')
      .join('');
    const total = (messages.get(ts) ?? '') + text;
    if (total.length > limit) {
      throw new Error('An API error occurred: msg_too_long');
    }
    messages.set(ts, total);
  };
  spyOn(harness.webClient.chat, 'startStream').mockImplementation((args) => {
    next += 1;
    const ts = `${next}.000`;
    add(ts, 'chunks' in args ? args.chunks : undefined);
    return Promise.resolve({ ok: true, ts });
  });
  spyOn(harness.webClient.chat, 'appendStream').mockImplementation((args) => {
    add(args.ts, 'chunks' in args ? args.chunks : undefined);
    return Promise.resolve({ ok: true });
  });
  spyOn(harness.webClient.chat, 'stopStream').mockImplementation((args) => {
    add(args.ts, 'chunks' in args ? args.chunks : undefined);
    return Promise.resolve({ ok: true });
  });
  spyOn(harness.webClient, 'apiCall').mockResolvedValue({ ok: true });
  return { harness, messages };
}

async function* from(parts: string[]): AsyncGenerator<string> {
  for await (const part of parts) {
    yield part;
  }
}

const stream = (harness: SlackHarness, parts: string[]) =>
  harness.stream('slack:C1:1.000', from(parts), {
    recipientTeamId: 'T1',
    recipientUserId: 'U1',
  });

describe('streamed reply text', () => {
  test('one long run with no line break is spread over messages (#106)', async () => {
    const { harness, messages } = fakeSlack({ limit: 12_000 });
    const text = 'word '.repeat(6600);
    const posted = await stream(harness, [text]);
    expect(posted.length).toBeGreaterThanOrEqual(3);
    expect([...messages.values()].join('')).toBe(text);
    for (const body of messages.values()) {
      expect(body.length).toBeLessThanOrEqual(12_000);
    }
  });

  test('a message Slack calls full continues in a new one, nothing lost', async () => {
    const { harness, messages } = fakeSlack({ limit: 5000 });
    const parts = Array.from(
      { length: 40 },
      (_, index) => `line ${index} ${'x'.repeat(290)}\n`
    );
    await stream(harness, parts);
    expect(messages.size).toBeGreaterThan(1);
    // The line break a message is cut at goes with neither half: a message
    // never opens or closes on an empty line.
    expect([...messages.values()].join('\n')).toBe(parts.join('').trimEnd());
  });

  test('a full message refusing its stop still settles its open cards (#30)', async () => {
    const { harness } = fakeSlack({ limit: 5000 });
    spyOn(harness.webClient.chat, 'stopStream').mockRejectedValue(
      new Error('An API error occurred: msg_too_long')
    );
    const apiCall = spyOn(harness.webClient, 'apiCall').mockResolvedValue({
      ok: true,
    });
    const card = {
      id: 'card-1',
      status: 'in_progress',
      title: 'Reading',
      type: 'task_update',
    } as const;
    const parts: (string | typeof card)[] = [
      card,
      ...Array.from(
        { length: 40 },
        (_, index) => `line ${index} ${'x'.repeat(290)}\n`
      ),
    ];
    async function* chunks(): AsyncGenerator<string | typeof card> {
      for await (const part of parts) {
        yield part;
      }
    }
    await harness.stream('slack:C1:1.000', chunks(), {
      onRotate: () => [{ ...card, status: 'complete' }],
      recipientTeamId: 'T1',
      recipientUserId: 'U1',
    });
    const settling = apiCall.mock.calls.find(
      ([method, args]) =>
        method === 'chat.stopStream' &&
        JSON.stringify(args).includes('"status":"complete"')
    );
    expect(settling).toBeDefined();
  });

  test('a message filling up with cards is closed before Slack calls it full (#20)', async () => {
    const { harness, messages } = fakeSlack({ limit: 12_000 });
    const stopped: unknown[] = [];
    spyOn(harness.webClient.chat, 'stopStream').mockImplementation((args) => {
      stopped.push(args);
      return Promise.resolve({ ok: true });
    });
    const cards = Array.from({ length: 12 }, (_, index) => ({
      id: `card-${index}`,
      output: 'x'.repeat(1500),
      status: 'in_progress' as const,
      title: `Card ${index}`,
      type: 'task_update' as const,
    }));
    async function* chunks() {
      for await (const part of ['some reply text\n', ...cards]) {
        yield part;
      }
    }
    await harness.stream('slack:C1:1.000', chunks(), {
      onRotate: () => [],
      recipientTeamId: 'T1',
      recipientUserId: 'U1',
    });
    expect(messages.size).toBeGreaterThan(1);
    expect(stopped.length).toBeGreaterThan(1);
  });

  test('a full message keeps one open card for the steps that did not fit', async () => {
    const { harness } = fakeSlack({ limit: 12_000 });
    const stopped: unknown[] = [];
    const sent: { id?: string; status?: string; title?: string }[] = [];
    const record = (args: object) => {
      if ('chunks' in args && Array.isArray(args.chunks)) {
        sent.push(...args.chunks);
      }
    };
    spyOn(harness.webClient.chat, 'startStream').mockImplementation((args) => {
      record(args);
      return Promise.resolve({ ok: true, ts: '1.000' });
    });
    spyOn(harness.webClient.chat, 'appendStream').mockImplementation((args) => {
      record(args);
      return Promise.resolve({ ok: true });
    });
    spyOn(harness.webClient.chat, 'stopStream').mockImplementation((args) => {
      record(args);
      stopped.push(args);
      return Promise.resolve({ ok: true });
    });
    async function* chunks() {
      for await (const index of Array.from({ length: 60 }, (_, i) => i)) {
        yield {
          id: `card-${index}`,
          output: 'x'.repeat(1500),
          status: 'in_progress' as const,
          title: `Card ${index}`,
          type: 'task_update' as const,
        };
        yield {
          id: `card-${index}`,
          status: 'complete' as const,
          title: `Card ${index}`,
          type: 'task_update' as const,
        };
      }
    }
    await harness.stream('slack:C1:1.000', chunks(), {
      onRotate: () => [],
      recipientTeamId: 'T1',
      recipientUserId: 'U1',
    });
    // One message, not a new one every 45 cards.
    expect(stopped.length).toBe(1);
    const ids = new Set(sent.flatMap((chunk) => (chunk.id ? [chunk.id] : [])));
    // Slack keeps 50: 49 real cards and the counter.
    expect(ids.size).toBe(50);
    expect(ids.has('card-48')).toBe(true);
    expect(ids.has('card-49')).toBe(false);
    const counter = sent.filter((chunk) => chunk.id === 'kyto-more-steps');
    expect(counter.at(-2)?.title).toBe('11 more steps');
    // Closed with the message, so the plan never reads "Something went wrong".
    expect(counter.at(-1)?.status).toBe('complete');
  });

  test('no blank line is left beside a card, but paragraphs survive', async () => {
    const { harness, messages } = fakeSlack({ limit: 12_000 });
    const card = {
      id: 'card-0',
      status: 'complete' as const,
      title: 'Searching the web',
      type: 'task_update' as const,
    };
    async function* chunks() {
      for await (const part of ['one\n\n', 'two\n\n', card, '\n\nthree\n']) {
        yield part;
      }
    }
    await harness.stream('slack:C1:1.000', chunks(), {
      recipientTeamId: 'T1',
      recipientUserId: 'U1',
    });
    expect([...messages.values()].join('')).toBe('one\n\ntwothree');
  });

  test('a card streams between the text around it, not after the reply', async () => {
    const { harness } = fakeSlack({ limit: 12_000 });
    const sent: unknown[] = [];
    const record = (args: object) => {
      sent.push(
        ...('chunks' in args && Array.isArray(args.chunks) ? args.chunks : [])
      );
      return Promise.resolve({ ok: true, ts: '1.000' });
    };
    spyOn(harness.webClient.chat, 'startStream').mockImplementation(record);
    spyOn(harness.webClient.chat, 'appendStream').mockImplementation((args) => {
      sent.push(
        ...('chunks' in args && Array.isArray(args.chunks) ? args.chunks : [])
      );
      return Promise.resolve({ ok: true });
    });
    const card = {
      blocks: [{ type: 'divider' }],
      fallback: 'weekly totals',
      type: 'blocks' as const,
    };
    async function* chunks() {
      for await (const part of ['before\n', card, 'after\n']) {
        yield part;
      }
    }
    await harness.stream('slack:C1:1.000', chunks(), {
      recipientTeamId: 'T1',
      recipientUserId: 'U1',
    });
    const cardAt = sent.findIndex(
      (chunk) => (chunk as { type?: string }).type === 'blocks'
    );
    expect(cardAt).toBeGreaterThanOrEqual(0);
    // Slack is never sent kyto's own fallback field.
    expect(JSON.stringify(sent[cardAt])).not.toContain('fallback');
  });

  test('a card Slack refuses goes out as its text form', async () => {
    const { harness } = fakeSlack({ limit: 12_000 });
    let text = '';
    const refuseBlocks = (args: object) => {
      const sent: unknown[] =
        'chunks' in args && Array.isArray(args.chunks) ? args.chunks : [];
      if (JSON.stringify(sent).includes('"type":"blocks"')) {
        return Promise.reject(
          new Error('An API error occurred: invalid_blocks')
        );
      }
      for (const chunk of sent) {
        text += (chunk as { text?: string }).text ?? '';
      }
      return Promise.resolve({ ok: true, ts: '1.000' });
    };
    spyOn(harness.webClient.chat, 'startStream').mockImplementation(
      refuseBlocks
    );
    spyOn(harness.webClient.chat, 'appendStream').mockImplementation(
      refuseBlocks
    );
    spyOn(harness.webClient.chat, 'stopStream').mockImplementation(
      refuseBlocks
    );
    async function* chunks() {
      for await (const part of [
        'before\n',
        {
          blocks: [{ type: 'divider' }],
          fallback: 'weekly totals',
          type: 'blocks' as const,
        },
        'after\n',
      ]) {
        yield part;
      }
    }
    await harness.stream('slack:C1:1.000', chunks(), {
      recipientTeamId: 'T1',
      recipientUserId: 'U1',
    });
    expect(text).toBe('before\n\nweekly totals\n\nafter');
  });

  test('a stream Slack refuses goes on as posted and edited messages, cards included', async () => {
    const { harness } = fakeSlack({ limit: 12_000 });
    // How Slack answers chat.startStream in a channel where it still takes
    // chat.postMessage (2026-12-18).
    const restricted = Object.assign(
      new Error('An API error occurred: restricted_action'),
      { data: { error: 'restricted_action', ok: false } }
    );
    spyOn(harness.webClient.chat, 'startStream').mockRejectedValue(restricted);
    spyOn(harness.webClient.chat, 'appendStream').mockRejectedValue(restricted);
    spyOn(harness.webClient.chat, 'stopStream').mockRejectedValue(restricted);
    let next = 0;
    const apiCall = spyOn(harness.webClient, 'apiCall').mockImplementation(
      () => {
        next += 1;
        return Promise.resolve({ ok: true, ts: `9.${next}` });
      }
    );
    async function* chunks() {
      for await (const part of [
        'reading the thread\n',
        {
          id: 'card-1',
          status: 'in_progress' as const,
          title: 'Parse entries',
          type: 'task_update' as const,
        },
        {
          id: 'card-1',
          output: '140 people',
          status: 'complete' as const,
          title: 'Parse entries',
          type: 'task_update' as const,
        },
        'here are the entries',
      ]) {
        yield part;
      }
    }
    const posted = await harness.stream('slack:C1:1.000', chunks(), {
      recipientTeamId: 'T1',
      recipientUserId: 'U1',
    });
    const calls = apiCall.mock.calls.map(([method, args]) => ({
      args: JSON.stringify(args),
      method,
    }));
    const posts = calls.filter((call) => call.method === 'chat.postMessage');
    // The text before the card, the card's plan, then the answer: in order.
    expect(posts).toHaveLength(3);
    expect(posts[0]?.args).toContain('reading the thread');
    expect(posts[1]?.args).toContain('"type":"plan"');
    expect(posts[1]?.args).toContain('140 people');
    expect(posts[1]?.args).not.toContain('in_progress');
    expect(posts[2]?.args).toContain('here are the entries');
    expect(posted).toEqual(['9.1', '9.2', '9.3']);
  });

  test("a refused stream's text shows while the turn is still running", async () => {
    const { harness } = fakeSlack({ limit: 12_000 });
    const restricted = Object.assign(
      new Error('An API error occurred: restricted_action'),
      { data: { error: 'restricted_action', ok: false } }
    );
    spyOn(harness.webClient.chat, 'startStream').mockRejectedValue(restricted);
    spyOn(harness.webClient.chat, 'appendStream').mockRejectedValue(restricted);
    spyOn(harness.webClient.chat, 'stopStream').mockRejectedValue(restricted);
    const apiCall = spyOn(harness.webClient, 'apiCall').mockImplementation(() =>
      Promise.resolve({ ok: true, ts: '9.1' })
    );
    let postedMidTurn = 0;
    async function* chunks() {
      yield {
        id: 'card-1',
        status: 'in_progress' as const,
        title: 'Read the thread',
        type: 'task_update' as const,
      };
      yield 'still working on it';
      await Bun.sleep(50);
      postedMidTurn = apiCall.mock.calls.length;
    }
    await harness.stream('slack:C1:1.000', chunks(), {
      recipientTeamId: 'T1',
      recipientUserId: 'U1',
    });
    expect(postedMidTurn).toBeGreaterThan(0);
  });
});

describe('messages with only cards in them (#359)', () => {
  const FIVE_MINUTES_MS = 5 * 60 * 1000;
  const start = new Date('2026-12-23T00:00:00Z').getTime();
  const card = (id: string, output = 'ok'): StreamChunk => ({
    id,
    output,
    status: 'complete',
    title: `Step ${id}`,
    type: 'task_update',
  });
  afterEach(() => {
    setSystemTime();
  });

  // Each part is sent `minutes` into the turn.
  async function run(parts: { chunk: string | StreamChunk; at: number }[]) {
    setSystemTime(start);
    const { harness } = fakeSlack({ limit: 12_000 });
    const deleted: string[] = [];
    spyOn(harness.webClient.chat, 'delete').mockImplementation((args) => {
      deleted.push(args?.ts ?? '');
      return Promise.resolve({ ok: true });
    });
    async function* chunks(): AsyncGenerator<string | StreamChunk> {
      for (const { at, chunk } of parts) {
        setSystemTime(start + at);
        // biome-ignore lint/performance/noAwaitInLoops: streamed in order.
        yield await Promise.resolve(chunk);
      }
    }
    const posted = await harness.stream('slack:C1:1.000', chunks(), {
      recipientTeamId: 'T1',
      recipientUserId: 'U1',
    });
    return { deleted, posted };
  }

  test('one cut by time is deleted once the next shows something', async () => {
    const { deleted, posted } = await run([
      { at: 0, chunk: card('a') },
      { at: FIVE_MINUTES_MS, chunk: card('b') },
      { at: 2 * FIVE_MINUTES_MS, chunk: card('c') },
    ]);
    expect(deleted).toEqual(['1.000', '2.000']);
    expect(posted).toEqual(['3.000']);
  });

  test('one that says something stays, and its overflow goes', async () => {
    const { deleted, posted } = await run([
      { at: 0, chunk: 'still on it' },
      { at: 0, chunk: card('a') },
      { at: FIVE_MINUTES_MS, chunk: card('b') },
    ]);
    expect(deleted).toEqual(['2.000']);
    expect(posted).toEqual(['1.000']);
  });

  test('the steps above an answer stay', async () => {
    const { deleted, posted } = await run([
      { at: 0, chunk: card('a') },
      { at: 0, chunk: card('b') },
    ]);
    expect(deleted).toEqual([]);
    expect(posted).toEqual(['1.000']);
  });

  test('line breaks count for what Slack charges for them', async () => {
    const { posted } = await run([
      { at: 0, chunk: 'y'.repeat(4000) },
      { at: 0, chunk: card('b', 'x\n'.repeat(150)) },
      { at: 0, chunk: 'more' },
    ]);
    expect(posted).toEqual(['1.000', '2.000']);
  });
});
