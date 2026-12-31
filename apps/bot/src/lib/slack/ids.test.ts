import { describe, expect, test } from 'bun:test';
import { parseSlackPermalink, withoutTsDot } from './ids';

describe('parseSlackPermalink', () => {
  test('a top-level message is its own thread', () => {
    expect(
      parseSlackPermalink(
        'https://hackclub.slack.com/archives/C0710J7F4U9/p1788382529066419'
      )
    ).toEqual({
      channelId: 'C0710J7F4U9',
      threadTs: '1788382529.066419',
      ts: '1788382529.066419',
    });
  });

  test('a reply reads the thread named by thread_ts', () => {
    expect(
      parseSlackPermalink(
        'https://hackclub.slack.com/archives/C0266FRGT/p1777485207073979?thread_ts=1776901976.751049&cid=C0266FRGT'
      )
    ).toEqual({
      channelId: 'C0266FRGT',
      threadTs: '1776901976.751049',
      ts: '1777485207.073979',
    });
  });

  test('an Enterprise Grid host is a permalink too', () => {
    expect(
      parseSlackPermalink(
        'https://hackclub.enterprise.slack.com/archives/C0B7QEK0MQB/p1792266772304439?thread_ts=1792266772.304439&cid=C0B7QEK0MQB'
      )
    ).toEqual({
      channelId: 'C0B7QEK0MQB',
      threadTs: '1792266772.304439',
      ts: '1792266772.304439',
    });
    expect(
      parseSlackPermalink('https://evil.com.slack.com.example/archives/C1/p1')
    ).toBe(null);
  });

  test('anything else is not a permalink', () => {
    expect(parseSlackPermalink('https://example.com/archives/C1/p1')).toBe(
      null
    );
    expect(
      parseSlackPermalink(
        'https://evil.com/x.slack.com/archives/C0266FRGT/p1777485207073979'
      )
    ).toBe(null);
    expect(parseSlackPermalink('1777485207.073979')).toBe(null);
  });
});

describe('withoutTsDot', () => {
  test('a dotted search permalink becomes one that parses', () => {
    const fixed = withoutTsDot(
      'https://hackclub.enterprise.slack.com/archives/C0C78SG9L/p1796649142.027269?thread_ts=1796648843.241669&cid=C0C78SG9L'
    );
    expect(fixed).toBe(
      'https://hackclub.enterprise.slack.com/archives/C0C78SG9L/p1796649142027269?thread_ts=1796648843.241669&cid=C0C78SG9L'
    );
    expect(parseSlackPermalink(fixed)?.ts).toBe('1796649142.027269');
  });

  test('a good permalink is left alone', () => {
    const url =
      'https://hackclub.slack.com/archives/C0266FRGT/p1777485207073979?thread_ts=1776901976.751049';
    expect(withoutTsDot(url)).toBe(url);
  });
});
