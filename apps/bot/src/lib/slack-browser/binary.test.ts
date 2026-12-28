import { expect, test } from 'bun:test';
import { agentBrowserPath } from './index';

// 0.45 moved the binary into a per-platform package; the old path failed only
// when somebody opened the Slack browser.
test('the installed agent-browser binary is found and runs', () => {
  const { exitCode, stdout } = Bun.spawnSync([agentBrowserPath(), '--version']);
  expect(exitCode).toBe(0);
  expect(stdout.toString()).toContain('agent-browser');
});
