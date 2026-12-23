import { afterAll, expect, spyOn, test } from 'bun:test';

process.env.SKIP_ENV_VALIDATION = 'true';
const { fetchUrlText, isSlackLink, pageDates, pageForThread } = await import(
  './url'
);

const fetchMock = spyOn(globalThis, 'fetch');
afterAll(() => {
  fetchMock.mockRestore();
});

const html = (body: string, headers: Record<string, string> = {}) =>
  new Response(body, {
    headers: { 'content-type': 'text/html', ...headers },
  });
const long = (word: string) => `<p>${`${word} `.repeat(600)}</p>`;

/** Answers each request in turn; the last answer repeats. */
function answers(...replies: (() => Response)[]): void {
  let next = 0;
  fetchMock.mockImplementation((() => {
    const reply = replies[Math.min(next, replies.length - 1)];
    next += 1;
    return Promise.resolve(reply?.() ?? new Response('', { status: 500 }));
  }) as unknown as typeof fetch);
}

test("Slack's public docs are ordinary pages; a workspace link isn't (#411)", () => {
  expect(isSlackLink('https://api.slack.com/authentication/token-types')).toBe(
    false
  );
  expect(isSlackLink('https://slack.com/help/articles/1')).toBe(false);
  expect(isSlackLink('https://hackclub.slack.com/archives/C1/p1')).toBe(true);
  expect(isSlackLink('https://files.slack.com/files-pri/T1-F1/x.png')).toBe(
    true
  );
  expect(isSlackLink('https://slack.com/client/T1/C1')).toBe(true);
});

test('a cache-fill time is not reported as when the page changed (#333)', () => {
  const headers = new Headers({
    age: '1990',
    date: 'Sun, 13 Dec 2026 09:11:10 GMT',
    etag: '"2f9b"',
    'last-modified': 'Sun, 13 Dec 2026 08:38:00 GMT',
  });
  const cached = pageDates({ headers, html: '' });
  expect(cached?.lastModified).toBeUndefined();
  expect(cached?.note).toContain('cache');
  headers.set('last-modified', 'Tue, 01 Dec 2026 08:38:00 GMT');
  expect(pageDates({ headers, html: '' })?.lastModified).toContain('01 Dec');
  expect(
    pageDates({
      headers: new Headers(),
      html: '<meta content="2026-10-01" property="article:published_time"><script type="application/ld+json">{"dateModified": "2026-11-02"}</script>',
    })
  ).toEqual({ modified: '2026-11-02', published: '2026-10-01' });
});

test('a redirect to a tracker stub is flagged, not passed off as the page (#364)', async () => {
  answers(
    () => Response.redirect('https://example.org/pixel', 302),
    () => html('<img src="p.gif">ad'),
    () => new Response('', { status: 500 })
  );
  const page = await fetchUrlText({ url: 'https://example.com/domains' });
  expect(page.finalUrl).toBe('https://example.org/pixel');
  expect(page.warning).toContain('NOT the page');
});

test('a captcha page is an error, even served as a 200 (#224)', async () => {
  answers(() => html('<p>example.com Performing security verification</p>'));
  await expect(
    fetchUrlText({ url: 'https://example.com/law' })
  ).rejects.toThrow('captcha');
});

test('one GitHub 404 is checked again (#179)', async () => {
  answers(
    () => new Response('', { status: 404 }),
    () => html(long('readme'))
  );
  const page = await fetchUrlText({ url: 'https://github.com/a/b' });
  expect(page.content).toContain('readme');
});

test('a thread reuses a page it read, and is pointed at it when refused (#321)', async () => {
  const url = 'https://example.com/docs/abc123/hours.md';
  answers(() => html(long('deflation')));
  await pageForThread({ threadId: 't1', url });
  answers(() => new Response('', { status: 401 }));
  const again = await pageForThread({ threadId: 't1', url });
  expect(again.page.content).toContain('deflation');
  expect(again.savedCopy).toContain('fresh: true');
  await expect(
    pageForThread({ threadId: 't1', url: 'https://example.com/docs/hours.md' })
  ).rejects.toThrow(url);
  // Another thread, or a `!secret` turn, never sees it.
  await expect(pageForThread({ threadId: 't2', url })).rejects.toThrow('401');
  await expect(pageForThread({ threadId: undefined, url })).rejects.toThrow(
    '401'
  );
});
