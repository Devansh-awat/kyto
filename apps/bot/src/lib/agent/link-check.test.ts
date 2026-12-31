import { expect, test } from 'bun:test';
import { createLinkGuard, withCheckedLinks } from './link-check';

const GITBOOK =
  'https://hackclub.gitbook.io/ysws-project-submission-guidelines';
const REAL = `${GITBOOK}/a1b2c3d4`;

async function reply({
  dead = [],
  known = '',
  results = [],
  size = 7,
  text,
}: {
  dead?: string[];
  known?: string;
  results?: { input: unknown; output: unknown; toolName: string }[];
  size?: number;
  text: string;
}) {
  const tried: string[] = [];
  const guard = createLinkGuard({
    known: () => known,
    results: () => results,
    threadId: 't',
    tryUrl: ({ url }) => {
      tried.push(url);
      return Promise.resolve(dead.includes(url) ? 'dead' : 'alive');
    },
  });
  async function* source() {
    for (let at = 0; at < text.length; at += size) {
      yield text.slice(at, at + size);
      // biome-ignore lint/performance/noAwaitInLoops: streamed in order.
      await Promise.resolve();
    }
  }
  let out = '';
  for await (const part of withCheckedLinks({ guard, source: source() })) {
    out += part;
  }
  return { out, tried };
}

const opened = {
  input: { url: 'https://hack.club/ysws-rules' },
  output: { content: `Final URL: ${REAL}\nthe rules`, success: true },
  toolName: 'fetchUrl',
};

test('a tidied-up dead address becomes the one kyto opened (#424)', async () => {
  for (const size of [1, 7, 500]) {
    // biome-ignore lint/performance/noAwaitInLoops: each case runs on its own.
    const { out, tried } = await reply({
      dead: [GITBOOK],
      results: [opened],
      size,
      text: `the gitbook: [hackclub.gitbook.io/ysws-project-submission-guidelines](${GITBOOK}), or [the rules](https://hack.club/ysws-rules/).`,
    });
    expect(tried).toEqual([GITBOOK]);
    expect(out).toBe(
      `the gitbook: [${REAL.replace('https://', '')}](${REAL}), or [the rules](https://hack.club/ysws-rules/).`
    );
  }
});

test('a dead link with no real one behind it goes, its words stay', async () => {
  const { out } = await reply({
    dead: ['https://a.dev/x', 'https://b.dev/y'],
    text: 'see [the guide](https://a.dev/x) and https://b.dev/y. bye',
  });
  expect(out).toBe('see the guide and (dead link removed). bye');
});

test('links that work, or came from the thread, are left as written', async () => {
  const text =
    'https://en.wikipedia.org/wiki/Bun_(bakery) and <https://c.dev/z|this> and **https://seen.dev/page**';
  const { out, tried } = await reply({
    known: 'someone: look at https://www.seen.dev/page/#top',
    text,
  });
  expect(out).toBe(text);
  expect(tried).toEqual([
    'https://en.wikipedia.org/wiki/Bun_(bakery)',
    'https://c.dev/z',
  ]);
});

test('code, api bases, placeholders and slack links are never tried', async () => {
  const text = [
    'run `curl https://x.dev/none` or',
    '```\nfetch("https://y.dev/none")\n```',
    'base url https://ai.hackclub.com/proxy/v1, site https://yourname.hackclub.app,',
    'https://hackclub.slack.com/archives/C1/p1 and http://localhost:3000/a',
  ].join('\n');
  const { out, tried } = await reply({ text });
  expect(tried).toEqual([]);
  expect(out).toBe(text);
});

test('a private repo and a domain being discussed are not called dead', async () => {
  const text =
    'https://github.com/me2/secret/blob/main/a.ts and https://coolname.dev is free';
  const { out } = await reply({
    dead: [
      'https://github.com/me2/secret/blob/main/a.ts',
      'https://coolname.dev',
    ],
    results: [
      {
        input: { command: 'gh api repos/me2/secret; whois coolname.dev' },
        output: 'ok',
        toolName: 'bash',
      },
    ],
    text,
  });
  expect(out).toBe(text);
});

test('brackets that never become a link do not hold the reply', async () => {
  const text = 'a[0] then [x] and (http) then [open';
  expect((await reply({ size: 1, text })).out).toBe(text);
});
