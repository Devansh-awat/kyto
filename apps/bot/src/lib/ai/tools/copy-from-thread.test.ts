import { expect, test } from 'bun:test';

import { insideWorkspace } from './copy-from-thread';

test('only paths inside the other workspace can be asked for', () => {
  expect(insideWorkspace('output/video.mp4')).toBe('output/video.mp4');
  expect(insideWorkspace('/home/user/output/')).toBe('output');
  expect(insideWorkspace('.')).toBe('.');
  for (const outside of [
    '../root/.ssh',
    '/etc/passwd',
    '/home/user2/x',
    'a/../../x',
  ]) {
    expect(insideWorkspace(outside)).toBeNull();
  }
});
