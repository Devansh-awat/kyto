import { expect, test } from 'bun:test';
import { cutNote } from './cut-note';

test('a reply cut mid-sentence says so', () => {
  expect(cutNote('hideout is the one program that said (Obay: *')).toContain(
    'cut off here'
  );
  expect(cutNote('[More detail](<https://hackclub.slack.com/arch')).toContain(
    'cut off here'
  );
});

test('a code block is closed before the note', () => {
  expect(cutNote('run this:\n```sh\nbun ins')).toBe(
    '\n```\n… _(cut off here)_'
  );
});

test('nothing is added to text that reads as finished', () => {
  for (const text of ['', ' \n', 'all done.', '**done!**', 'one\n- two\n']) {
    expect(cutNote(text)).toBe('');
  }
});
