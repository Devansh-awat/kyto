// A canvas as markdown, and a text edit of that markdown as Slack's section
// edits. Slack only hands a canvas back as HTML and only edits it by section
// id, so the model used to turn 10k characters of HTML into markdown by hand
// and resend all of it to remove one row (#350).
//
// What Slack's `canvases.edit` really does, measured 2026-12-23:
// - one change per call;
// - a list ITEM replaced with text that has no list marker is changed in place;
//   with a marker it becomes a new list placed after the old one;
// - a LIST's own id (`<ul id>`) can be replaced, but deleting it does nothing:
//   its items have to be deleted;
// - a table has no id: a cell can be replaced, a row can't be added or removed;
// - replacing the whole document keeps the first heading (the title).

type BlockKind =
  | 'code'
  | 'heading'
  | 'list'
  | 'other'
  | 'paragraph'
  | 'quote'
  | 'rule'
  | 'table';

interface Section {
  id?: string;
  /** Its text without list or quote markers. */
  text: string;
}

export interface CanvasBlock {
  /** The id that replaces the block, when Slack gives it one. */
  id?: string;
  kind: BlockKind;
  markdown: string;
  /** A list's items or a quote's paragraphs, one per line of `markdown`. */
  parts: Section[];
  /** A table's rows of cells. */
  rows?: Section[][];
}

export type CanvasChange =
  | { markdown: string; operation: 'replace'; sectionId?: string }
  | { operation: 'delete'; sectionId: string };

interface Node {
  attrs: Record<string, string>;
  children: Node[];
  tag: string;
  text: string;
}

const TOKEN =
  /<(?<slash>\/?)(?<tag>[a-z][a-z0-9]*)(?<attributes>(?:[^>"']|"[^"]*"|'[^']*')*)>|(?<text>[^<]+)/giu;
const ATTRIBUTE =
  /(?<name>[a-z-]+)=(?:"(?<doubleQuoted>[^"]*)"|'(?<singleQuoted>[^']*)')/giu;
const VOID_TAGS = new Set(['br', 'hr', 'img']);
const HEADING = /^h(?<level>[1-6])$/u;
const LIST_STYLES: Record<string, 'bullet' | 'check' | 'number'> = {
  '5': 'bullet',
  '6': 'number',
  '7': 'check',
};
const LIST_LINE =
  /^(?<indent>\s*)(?<marker>- \[[ x]\] |[-*] |\d+\. )(?<text>.*)$/u;
const BLOCK_START = /^\s*(?:#{1,6} |[-*] |\d+\. |>|\||```|---$)/u;
const MENTION = /^[@#][A-Z][A-Z0-9]{5,}$/u;
const TITLE = /^#\s+(?<title>.+)\n*/u;
const EDGE_SPACE = /^(?<before>\s*)(?<text>[\s\S]*?)(?<after>\s*)$/u;

function decode(text: string): string {
  return text
    .replace(/&nbsp;/gu, ' ')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&#0?39;|&apos;/gu, "'")
    .replace(/&amp;/gu, '&');
}

function parseHtml(html: string): Node {
  const root: Node = { attrs: {}, children: [], tag: 'root', text: '' };
  const stack = [root];
  for (const [, closing, name, rawAttrs, text] of html.matchAll(TOKEN)) {
    const parent = stack.at(-1) ?? root;
    if (text !== undefined) {
      parent.children.push({
        attrs: {},
        children: [],
        tag: '#text',
        text: decode(text),
      });
      continue;
    }
    const tag = (name ?? '').toLowerCase();
    if (closing) {
      const open = stack.findLastIndex((ancestor) => ancestor.tag === tag);
      if (open > 0) {
        stack.length = open;
      }
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const [, key, double, single] of (rawAttrs ?? '').matchAll(
      ATTRIBUTE
    )) {
      attrs[(key ?? '').toLowerCase()] = decode(double ?? single ?? '');
    }
    const node: Node = { attrs, children: [], tag, text: '' };
    parent.children.push(node);
    if (!VOID_TAGS.has(tag)) {
      stack.push(node);
    }
  }
  return root;
}

/** Wrapped so that `<b>word </b>` is `**word** `, which markdown accepts. */
function mark(text: string, marker: string): string {
  const [, before = '', inner = '', after = ''] = EDGE_SPACE.exec(text) ?? [];
  return inner ? `${before}${marker}${inner}${marker}${after}` : text;
}

function inline(node: Node): string {
  if (node.tag === '#text') {
    return node.text;
  }
  if (node.tag === 'br') {
    return '\n';
  }
  const text = node.children.map(inline).join('');
  switch (node.tag) {
    case 'b':
    case 'strong':
      return mark(text, '**');
    case 'i':
    case 'em':
      return mark(text, '_');
    case 'del':
    case 's':
      return mark(text, '~~');
    case 'code':
      return mark(text, '`');
    case 'a':
    case 'lnk': {
      const { href } = node.attrs;
      if (href) {
        return text && text !== href ? `[${text}](${href})` : href;
      }
      return MENTION.test(text) ? `![](${text})` : text;
    }
    default:
      return text;
  }
}

const oneLine = (node: Node): string =>
  inline(node)
    .replace(/\s*\n\s*/gu, ' ')
    .trim();

function listBlock(ul: Node, style: string): CanvasBlock {
  const kind = LIST_STYLES[style] ?? 'bullet';
  const lines: string[] = [];
  const parts: Section[] = [];
  const walk = (list: Node, depth: number): void => {
    let number = 0;
    for (const child of list.children) {
      if (child.tag === 'ul' || child.tag === 'ol') {
        walk(child, depth + 1);
        continue;
      }
      if (child.tag !== 'li') {
        continue;
      }
      number += 1;
      let marker = '- ';
      if (kind === 'number') {
        marker = `${number}. `;
      } else if (kind === 'check') {
        marker = child.attrs.class?.includes('checked') ? '- [x] ' : '- [ ] ';
      }
      const text = oneLine(child);
      // An ordered list's children sit under its text, three characters in.
      lines.push(
        `${' '.repeat(depth * (kind === 'number' ? 3 : 2))}${marker}${text}`
      );
      parts.push({ id: child.attrs.id, text });
    }
  };
  walk(ul, 0);
  return { id: ul.attrs.id, kind: 'list', markdown: lines.join('\n'), parts };
}

function tableBlock(table: Node): CanvasBlock {
  const rows: Section[][] = [];
  const walk = (node: Node): void => {
    for (const child of node.children) {
      if (child.tag === 'tr') {
        rows.push(
          child.children
            .filter(({ tag }) => tag === 'td' || tag === 'th')
            .map((cell) => {
              const paragraphs = cell.children.filter(({ tag }) => tag === 'p');
              return {
                // Two paragraphs in one cell: no single section to replace.
                id:
                  paragraphs.length === 1 ? paragraphs[0]?.attrs.id : undefined,
                text: oneLine(cell).replaceAll('|', '\\|'),
              };
            })
        );
      } else {
        walk(child);
      }
    }
  };
  walk(table);
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`;
  const [head = [], ...body] = rows;
  return {
    kind: 'table',
    markdown: [
      line(head.map(({ text }) => text)),
      line(head.map(() => '---')),
      ...body.map((row) => line(row.map(({ text }) => text))),
    ].join('\n'),
    parts: [],
    rows,
  };
}

/** The blocks of a canvas, in order. Empty paragraphs are left out. */
export function parseCanvas(html: string): CanvasBlock[] {
  const blocks: CanvasBlock[] = [];
  const add = (block: Omit<CanvasBlock, 'parts'> & { parts?: Section[] }) => {
    if (block.markdown.trim()) {
      blocks.push({ parts: [], ...block });
    }
  };
  const walk = (node: Node): void => {
    for (const child of node.children) {
      const { attrs, tag } = child;
      const level = HEADING.exec(tag)?.[1];
      if (level) {
        const text = oneLine(child);
        add({
          id: attrs.id,
          kind: 'heading',
          markdown: text && `${'#'.repeat(Number(level))} ${text}`,
        });
      } else if (tag === 'p' && attrs.class?.includes('prettyprint')) {
        add({
          id: attrs.id,
          kind: 'code',
          markdown: `\`\`\`\n${inline(child).trimEnd()}\n\`\`\``,
        });
      } else if (tag === 'p' || tag === '#text') {
        add({
          id: attrs.id,
          kind: 'paragraph',
          markdown: inline(child).trim(),
        });
      } else if (tag === 'blockquote') {
        const parts = child.children
          .filter((quoted) => quoted.tag === 'p')
          .map((quoted) => ({
            id: quoted.attrs.id,
            text: inline(quoted).trim(),
          }))
          .filter(({ text }) => text);
        add({
          kind: 'quote',
          markdown: parts
            .map(({ text }) => text.replace(/^/gmu, '> '))
            .join('\n'),
          parts,
        });
      } else if (tag === 'table') {
        blocks.push(tableBlock(child));
      } else if (tag === 'hr') {
        add({ kind: 'rule', markdown: '---' });
      } else if (tag === 'img') {
        add({
          id: attrs.id,
          kind: 'other',
          markdown: `[image${attrs.alt ? `: ${attrs.alt}` : ''}]`,
        });
      } else if (
        tag === 'div' &&
        (attrs['data-section-style'] ?? '') in LIST_STYLES
      ) {
        for (const list of child.children) {
          if (list.tag === 'ul' || list.tag === 'ol') {
            blocks.push(listBlock(list, attrs['data-section-style'] ?? ''));
          }
        }
      } else if (tag === 'div' && attrs.class?.includes('flexbox-column')) {
        // Side by side on the page; a rewrite would stack them.
        blocks.push({ kind: 'other', markdown: '[column]', parts: [] });
        walk(child);
      } else if (tag === 'div') {
        walk(child);
      } else {
        add({ kind: 'other', markdown: inline(child).trim() });
      }
    }
  };
  walk(parseHtml(html));
  return blocks;
}

const SEPARATOR = '\n\n';

export function renderCanvas(blocks: CanvasBlock[]): string {
  return blocks.map(({ markdown }) => markdown).join(SEPARATOR);
}

/**
 * Markdown for Slack: a single newline inside a paragraph is a line break in
 * the canvas, which markdown only keeps with two spaces before it.
 */
export function withHardBreaks(markdown: string): string {
  let fenced = false;
  const lines = markdown.split('\n');
  return lines
    .map((line, index) => {
      if (line.trimStart().startsWith('```')) {
        fenced = !fenced;
        return line;
      }
      const next = lines[index + 1];
      if (line.startsWith('>') && next?.startsWith('>')) {
        return `${line.trimEnd()}  `;
      }
      const breaks =
        !(fenced || BLOCK_START.test(line)) &&
        line.trim() !== '' &&
        next !== undefined &&
        next.trim() !== '' &&
        !BLOCK_START.test(next);
      return breaks ? `${line.trimEnd()}  ` : line;
    })
    .join('\n');
}

/**
 * The document without a first heading the canvas already has: a whole-document
 * replace keeps the old one, so the title came out twice (#329).
 */
export function withoutTitle({
  blocks,
  markdown,
}: {
  blocks: CanvasBlock[];
  markdown: string;
}): string {
  const title = TITLE.exec(markdown);
  const [first] = blocks;
  const same =
    title &&
    first?.kind === 'heading' &&
    first.markdown.trim() === `# ${title[1]?.trim()}`;
  return same ? markdown.slice(title[0].length) : markdown;
}

function tableRows(markdown: string): string[][] | undefined {
  const lines = markdown.split('\n').filter((line) => line.trim());
  if (!lines.every((line) => line.trim().startsWith('|'))) {
    return;
  }
  return lines
    .filter((_, index) => index !== 1)
    .map((line) =>
      line
        .trim()
        .replace(/^\||\|$/gu, '')
        .split(/(?<!\\)\|/u)
        .map((cell) => cell.trim())
    );
}

const sectionChange = (sectionId: string, markdown: string): CanvasChange =>
  markdown.trim()
    ? {
        markdown: withHardBreaks(markdown.trim()),
        operation: 'replace',
        sectionId,
      }
    : { operation: 'delete', sectionId };

/** Each section whose text changed. Undefined when one of them has no id. */
function changedSections(
  before: Section[],
  after: string[]
): CanvasChange[] | undefined {
  const changes: CanvasChange[] = [];
  for (const [index, section] of before.entries()) {
    const text = after[index] ?? '';
    if (text === section.text) {
      continue;
    }
    if (!section.id) {
      return;
    }
    changes.push(sectionChange(section.id, text));
  }
  return changes;
}

/** One block turned into `next`, or undefined when Slack has no way to. */
function changeBlock(
  block: CanvasBlock,
  next: string
): CanvasChange[] | undefined {
  if (next === block.markdown) {
    return [];
  }
  if (block.kind === 'table') {
    const rows = tableRows(next);
    const old = block.rows ?? [];
    const sameShape =
      rows?.length === old.length &&
      old.every((row, index) => row.length === rows[index]?.length);
    return rows && sameShape
      ? changedSections(old.flat(), rows.flat())
      : undefined;
  }
  if (block.kind === 'quote') {
    const lines = next ? next.split('\n') : [];
    if (!lines.every((line) => line.startsWith('>'))) {
      return;
    }
    const texts = lines.map((line) => line.replace(/^>\s?/u, ''));
    if (block.parts.length === 1) {
      return changedSections(block.parts, [texts.join('\n')]);
    }
    const oneLineEach = block.parts.every(({ text }) => !text.includes('\n'));
    return oneLineEach && texts.length <= block.parts.length
      ? changedSections(block.parts, texts)
      : undefined;
  }
  if (block.kind === 'list') {
    if (!next.trim()) {
      return changedSections(block.parts, []);
    }
    // The same list with other words in it: each item is changed in place,
    // which keeps its comments and its tick.
    const old = block.markdown.split('\n').map((line) => LIST_LINE.exec(line));
    const lines = next.split('\n').map((line) => LIST_LINE.exec(line));
    const sameItems =
      lines.length === old.length &&
      lines.every(
        (line, index) =>
          line?.[3] &&
          line[1] === old[index]?.[1] &&
          line[2] === old[index]?.[2]
      );
    if (sameItems) {
      return changedSections(
        block.parts,
        lines.map((line) => line?.[3] ?? '')
      );
    }
  }
  if (!block.id || block.kind === 'other') {
    return;
  }
  return [sectionChange(block.id, next)];
}

/**
 * Turns "replace this exact text with that" on a canvas's markdown into the
 * fewest section edits, or a rewrite of the whole document where Slack has no
 * smaller one (a table row added or removed).
 */
export function planCanvasEdit({
  blocks,
  find,
  replace,
}: {
  blocks: CanvasBlock[];
  find: string;
  replace: string;
}): { changes: CanvasChange[] } | { error: string } {
  const whole = renderCanvas(blocks);
  const at = whole.indexOf(find);
  if (at < 0) {
    return {
      error:
        'That text is not in the canvas as written. Copy `find` exactly from canvasRead (or from `content` here), markers and all.',
    };
  }
  if (whole.indexOf(find, at + 1) >= 0) {
    return {
      error: `That text is in the canvas ${whole.split(find).length - 1} times. Include more of what is around it so it matches one place.`,
    };
  }
  const end = at + find.length;
  let offset = 0;
  const touched: { block: CanvasBlock; from: number; to: number }[] = [];
  for (const block of blocks) {
    const to = offset + block.markdown.length;
    // A match that ends in the gap after a block belongs to that block.
    if (offset < end && to + SEPARATOR.length > at && to >= at) {
      touched.push({ block, from: offset, to });
    }
    offset = to + SEPARATOR.length;
  }
  const [first] = touched;
  const last = touched.at(-1);
  if (!(first && last)) {
    return { error: 'There is nothing to change there.' };
  }
  const next = (
    whole.slice(first.from, at) +
    replace +
    whole.slice(end, Math.max(end, last.to))
  ).replace(/^\n+|\n+$/gu, '');

  const pieces = next.includes('```') ? [next] : next.split(SEPARATOR);
  if (pieces.length === touched.length) {
    const changes = touched.map(({ block }, index) =>
      changeBlock(block, pieces[index] ?? '')
    );
    if (changes.every((change) => change !== undefined)) {
      return { changes: changes.flat() };
    }
  } else if (touched.every(({ block }) => block.id && block.kind !== 'other')) {
    // The first block becomes all of the new text; the rest go.
    const removals = touched
      .slice(next ? 1 : 0)
      .map(({ block }) => changeBlock(block, ''));
    if (first.block.id && removals.every((change) => change !== undefined)) {
      return {
        changes: [
          ...(next ? [sectionChange(first.block.id, next)] : []),
          ...removals.flat(),
        ],
      };
    }
  }
  if (blocks.some(({ kind }) => kind === 'other')) {
    return {
      error:
        "Slack can't make this change in place, and rewriting the whole canvas would lose its images or columns. Change the text around it instead, or ask the person to do this one by hand.",
    };
  }
  return {
    changes: [
      {
        markdown: withHardBreaks(
          withoutTitle({
            blocks,
            markdown: whole.slice(0, at) + replace + whole.slice(end),
          })
        ),
        operation: 'replace',
      },
    ],
  };
}
