import { expect, test } from 'bun:test';
import { buildHomeView } from './views';

test('App Home is five groups, each opened by one divider and a header', () => {
  const view = buildHomeView({
    byokEnabled: true,
    prompt: null,
    slackOauthEnabled: true,
    userId: 'U1',
  });
  const outline = view.blocks.flatMap((block) => {
    if (block.type === 'header' || block.type === 'divider') {
      return [
        JSON.stringify(block).match(/"text":"(?<text>[^"]*)"/u)?.[1] ?? '---',
      ];
    }
    return [];
  });
  expect(outline).toEqual([
    'kyto',
    '---',
    'you',
    '---',
    'models',
    '---',
    'connections',
    '---',
    'channels & reminders',
    '---',
    'your data',
  ]);
});
