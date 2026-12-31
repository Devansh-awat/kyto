import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createCardExtractor, renderCard } from '@/lib/cards';

describe('createCardExtractor', () => {
  test('a spec fence is taken out of streamed text, split anywhere', () => {
    const extractor = createCardExtractor();
    const source =
      'here you go\n```spec\n{"type":"Divider"}\n```\nand that is it\n';
    let out = '';
    for (const piece of source.match(/.{1,3}/gsu) ?? []) {
      out += extractor.push(piece);
    }
    out += extractor.flush();
    expect(out).toBe('here you go\nand that is it\n');
    expect(extractor.specs).toEqual(['{"type":"Divider"}\n']);
  });

  test('other code fences and backticks pass through untouched', () => {
    const extractor = createCardExtractor();
    const source = 'run `ls`\n```ts\nconst a = 1;\n```\n';
    const out = extractor.push(source) + extractor.flush();
    expect(out).toBe(source);
    expect(extractor.specs).toEqual([]);
  });

  test('a fence left open at the end still yields its card', () => {
    const extractor = createCardExtractor();
    const out =
      extractor.push('done\n```spec\n{"type":"Divider"}') + extractor.flush();
    expect(out).toBe('done\n');
    expect(extractor.specs).toEqual(['{"type":"Divider"}']);
  });
});

describe('renderCard', () => {
  test('a card with a table, a chart and buttons becomes native blocks', () => {
    const rendered = renderCard(
      JSON.stringify({
        children: [
          {
            caption: 'from the 2026 report',
            headers: ['city', 'people'],
            rows: [
              ['Delhi', 33],
              ['Mumbai', 21],
            ],
            type: 'Table',
          },
          {
            chart: {
              categories: ['Mon', 'Tue'],
              series: [{ name: 'builds', values: [3] }],
              type: 'bar',
            },
            title: 'builds per day',
            type: 'Chart',
          },
          {
            children: [
              { label: 'show more', type: 'Button' },
              { label: 'docs', type: 'LinkButton', url: 'https://example.com' },
            ],
            type: 'Actions',
          },
        ],
        title: 'cities',
        type: 'Card',
      })
    );
    const card = 'blocks' in rendered ? rendered : undefined;
    const blockType = z.looseObject({ type: z.string() });
    expect(card?.blocks.map((block) => blockType.parse(block).type)).toEqual([
      'header',
      'table',
      'context',
      'data_visualization',
      'actions',
    ]);
    // A series short of a category gets a 0 there, not a refused block.
    expect(JSON.stringify(card?.blocks[3])).toContain(
      '{"label":"Tue","value":0}'
    );
    expect(JSON.stringify(card?.blocks[4])).toContain(
      '"action_id":"card_followup_0"'
    );
  });

  test('anything that is not a card renders nothing', () => {
    expect(renderCard('not json')).toHaveProperty('error');
    const bad = renderCard('{"type":"Spreadsheet"}');
    expect('error' in bad && bad.error.length > 0).toBe(true);
  });
});
