import { describe, expect, test } from 'bun:test';
import { parsePostTarget } from './post-grants';

describe('parsePostTarget', () => {
  test('reads a user id or mention as a DM target', () => {
    expect(parsePostTarget('U0123ABCD')).toEqual({
      targetId: 'U0123ABCD',
      targetType: 'user',
    });
    expect(parsePostTarget('<@U0123ABCD>')).toEqual({
      targetId: 'U0123ABCD',
      targetType: 'user',
    });
  });

  test('reads a channel id or mention as a channel target', () => {
    expect(parsePostTarget('<#C0123ABCD|general>')).toEqual({
      targetId: 'C0123ABCD',
      targetType: 'channel',
    });
    expect(parsePostTarget('G0123ABCD')).toEqual({
      targetId: 'G0123ABCD',
      targetType: 'channel',
    });
  });

  // A DM channel id hides whose DM it is: the owner would approve blind.
  test('refuses a DM channel id and junk', () => {
    expect(parsePostTarget('D0123ABCD')).toBeNull();
    expect(parsePostTarget('abc')).toBeNull();
    expect(parsePostTarget('1785000000.123456')).toBeNull();
  });
});
