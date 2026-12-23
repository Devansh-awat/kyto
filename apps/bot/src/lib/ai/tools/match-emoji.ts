import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import nodePath from 'node:path';
import type { SandboxContext } from '@repo/ai';
import { tool } from 'ai';
import { z } from 'zod';
import { sitesRoot } from '@/lib/sites/paths';
import { errorMessage } from '@/lib/utils/error';
import { emojiList } from './emoji';
import { shellQuote } from './workspace-files';

// "Which emoji is this picture?" Without it kyto guessed at names, downloaded
// 1,493 of the 69,000 emoji to compare bytes, and still had no answer (#398).
// The host indexes what every emoji looks like each night
// (tooling/host/index-emoji.py); the picture is described the same way in the
// sandbox, and the closest few are then compared pixel by pixel.

const INDEX_FILE = '.emoji-index.tsv';
const PICTURE_SCRIPT = readFileSync(
  nodePath.join(import.meta.dir, '../../emoji-match/picture.py'),
  'utf8'
);
const EDGE_DIGITS = 16;
const CANDIDATES = 40;
const SHOWN = 6;
// Of picture.py's `difference`: a resized or re-saved copy stays under the
// first, a recoloured or edited version under the second.
const SAME = 0.04;
const SIMILAR = 0.13;
const FOLDER = '.kyto-emoji';

const bitsOf = (hex: string): string =>
  Array.from(hex, (digit) =>
    Number.parseInt(digit, 16).toString(2).padStart(4, '0')
  ).join('');

/** How unlike two descriptions are: edges that differ, then the colours. */
export function unlike(one: string, other: string): number {
  const theirEdges = bitsOf(other.slice(0, EDGE_DIGITS));
  const edges = Array.from(bitsOf(one.slice(0, EDGE_DIGITS))).filter(
    (bit, at) => bit !== theirEdges[at]
  ).length;
  const colours = (text: string) => Buffer.from(text.slice(EDGE_DIGITS), 'hex');
  const mine = colours(one);
  const theirs = colours(other);
  let distance = 0;
  for (const [index, value] of mine.entries()) {
    distance += Math.abs(value - (theirs[index] ?? 0));
  }
  return edges / 64 + distance / (255 * Math.max(1, mine.length));
}

export function matchEmojiTool({
  getSandboxContext,
}: {
  getSandboxContext: () => SandboxContext;
}) {
  return tool({
    description:
      'Find which workspace custom emoji a picture in your sandbox is (someone uploaded one, or a crop of a screenshot). It compares the picture with every emoji and gives the closest ones with how alike they are. Crop to just the emoji first. The other way round, from a name to its picture, is lookupEmoji.',
    inputSchema: z.object({
      path: z.string().min(1).describe('The picture, in the sandbox.'),
    }),
    execute: async ({ path }) => {
      try {
        const context = getSandboxContext();
        const folder = nodePath.join(context.sessionWorkDir, FOLDER);
        const script = nodePath.join(folder, 'picture.py');
        await context.session.writeBinaryFile({
          content: new TextEncoder().encode(PICTURE_SCRIPT),
          path: script,
        });
        const picture = shellQuote(
          nodePath.resolve(context.sessionWorkDir, path)
        );
        const described = await context.session.run({
          command: `python3 -I ${script} ${picture}`,
        });
        // The picture as it is and, on a plain background, without that.
        const wanted = described.stdout.trim().split('\n').filter(Boolean);
        if (described.exitCode !== 0 || wanted.length === 0) {
          return {
            error: `Couldn't read that picture: ${described.stderr.trim().split('\n').at(-1) ?? 'no output'}`,
            success: false,
          };
        }
        const index = await readFile(
          nodePath.join(sitesRoot(), INDEX_FILE),
          'utf8'
        );
        const close: { name: string; score: number; url: string }[] = [];
        for (const line of index.split('\n')) {
          const [name, url, look] = line.split('\t');
          if (name && url && look) {
            close.push({
              name,
              score: Math.min(...wanted.map((one) => unlike(one, look))),
              url,
            });
          }
        }
        const best = close
          .sort((a, b) => a.score - b.score)
          .slice(0, CANDIDATES);
        const downloads = best.map(({ url }, at) => `${at} ${url}`).join('\n');
        const compared = await context.session.run({
          command: `cd ${folder} && rm -f candidate-* && echo ${shellQuote(downloads)} | xargs -P 12 -L 1 sh -c 'curl -fsSL -m 15 -o "candidate-$0" "$1" || true' ; python3 -I ${script} ${picture} candidate-*`,
        });
        const matches = compared.stdout
          .trim()
          .split('\n')
          .flatMap((line) => {
            const [file, difference] = line.split(' ');
            const entry = best[Number(file?.replace('candidate-', ''))];
            return entry && difference
              ? [{ difference: Number(difference), ...entry }]
              : [];
          })
          .sort((a, b) => a.difference - b.difference)
          .slice(0, SHOWN);
        const [top] = matches;
        if (!top) {
          return {
            error: 'No emoji picture could be compared.',
            success: false,
          };
        }
        const listed = await emojiList();
        const verdict = (difference: number) => {
          if (difference <= SAME) {
            return 'same picture';
          }
          return difference <= SIMILAR ? 'similar' : 'different picture';
        };
        const summaries = {
          'different picture': `No workspace emoji looks like it (the closest is :${top.name}:, and that is a different picture). Emoji added since last night are not in the index.`,
          'same picture': `It is :${top.name}:.`,
          similar: `Most likely :${top.name}:, or an edited version of it. A screenshot or a different background also lands here: look at both with viewImage before you say so.`,
        };
        return {
          matches: matches.map(({ difference, name, url }) => ({
            ...(listed[name] ? {} : { gone: 'deleted since the last index' }),
            difference,
            name: `:${name}:`,
            url,
            verdict: verdict(difference),
          })),
          success: true,
          summary: summaries[verdict(top.difference)],
        };
      } catch (error) {
        return { error: errorMessage(error), success: false };
      }
    },
  });
}
