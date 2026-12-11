import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { WebClient } from '@slack/web-api';
import { slack } from '@/lib/chat';

// The real harness, with the few Web API calls these tests reach replaced
// (and put back afterwards): mocking `@/lib/chat` itself would leak into every
// other test file, since bun shares one module registry.
const info = mock(
  (_: { channel: string }): Promise<{ channel?: Record<string, unknown> }> =>
    Promise.resolve({})
);
const posted: string[] = [];
const left: string[] = [];
const conversations = slack.webClient.conversations;
const chat = slack.webClient.chat;
const original = {
  info: conversations.info,
  leave: conversations.leave,
  postMessage: chat.postMessage,
  require: slack.requireUserAccountClient,
  userAccountId: slack.userAccountId,
};
conversations.info = info as unknown as typeof conversations.info;
conversations.leave = (({ channel }: { channel: string }) => {
  left.push(`app:${channel}`);
  return Promise.resolve({ ok: true });
}) as unknown as typeof conversations.leave;
chat.postMessage = (({ channel }: { channel: string }) => {
  posted.push(channel);
  return Promise.resolve({ ok: true });
}) as unknown as typeof chat.postMessage;
slack.userAccountId = 'U0ACCOUNT1';
slack.requireUserAccountClient = () =>
  ({
    conversations: {
      leave: ({ channel }: { channel: string }) => {
        left.push(`account:${channel}`);
        return Promise.resolve({ ok: true });
      },
    },
  }) as unknown as WebClient;

afterAll(() => {
  conversations.info = original.info;
  conversations.leave = original.leave;
  chat.postMessage = original.postMessage;
  slack.requireUserAccountClient = original.require;
  slack.userAccountId = original.userAccountId;
});

const {
  channelTags,
  contextAllowed,
  enforceMembership,
  forgetChannelTags,
  joinRefusalFor,
  memberRefusalFor,
  parseRuleTags,
  readRefusalFor,
  rfcReport,
  subscriptionRefusalFor,
  tagsFromChannel,
} = await import('@/lib/slack/rule-tags');
const { isIgnoredText } = await import('@/lib/utils/message');

/** `text` written in Unicode tag characters (ASCII + 0xE0000). */
function invisible(text: string): string {
  return [...text]
    .map((char) => String.fromCodePoint((char.codePointAt(0) ?? 0) + 0xe_00_00))
    .join('');
}

function channel({
  description = '',
  id = 'C1',
  topic = '',
}: {
  description?: string;
  id?: string;
  topic?: string;
}) {
  return tagsFromChannel({
    id,
    purpose: { value: description },
    topic: { value: topic },
  });
}

const KYTO = ['U0BD3555UCQ'];

describe('parseRuleTags', () => {
  test('finds a tag in normal characters, anywhere in the text', () => {
    for (const text of [
      '!--no-agent-reads--!',
      'welcome! !--no-agent-reads--! be nice',
      'be nice !--no-agent-reads--!',
      'a!--no-agent-reads--!b',
    ]) {
      expect(parseRuleTags({ field: 'topic', text }).found).toEqual([
        { field: 'topic', form: 'normal', tag: 'no-agent-reads' },
      ]);
    }
  });

  test('finds a tag written in Unicode tag characters', () => {
    const text = `hello ${invisible('!--no-agents-as-members--!')} world`;
    const { found, ignored } = parseRuleTags({ field: 'description', text });
    expect(found).toEqual([
      {
        field: 'description',
        form: 'unicode',
        tag: 'no-agents-as-members',
      },
    ]);
    expect(ignored).toEqual([]);
  });

  test('two invisible runs split by visible text do not merge', () => {
    const text = `${invisible('!--no-agent')}x${invisible('-reads--!')}`;
    expect(parseRuleTags({ field: 'topic', text }).found).toEqual([]);
  });

  test('finds several tags in one field', () => {
    const { found } = parseRuleTags({
      field: 'topic',
      text: '!--no-agent-reads--! and !--no-agent-thread-subscriptions--!',
    });
    expect(found.map((entry) => entry.tag)).toEqual([
      'no-agent-reads',
      'no-agent-thread-subscriptions',
    ]);
  });

  test('ignores unknown, wrong-case, spaced, empty and unclosed tags', () => {
    const { found, ignored } = parseRuleTags({
      field: 'topic',
      text: '!--no-bots--! !--No-Agents--! !-- no-agents --! !----! !--no-agents',
    });
    expect(found).toEqual([]);
    expect(ignored.map((entry) => entry.why)).toEqual([
      'unknown tag',
      'wrong case (tags are lowercase)',
      'spaces inside the markers',
      'empty tag',
      'opening `!--` with no closing `--!`',
    ]);
  });

  test('a stray opener before a real tag does not swallow it', () => {
    const { found, ignored } = parseRuleTags({
      field: 'topic',
      text: '!-- !--no-agents--!',
    });
    expect(found.map((entry) => entry.tag)).toEqual(['no-agents']);
    expect(ignored.map((entry) => entry.text)).toEqual(['!--']);
  });

  test('a tag added to the RFC after kyto was written does nothing', () => {
    expect(
      parseRuleTags({ field: 'topic', text: '!--no-agent-reactions--!' }).found
    ).toEqual([]);
  });
});

describe('tagsFromChannel', () => {
  test('reads the topic and the description the same way', () => {
    const fromTopic = channel({ topic: '!--no-agent-reads--!' });
    const fromDescription = channel({
      description: invisible('!--no-agent-reads--!'),
    });
    expect([...fromTopic.rules]).toEqual(['no-agent-reads']);
    expect([...fromDescription.rules]).toEqual(['no-agent-reads']);
    expect(fromDescription.found[0]?.field).toBe('description');
  });

  test('a tag in either field applies; both fields combine', () => {
    const tags = channel({
      description: '!--no-agent-thread-subscriptions--!',
      topic: '!--no-agent-reads--!',
    });
    expect(tags.rules.has('no-agent-reads')).toBe(true);
    expect(tags.rules.has('no-agent-thread-subscriptions')).toBe(true);
  });

  test('no-agents means exactly the three rules', () => {
    expect([...channel({ topic: '!--no-agents--!' }).rules].sort()).toEqual([
      'no-agent-reads',
      'no-agent-thread-subscriptions',
      'no-agents-as-members',
    ]);
  });

  test('DMs and group DMs have no tags', () => {
    const dm = tagsFromChannel({
      id: 'D1',
      topic: { value: '!--no-agents--!' },
    });
    const group = tagsFromChannel({
      id: 'G1',
      is_mpim: true,
      purpose: { value: '!--no-agents--!' },
    });
    expect(dm.isDm && dm.rules.size === 0).toBe(true);
    expect(group.isDm && group.rules.size === 0).toBe(true);
  });
});

describe('no-agents-as-members', () => {
  test('refuses joining and acting', () => {
    const tags = channel({ topic: '!--no-agents-as-members--!' });
    expect(joinRefusalFor(tags)).toContain('no-agents-as-members');
    expect(memberRefusalFor(tags)).toContain('no-agents-as-members');
  });

  test('an untagged channel can be joined', () => {
    expect(joinRefusalFor(channel({ topic: 'hello' }))).toBeUndefined();
  });

  test('unknown tags refuse a join (no joining to find out)', () => {
    const unknown = {
      ...channel({}),
      error: 'channel_not_found',
      known: false,
    };
    expect(joinRefusalFor(unknown)).toContain("won't join");
  });

  test('enforcing leaves as app and account, saying why once', async () => {
    info.mockImplementation(() =>
      Promise.resolve({
        channel: {
          is_member: true,
          purpose: { value: '!--no-agents--!' },
          topic: {},
        },
      })
    );
    forgetChannelTags('C9');
    expect(await enforceMembership('C9', { refresh: true })).toBe(true);
    expect(await enforceMembership('C9', { refresh: true })).toBe(true);
    expect(posted.filter((id) => id === 'C9')).toHaveLength(1);
    expect(left).toContain('app:C9');
    expect(left).toContain('account:C9');
  });
});

describe('no-agent-reads', () => {
  const reads = channel({ topic: '!--no-agent-reads--!' });

  test('refuses reads from anywhere else', () => {
    expect(
      readRefusalFor({
        currentChannelId: 'C2',
        currentThreadTs: '5.0',
        tags: reads,
      })
    ).toContain("doesn't read");
  });

  test('invoked there: its own thread only', () => {
    expect(
      readRefusalFor({
        currentChannelId: 'C1',
        currentThreadTs: '5.0',
        tags: reads,
        threadTs: '5.0',
      })
    ).toBeUndefined();
    expect(
      readRefusalFor({
        currentChannelId: 'C1',
        currentThreadTs: '5.0',
        tags: reads,
      })
    ).toContain('only the thread');
    expect(
      readRefusalFor({
        currentChannelId: 'C1',
        currentThreadTs: '5.0',
        tags: reads,
        threadTs: '6.0',
      })
    ).toContain('only the thread');
  });

  test('the thread replays in full when subscriptions are allowed', () => {
    expect(
      contextAllowed({ kytoIds: KYTO, tags: reads, text: 'no ping here' })
    ).toBe(true);
  });

  test('metadata is still read: tags come from conversations.info', async () => {
    info.mockImplementation(() =>
      Promise.resolve({ channel: { topic: { value: '!--no-agent-reads--!' } } })
    );
    forgetChannelTags('C7');
    expect((await channelTags('C7')).rules.has('no-agent-reads')).toBe(true);
  });
});

describe('no-agent-thread-subscriptions', () => {
  test('refuses following a thread', () => {
    const tags = channel({
      description: '!--no-agent-thread-subscriptions--!',
    });
    expect(subscriptionRefusalFor(tags)).toContain('follow threads');
    expect(readRefusalFor({ tags })).toBeUndefined();
    expect(contextAllowed({ kytoIds: KYTO, tags, text: 'anything' })).toBe(
      true
    );
  });
});

describe('reads + subscriptions together', () => {
  const both = channel({
    description: '!--no-agent-thread-subscriptions--!',
    topic: '!--no-agent-reads--!',
  });

  test('only the messages that mention kyto are context', () => {
    expect(
      contextAllowed({ kytoIds: KYTO, tags: both, text: '<@U0BD3555UCQ> hi' })
    ).toBe(true);
    expect(
      contextAllowed({ kytoIds: KYTO, tags: both, text: 'what about this' })
    ).toBe(false);
  });

  test('thread and history tools refuse even its own thread', () => {
    expect(
      readRefusalFor({
        currentChannelId: 'C1',
        currentThreadTs: '5.0',
        tags: both,
        threadTs: '5.0',
      })
    ).toContain('only the messages here that mention it');
  });
});

describe('precedence', () => {
  test('tags only restrict: the most restrictive wins', () => {
    const tags = channel({
      description: '!--no-agent-reads--!',
      topic: '!--no-agents--! !--no-agent-thread-subscriptions--!',
    });
    expect(joinRefusalFor(tags)).toBeDefined();
    expect(subscriptionRefusalFor(tags)).toBeDefined();
    expect(readRefusalFor({ tags })).toBeDefined();
  });

  test('ignored tags restrict nothing', () => {
    const tags = channel({ topic: '!--No-Agents--! !-- no-agent-reads --!' });
    expect(tags.rules.size).toBe(0);
    expect(joinRefusalFor(tags)).toBeUndefined();
  });
});

describe('isIgnoredText', () => {
  test(';; and aside ## (any case) are ignored, after leading whitespace', () => {
    for (const text of [
      ';; side note',
      '   ;;x',
      'aside ## talking about kyto',
      'ASIDE ## loud',
      '\n Aside ## hi',
      '<@U0BD3555UCQ> ;; still an aside',
    ]) {
      expect(isIgnoredText(text)).toBe(true);
    }
  });

  test('## from RFC i still applies, and #### only because it starts with ##', () => {
    expect(isIgnoredText('## hidden')).toBe(true);
    expect(isIgnoredText('#### heading-ish')).toBe(true);
  });

  test('ordinary text is not ignored', () => {
    for (const text of [
      'hi ;; there',
      'aside: not this',
      'aside# no',
      '; single',
      'a ## b',
    ]) {
      expect(isIgnoredText(text)).toBe(false);
    }
  });
});

describe('rfcReport', () => {
  test('names each tag, its field and form, the rules, and what was ignored', () => {
    const report = rfcReport(
      channel({
        description: invisible('!--no-agent-reads--!'),
        topic: '!--no-agent-thread-subscriptions--! !--No-Agents--!',
      })
    );
    expect(report).toContain('in the topic (normal characters)');
    expect(report).toContain('in the description (Unicode tag characters)');
    expect(report).toContain('except the ones that mention it directly');
    expect(report).toContain('`!--No-Agents--!` in the topic: wrong case');
  });

  test('a DM has none', () => {
    expect(rfcReport(tagsFromChannel({ id: 'D1' }))).toContain('DMs have no');
  });
});

beforeEach(() => {
  info.mockReset();
});
