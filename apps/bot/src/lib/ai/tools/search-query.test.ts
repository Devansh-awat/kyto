import { expect, test } from 'bun:test';
import { slackQuery, splitOr } from './search-query';

test('a channel id works with or without the # (#380)', () => {
  for (const written of ['in:C0123ABCD', 'in:#C0123ABCD', 'in:<#C0123ABCD>']) {
    expect(slackQuery(`${written} hello`)).toBe('in:<#C0123ABCD> hello');
  }
  expect(slackQuery('in:#general C0123ABCD')).toBe('in:#general C0123ABCD');
});

test('the filters at the front apply to every term (#381)', () => {
  expect(
    splitOr('in:<#C0123ABCD> from:<@U1> after:2026-12-01 ban OR "kicked out"')
      ?.parts
  ).toEqual([
    'in:<#C0123ABCD> from:<@U1> after:2026-12-01 ban',
    'in:<#C0123ABCD> from:<@U1> after:2026-12-01 "kicked out"',
  ]);
});

test('a term with filters of its own keeps them; two filters can be ORed', () => {
  expect(splitOr('in:#a x OR in:#b y')?.parts).toEqual(['in:#a x', 'in:#b y']);
  expect(splitOr('from:@a OR from:@b')?.parts).toEqual(['from:@a', 'from:@b']);
});

test('no OR, or one inside quotes, is one search', () => {
  expect(splitOr('trick or treat')).toBeUndefined();
  expect(splitOr('"this OR that"')).toBeUndefined();
});
