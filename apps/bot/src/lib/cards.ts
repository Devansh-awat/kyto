import { z } from 'zod';

// Rich output: the model ends an answer with a ```spec fence holding one JSON
// card (a table, charts, fields, buttons). The fence never reaches Slack as
// text; the card is posted under the reply as native blocks. Slack's own
// `table` and `data_visualization` blocks draw it, so no chart is rendered
// anywhere but in Slack.

export const FOLLOW_UP_ACTIONS = Array.from(
  { length: 25 },
  (_, index) => `card_followup_${index}`
);

// Slack's limits (docs.slack.dev, table and data_visualization blocks).
const MAX_BLOCKS = 50;
const MAX_CHARTS = 2;
const MAX_TABLE_ROWS = 100;
const MAX_TABLE_COLUMNS = 20;
const MAX_SERIES = 12;
const MAX_POINTS = 20;
const CHART_TITLE_CHARS = 50;
const CHART_LABEL_CHARS = 20;
const HEADER_CHARS = 150;
const BUTTON_CHARS = 75;
const FIELDS_PER_SECTION = 10;
const SECTION_TEXT_CHARS = 3000;
const MARKDOWN_CHARS = 11_000;

const textSchema = z.object({
  content: z.string(),
  style: z.enum(['plain', 'bold', 'muted']).optional(),
  type: z.literal('Text'),
});
const fieldSchema = z.object({
  label: z.string(),
  type: z.literal('Field'),
  value: z.union([z.string(), z.number()]),
});
const fieldsSchema = z.object({
  children: z.array(fieldSchema),
  type: z.literal('Fields'),
});
const tableSchema = z.object({
  align: z.array(z.enum(['left', 'center', 'right'])).optional(),
  caption: z.string().optional(),
  headers: z.array(z.string()).min(1),
  rows: z.array(z.array(z.union([z.string(), z.number()]))),
  type: z.literal('Table'),
});
const pieSchema = z.object({
  segments: z.array(z.object({ label: z.string(), value: z.number() })).min(1),
  type: z.literal('pie'),
});
const seriesChartSchema = z.object({
  categories: z.array(z.string()).min(1),
  series: z
    .array(z.object({ name: z.string(), values: z.array(z.number()) }))
    .min(1),
  type: z.enum(['bar', 'line', 'area']),
  xLabel: z.string().optional(),
  yLabel: z.string().optional(),
});
const chartSchema = z.object({
  chart: z.discriminatedUnion('type', [pieSchema, seriesChartSchema]),
  title: z.string(),
  type: z.literal('Chart'),
});
const imageSchema = z.object({
  alt: z.string().optional(),
  type: z.literal('Image'),
  url: z.url(),
});
const buttonSchema = z.object({
  label: z.string().min(1),
  style: z.enum(['primary', 'danger', 'default']).optional(),
  type: z.literal('Button'),
});
const linkButtonSchema = z.object({
  label: z.string().min(1),
  type: z.literal('LinkButton'),
  url: z.url(),
});
const actionsSchema = z.object({
  children: z.array(z.union([buttonSchema, linkButtonSchema])).min(1),
  type: z.literal('Actions'),
});

type CardElement =
  | z.infer<typeof actionsSchema>
  | z.infer<typeof chartSchema>
  | z.infer<typeof fieldsSchema>
  | z.infer<typeof imageSchema>
  | z.infer<typeof tableSchema>
  | z.infer<typeof textSchema>
  | { type: 'Divider' }
  | { children: CardElement[]; type: 'Section' }
  | {
      children: CardElement[];
      imageUrl?: string;
      subtitle?: string;
      title?: string;
      type: 'Card';
    };

const elementSchema: z.ZodType<CardElement> = z.lazy(() =>
  z.discriminatedUnion('type', [
    textSchema,
    fieldsSchema,
    tableSchema,
    chartSchema,
    imageSchema,
    actionsSchema,
    z.object({ type: z.literal('Divider') }),
    z.object({ children: z.array(elementSchema), type: z.literal('Section') }),
    z.object({
      children: z.array(elementSchema),
      imageUrl: z.url().optional(),
      subtitle: z.string().optional(),
      title: z.string().optional(),
      type: z.literal('Card'),
    }),
  ])
);

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/**
 * The card a ```spec fence held, as Slack blocks plus the plain text a
 * notification shows. Undefined when it isn't valid JSON or isn't a card.
 */
export function renderCard(
  source: string
): { blocks: unknown[]; fallback: string } | { error: string } {
  let json: unknown;
  try {
    json = JSON.parse(source);
  } catch (error) {
    return {
      error: `not JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const parsed = elementSchema.safeParse(json);
  if (!parsed.success) {
    // Only "not a valid card" was logged, with the spec's first 500 chars,
    // so a dropped card could never be explained (#372).
    return {
      error: parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
    };
  }
  const blocks: unknown[] = [];
  const summary: string[] = [];
  let charts = 0;
  let tables = 0;
  let buttons = 0;

  const add = (element: CardElement): void => {
    switch (element.type) {
      case 'Card': {
        if (element.title) {
          summary.push(element.title);
          blocks.push({
            text: {
              text: clip(element.title, HEADER_CHARS),
              type: 'plain_text',
            },
            type: 'header',
          });
        }
        if (element.subtitle) {
          blocks.push({
            elements: [{ text: element.subtitle, type: 'mrkdwn' }],
            type: 'context',
          });
        }
        if (element.imageUrl) {
          blocks.push({
            alt_text: element.title ?? 'image',
            image_url: element.imageUrl,
            type: 'image',
          });
        }
        for (const child of element.children) {
          add(child);
        }
        return;
      }
      case 'Section': {
        for (const child of element.children) {
          add(child);
        }
        return;
      }
      case 'Text': {
        if (element.style === 'muted') {
          blocks.push({
            elements: [
              {
                text: clip(element.content, SECTION_TEXT_CHARS),
                type: 'mrkdwn',
              },
            ],
            type: 'context',
          });
          return;
        }
        const content =
          element.style === 'bold' ? `**${element.content}**` : element.content;
        blocks.push({ text: clip(content, MARKDOWN_CHARS), type: 'markdown' });
        return;
      }
      case 'Fields': {
        for (
          let start = 0;
          start < element.children.length;
          start += FIELDS_PER_SECTION
        ) {
          blocks.push({
            fields: element.children
              .slice(start, start + FIELDS_PER_SECTION)
              .map((field) => ({
                text: clip(`*${field.label}*\n${field.value}`, 2000),
                type: 'mrkdwn',
              })),
            type: 'section',
          });
        }
        return;
      }
      case 'Table': {
        // Slack draws one table per message.
        if (tables >= 1) {
          return;
        }
        tables += 1;
        const columns = Math.min(element.headers.length, MAX_TABLE_COLUMNS);
        const cell = (value: string | number | undefined) => ({
          text: String(value ?? '') || ' ',
          type: 'raw_text',
        });
        const rows = element.rows.slice(0, MAX_TABLE_ROWS);
        blocks.push({
          ...(element.align
            ? {
                column_settings: element.align
                  .slice(0, columns)
                  .map((align) => ({ align, is_wrapped: true })),
              }
            : {}),
          rows: [element.headers, ...rows].map((row) =>
            Array.from({ length: columns }, (_, index) => cell(row[index]))
          ),
          type: 'table',
        });
        const cut =
          element.rows.length > MAX_TABLE_ROWS
            ? ` (first ${MAX_TABLE_ROWS} of ${element.rows.length} rows)`
            : '';
        if (element.caption || cut) {
          blocks.push({
            elements: [
              { text: `${element.caption ?? ''}${cut}`, type: 'mrkdwn' },
            ],
            type: 'context',
          });
        }
        return;
      }
      case 'Chart': {
        if (charts >= MAX_CHARTS) {
          return;
        }
        charts += 1;
        const title = clip(element.title, CHART_TITLE_CHARS);
        summary.push(title);
        const { chart } = element;
        if (chart.type === 'pie') {
          blocks.push({
            chart: {
              segments: chart.segments.slice(0, MAX_SERIES).map((segment) => ({
                label: clip(segment.label, CHART_LABEL_CHARS),
                value: segment.value,
              })),
              type: 'pie',
            },
            title,
            type: 'data_visualization',
          });
          return;
        }
        const categories = chart.categories
          .slice(0, MAX_POINTS)
          .map((category) => clip(category, CHART_LABEL_CHARS));
        blocks.push({
          chart: {
            axis_config: {
              categories,
              ...(chart.xLabel
                ? { x_label: clip(chart.xLabel, CHART_TITLE_CHARS) }
                : {}),
              ...(chart.yLabel
                ? { y_label: clip(chart.yLabel, CHART_TITLE_CHARS) }
                : {}),
            },
            series: chart.series.slice(0, MAX_SERIES).map((series) => ({
              // Every category needs exactly one point in every series.
              data: categories.map((label, index) => ({
                label,
                value: series.values[index] ?? 0,
              })),
              name: clip(series.name, CHART_LABEL_CHARS),
            })),
            type: chart.type,
          },
          title,
          type: 'data_visualization',
        });
        return;
      }
      case 'Image': {
        blocks.push({
          alt_text: element.alt ?? 'image',
          image_url: element.url,
          type: 'image',
        });
        return;
      }
      case 'Divider': {
        blocks.push({ type: 'divider' });
        return;
      }
      case 'Actions': {
        const elements = element.children.flatMap((child, index): unknown[] => {
          const text = {
            text: clip(child.label, BUTTON_CHARS),
            type: 'plain_text',
          };
          if (child.type === 'LinkButton') {
            // Unique per card: Slack refuses a message whose buttons repeat
            // an action id.
            return [
              {
                action_id: `card_link_${index}`,
                text,
                type: 'button',
                url: child.url,
              },
            ];
          }
          const actionId = FOLLOW_UP_ACTIONS[buttons];
          if (!actionId) {
            return [];
          }
          buttons += 1;
          return [
            {
              action_id: actionId,
              text,
              type: 'button',
              // The question the click asks is exactly the label the clicker read.
              value: text.text,
              ...(child.style && child.style !== 'default'
                ? { style: child.style }
                : {}),
            },
          ];
        });
        if (elements.length > 0) {
          blocks.push({ elements, type: 'actions' });
        }
        return;
      }
      default:
        return;
    }
  };

  add(parsed.data);
  if (blocks.length === 0) {
    return { error: 'the card has nothing to show' };
  }
  return {
    blocks: blocks.slice(0, MAX_BLOCKS),
    fallback: summary.join(' · ') || 'a card',
  };
}

const FENCE_OPEN = '```spec';

/**
 * Takes ```spec fences out of streamed reply text as it arrives, keeping
 * their bodies for `renderCard`. Everything else passes straight through;
 * only the start of a line that could still become the fence is held.
 */
export function createCardExtractor(): {
  flush: () => string;
  push: (text: string) => string;
  specs: string[];
} {
  const specs: string[] = [];
  let inSpec = false;
  let body = '';
  let held = '';
  let midLine = false;

  const couldOpen = (line: string): boolean => {
    const start = line.trimStart();
    return start.length <= FENCE_OPEN.length
      ? FENCE_OPEN.startsWith(start)
      : start.startsWith(FENCE_OPEN);
  };

  const push = (text: string): string => {
    let out = '';
    for (const piece of text.split(/(?<newline>\n)/u)) {
      if (piece === '') {
        continue;
      }
      if (piece === '\n') {
        if (inSpec) {
          if (held.trim() === '```') {
            inSpec = false;
            specs.push(body);
            body = '';
          } else {
            body += `${held}\n`;
          }
          held = '';
        } else if (midLine) {
          out += '\n';
        } else if (held.trimStart().startsWith(FENCE_OPEN)) {
          inSpec = true;
          held = '';
        } else {
          out += `${held}\n`;
          held = '';
        }
        midLine = false;
        continue;
      }
      if (inSpec) {
        held += piece;
        continue;
      }
      if (midLine) {
        out += piece;
        continue;
      }
      held += piece;
      if (!couldOpen(held)) {
        out += held;
        held = '';
        midLine = true;
      }
    }
    return out;
  };

  const flush = (): string => {
    if (inSpec) {
      // A fence the model never closed still holds a card.
      body += held;
      if (body.trim()) {
        specs.push(body);
      }
      inSpec = false;
      body = '';
      held = '';
      return '';
    }
    const rest = held.trimStart().startsWith(FENCE_OPEN) ? '' : held;
    held = '';
    return rest;
  };

  return { flush, push, specs };
}
