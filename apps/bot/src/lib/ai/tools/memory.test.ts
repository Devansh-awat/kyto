import { expect, test } from 'bun:test';
import { titleCandidates } from './memory';

test('a memory opens by its line in <memories>, not only its bare title (#418)', () => {
  for (const given of [
    'Deploy steps (staging)',
    'Deploy steps (staging) (global)',
    '"Deploy steps (staging)" (private to <@U0BD3555UCQ>)',
    '- "Deploy steps (staging)" (shared with this channel group)',
  ]) {
    expect(titleCandidates(given)).toContain('Deploy steps (staging)');
  }
  // As given comes first, so a title that really ends like that still wins.
  expect(titleCandidates('Rules (global)')[0]).toBe('Rules (global)');
});
