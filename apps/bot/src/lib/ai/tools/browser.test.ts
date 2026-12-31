import { expect, test } from 'bun:test';
import { chainAgentBrowser } from './browser';

test('chainAgentBrowser gives each chained segment its own agent-browser', () => {
  expect(chainAgentBrowser('fill @e9 "a && b" && click @e8')).toBe(
    'agent-browser fill @e9 "a && b" && agent-browser click @e8'
  );
  expect(chainAgentBrowser('wait 3000; snapshot -i')).toBe(
    'agent-browser wait 3000 && agent-browser snapshot -i'
  );
  expect(chainAgentBrowser("eval 'a;b'")).toBe("agent-browser eval 'a;b'");
});

test('an eval inside batch keeps its quotes (#416)', () => {
  const command = chainAgentBrowser(
    `batch --bail "open https://a.co" "eval document.querySelectorAll('h1').length"`
  );
  const encoded = /"eval -b (?<script>\S+)"/u.exec(command)?.[1] ?? '';
  expect(Buffer.from(encoded, 'base64').toString()).toBe(
    "document.querySelectorAll('h1').length"
  );
  const expanded = 'batch "eval document.title + $HOME"';
  expect(chainAgentBrowser(expanded)).toBe(`agent-browser ${expanded}`);
  const own = 'eval "document.querySelector(\'h1\')"';
  expect(chainAgentBrowser(own)).toBe(`agent-browser ${own}`);
});

test('a recording runs at a rate the sandbox can encode (#236)', () => {
  expect(chainAgentBrowser('record start x.webm')).toBe(
    'agent-browser record start x.webm --fps 8'
  );
  expect(chainAgentBrowser('record start x.webm --fps 30')).toBe(
    'agent-browser record start x.webm --fps 30'
  );
});
