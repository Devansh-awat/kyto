import { expect, test } from 'bun:test';

// Loaded first to settle an import cycle (see background.test.ts).
await import('@/lib/github/contributions');
const { withArchiveTimeouts } = await import('./sandbox');

test('only a curl or wget to an archive gets the short limits (#179)', async () => {
  for (const command of [
    'ls',
    'curl -s https://example.com',
    'echo web.archive.org',
  ]) {
    expect(withArchiveTimeouts(command)).toBe(command);
  }
  const limited = withArchiveTimeouts(
    'if false; then curl -s https://web.archive.org/x; fi; curl -sv file:///dev/null 2>&1; cat "$CURL_HOME/.curlrc" "$WGETRC"'
  );
  const shell = Bun.spawn(['bash', '-c', limited], { stdout: 'pipe' });
  const output = await new Response(shell.stdout).text();
  expect(await shell.exited).toBe(0);
  expect(output).toContain('speed-time = 15');
  expect(output).toContain('tries = 1');
  // curl read the file without complaining about it.
  expect(output).not.toMatch(/warning|unknown/iu);
});
