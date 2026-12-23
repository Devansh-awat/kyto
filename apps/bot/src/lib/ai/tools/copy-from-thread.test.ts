import { expect, test } from 'bun:test';

// Loaded first to settle an import cycle (see background.test.ts).
await import('@/lib/github/contributions');
const { insideWorkspace } = await import('./copy-from-thread');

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
