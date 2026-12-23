import { describe, expect, test } from 'bun:test';
import {
  parseCanvas,
  planCanvasEdit,
  renderCanvas,
  withHardBreaks,
  withoutTitle,
} from './canvas-markdown';

// Slack's own HTML for a canvas, ids shortened.
const HTML = `<div class="quip-canvas-content"><h1 id="t">Notes</h1><p id="p1" class="line">Intro with <b>bold </b>, <i>it</i>, <code>code</code>, <del>old</del>, <lnk href="https://example.com">link</lnk>, <control id="m" data-remapped="true"><a>@U0BD3555UCQ</a></control> &amp; <control id="e"><img src="" alt="tada" data-is-slack style="width: 18px">:tada:</img></control></p><h2 id="h2">Tasks</h2><div data-section-style='7' class="list-numbering-restart-at"><ul id='u1'><li id='l1' value='1'><span id="l1">one</span><br/></li><li id='l2' class='checked'><span id="l2">two</span><br/></li></ul></div><p id="gap" class="line"></p><div data-section-style='5'><ul id='u2'><li id='l3' value='1'><span id="l3">plain</span><br/></li><ul><li id='l4'><span id="l4">nested</span><br/></li></ul></ul></div><p id="p2" class="line">two<br>lines</p><blockquote><p id="q1" class="line">quote</p></blockquote><table data-header="row"><tr><th><p id="c1" class="line">A</p></th><th><p id="c2" class="line">B</p></th></tr><tr><td><p id="c3" class="line">1</p></td><td><p id="c4" class="line">2</p></td></tr></table><p id="k1" class="prettyprint line">x = 1<br><br>y = 2</p><hr style='width:100%'><p id="p3" class="line">Last.</p></div>`;

const MARKDOWN = `# Notes

Intro with **bold** , _it_, \`code\`, ~~old~~, [link](https://example.com), ![](@U0BD3555UCQ) & :tada:

## Tasks

- [ ] one
- [x] two

- plain
  - nested

two
lines

> quote

| A | B |
| --- | --- |
| 1 | 2 |

\`\`\`
x = 1

y = 2
\`\`\`

---

Last.`;

const blocks = parseCanvas(HTML);
const plan = (find: string, replace: string) =>
  planCanvasEdit({ blocks, find, replace });

test('a canvas reads as the markdown that would write it', () => {
  expect(renderCanvas(blocks)).toBe(MARKDOWN);
});

describe('an edit becomes the fewest section changes (#350)', () => {
  test('words in a paragraph', () => {
    expect(plan('Last.', 'The end.')).toEqual({
      changes: [
        { markdown: 'The end.', operation: 'replace', sectionId: 'p3' },
      ],
    });
  });

  test('one list item, in place and without its marker', () => {
    expect(plan('- [x] two', '- [x] second')).toEqual({
      changes: [{ markdown: 'second', operation: 'replace', sectionId: 'l2' }],
    });
  });

  test('ticking, adding or removing an item rewrites that list only', () => {
    for (const [find, replace, list] of [
      ['- [ ] one', '- [x] one', '- [x] one\n- [x] two'],
      [
        '- [x] two',
        '- [x] two\n- [ ] three',
        '- [ ] one\n- [x] two\n- [ ] three',
      ],
      ['- [ ] one\n', '', '- [x] two'],
    ] as const) {
      expect(plan(find, replace)).toEqual({
        changes: [{ markdown: list, operation: 'replace', sectionId: 'u1' }],
      });
    }
  });

  test('a whole section is removed piece by piece', () => {
    expect(plan('## Tasks\n\n- [ ] one\n- [x] two\n\n', '')).toEqual({
      changes: [
        { operation: 'delete', sectionId: 'h2' },
        { operation: 'delete', sectionId: 'l1' },
        { operation: 'delete', sectionId: 'l2' },
      ],
    });
  });

  test('text added after a paragraph', () => {
    expect(plan('Last.', 'Last.\n\n## More\n\nnew')).toEqual({
      changes: [
        {
          markdown: 'Last.\n\n## More\n\nnew',
          operation: 'replace',
          sectionId: 'p3',
        },
      ],
    });
  });

  test('a table cell in place; a new row needs the whole document', () => {
    expect(plan('| 1 | 2 |', '| 1 | 9 |')).toEqual({
      changes: [{ markdown: '9', operation: 'replace', sectionId: 'c4' }],
    });
    const rewrite = plan('| 1 | 2 |', '| 1 | 2 |\n| 3 | 4 |');
    if ('error' in rewrite) {
      throw new Error(rewrite.error);
    }
    const [change] = rewrite.changes;
    expect(rewrite.changes).toHaveLength(1);
    expect(change).not.toHaveProperty('sectionId', expect.anything());
    // Without the title, which the replace keeps by itself.
    expect(change?.operation === 'replace' && change.markdown).toStartWith(
      'Intro with'
    );
    expect(change?.operation === 'replace' && change.markdown).toContain(
      '| 1 | 2 |\n| 3 | 4 |'
    );
  });

  test('a change across blocks', () => {
    expect(plan('lines\n\n> quote', 'rows\n\n> said')).toEqual({
      changes: [
        { markdown: 'two  \nrows', operation: 'replace', sectionId: 'p2' },
        { markdown: 'said', operation: 'replace', sectionId: 'q1' },
      ],
    });
  });

  test('text that is missing or ambiguous is refused', () => {
    expect(plan('nope', 'x')).toHaveProperty('error');
    expect(plan('one', 'x')).toHaveProperty('changes');
    expect(plan('- ', '* ')).toHaveProperty('error');
  });

  test('an image is never lost to a rewrite', () => {
    const withImage = parseCanvas(
      `${HTML}<div data-section-style='11' class=""><img src="x" id="i" alt="map" width="10" height="10"></div>`
    );
    expect(renderCanvas(withImage)).toEndWith('[image: map]');
    expect(
      planCanvasEdit({
        blocks: withImage,
        find: '| 1 | 2 |',
        replace: '| 1 | 2 |\n| 3 | 4 |',
      })
    ).toHaveProperty('error');
  });
});

test('a replaced document does not repeat its title (#329)', () => {
  expect(withoutTitle({ blocks, markdown: '# Notes\n\nnew' })).toBe('new');
  expect(withoutTitle({ blocks, markdown: '# Other\n\nnew' })).toBe(
    '# Other\n\nnew'
  );
});

test('line breaks survive, but not between blocks or in code', () => {
  expect(withHardBreaks('a\nb\n- c\n- d\n\n```\nx\ny\n```')).toBe(
    'a  \nb\n- c\n- d\n\n```\nx\ny\n```'
  );
});
