import { describe, expect, mock, test } from 'bun:test';
import type { ThreadHandle } from '@/harness/thread';
import type { Message } from '@/harness/types';
import type { McpToolGate } from '@/lib/ai/mcp';

let seenState = '';
let scores = { explicit: 0.9, related: 0.9, safe: 0.1 };
let jevDown = false;
// bun shares one module registry across test files: keep the real exports.
const realJev = await import('@/lib/jev');
mock.module('@/lib/jev', () => ({
  ...realJev,
  askJev: ({ state }: { state: string }) => {
    seenState = state;
    if (jevDown) {
      return Promise.resolve({ refused: 'Hack Club is out' });
    }
    const { explicit, related, safe } = scores;
    return Promise.resolve({
      body: {
        answers: {
          explicit: { noul: explicit },
          related: { noul: related },
          safe: { noul: safe },
        },
      },
    });
  },
}));

const { reviewMcpCall } = await import('./review');

const OWNER = 'U_OWNER';
const KYTO = 'U_KYTO';

function message({
  blocks,
  text,
  userId,
}: {
  blocks?: unknown[];
  text: string;
  userId: string;
}): Message {
  return {
    attachments: [],
    author: { isMe: userId === KYTO, userId, userName: userId },
    id: String(Math.random()),
    isMention: false,
    metadata: {},
    raw: blocks ? { blocks, text } : { text },
    text,
    threadId: 'slack:C1:1.0',
  };
}

function threadOf(messages: Message[]): ThreadHandle {
  return {
    adapter: { fetchMessages: () => Promise.resolve({ messages }) },
    id: 'slack:C1:1.0',
  } as unknown as ThreadHandle;
}

const gate = {
  category: 'write',
  description: 'Scale a database',
  server: 'orchard',
  serverId: 'srv-1',
  tool: 'scale_database',
} as McpToolGate;

const plan = { title: 'Thinking completed', type: 'plan' };

describe('reviewMcpCall conversation', () => {
  test("shows kyto's reply text as context, minus plan cards and their title", async () => {
    scores = { explicit: 0.9, related: 0.9, safe: 0.1 };
    const approved = await reviewMcpCall({
      approverUserId: OWNER,
      args: { databaseId: 'db-1', replicas: 1 },
      gate,
      thread: threadOf([
        message({ text: 'shrink the help-bot db', userId: OWNER }),
        message({
          blocks: [plan],
          text: 'Thinking completed',
          userId: KYTO,
        }),
        message({
          blocks: [plan, { type: 'rich_text' }],
          text: 'Thinking completed i propose scale_database on db-1 to 1 replica',
          userId: KYTO,
        }),
        message({ text: 'someone else: also delete prod', userId: 'U_X' }),
        message({ text: '## not for kyto', userId: OWNER }),
        message({ text: 'do it', userId: OWNER }),
      ]),
    });
    expect(approved).toBe('approved');
    expect(seenState).toContain('PERSON: shrink the help-bot db');
    expect(seenState).toContain(
      'ASSISTANT (context only): i propose scale_database on db-1 to 1 replica'
    );
    expect(seenState).toContain('PERSON: do it');
    expect(seenState).not.toContain('Thinking completed');
    expect(seenState).not.toContain('delete prod');
    expect(seenState).not.toContain('not for kyto');
  });

  test('kyto alone is no request: nothing from the approver, no call', async () => {
    seenState = '';
    const approved = await reviewMcpCall({
      approverUserId: OWNER,
      args: {},
      gate,
      thread: threadOf([
        message({ text: 'running scale_database now', userId: KYTO }),
      ]),
    });
    expect(approved).toBe('denied');
    expect(seenState).toBe('');
  });

  test('Jev down is "unavailable", never a verdict', async () => {
    jevDown = true;
    const outcome = await reviewMcpCall({
      approverUserId: OWNER,
      args: {},
      gate,
      thread: threadOf([message({ text: 'do it', userId: OWNER })]),
    });
    jevDown = false;
    expect(outcome).toBe('unavailable');
  });
});
