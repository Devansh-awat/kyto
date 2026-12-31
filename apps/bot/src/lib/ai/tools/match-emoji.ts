import { readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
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
// (tooling/host/index-emoji.py); the pictures are described the same way in the
// sandbox, and the closest few are then compared pixel by pixel.
//
// Many pictures go in one call: a screenshot of 21 emoji took 8 calls of over
// two minutes each, all downloading their candidates into the same folder from
// inside the sandbox (#430). The host fetches them now, once each.

const INDEX_FILE = '.emoji-index.tsv';
const PICTURE_SCRIPT = readFileSync(
  nodePath.join(import.meta.dir, '../../emoji-match/picture.py'),
  'utf8'
);
const EDGE_DIGITS = 16;
const COLOUR_BYTES = 27;
const MAX_PICTURES = 40;
// Compared pixel by pixel, for one picture and for each of many.
const CANDIDATES = 40;
const CANDIDATES_EACH = 24;
const SHOWN = 6;
const SHOWN_EACH = 3;
const DOWNLOADS_AT_ONCE = 24;
const DOWNLOAD_MS = 10_000;
const MAX_EMOJI_BYTES = 1_000_000;
// Of picture.py's `difference`: a resized or re-saved copy stays under the
// first, a recoloured or edited version under the second.
const SAME = 0.04;
const SIMILAR = 0.13;
const FOLDER = '.kyto-emoji';

/** A picture.py description: 64 edge bits, then a 3x3 grid of colours. */
interface Look {
  colours: Uint8Array;
  /** The edge bits, four to an entry. */
  edges: Uint8Array;
}

export function lookOf(hex: string): Look {
  return {
    colours: new Uint8Array(Buffer.from(hex.slice(EDGE_DIGITS), 'hex')),
    edges: Uint8Array.from(hex.slice(0, EDGE_DIGITS), (digit) =>
      Number.parseInt(digit, 16)
    ),
  };
}

// How many bits differ between two hex digits, at `one * 16 + other`: tens of
// thousands of emoji are scored per picture while every other turn waits.
const bitsOf = (digit: number) => digit.toString(2).padStart(4, '0');
const DIFFERENT_BITS = Uint8Array.from({ length: 256 }, (_, pair) => {
  const other = bitsOf(pair % 16);
  return Array.from(bitsOf(Math.floor(pair / 16))).filter(
    (bit, at) => bit !== other[at]
  ).length;
});

/** How unlike two pictures are: edges that differ, then the colours. */
export function unlike(one: Look, other: Look): number {
  let edges = 0;
  for (let at = 0; at < EDGE_DIGITS; at += 1) {
    const pair = (one.edges[at] ?? 0) * 16 + (other.edges[at] ?? 0);
    edges += DIFFERENT_BITS[pair] ?? 0;
  }
  let distance = 0;
  for (let at = 0; at < COLOUR_BYTES; at += 1) {
    distance += Math.abs((one.colours[at] ?? 0) - (other.colours[at] ?? 0));
  }
  return edges / 64 + distance / (255 * COLOUR_BYTES);
}

interface Emoji {
  look: Look;
  name: string;
  url: string;
}
let index: { emoji: Emoji[]; savedAt: number } | undefined;

async function emojiIndex(): Promise<Emoji[]> {
  const path = nodePath.join(sitesRoot(), INDEX_FILE);
  const savedAt = (await stat(path)).mtimeMs;
  if (index?.savedAt !== savedAt) {
    const emoji: Emoji[] = [];
    for (const line of (await readFile(path, 'utf8')).split('\n')) {
      const [name, url, look] = line.split('\t');
      if (name && url && look) {
        emoji.push({ look: lookOf(look), name, url });
      }
    }
    index = { emoji, savedAt };
  }
  return index.emoji;
}

/** The emoji closest to any of a picture's readings, closest first. */
function closest({
  count,
  emoji,
  looks,
}: {
  count: number;
  emoji: Emoji[];
  looks: Look[];
}): number[] {
  const scores = new Float32Array(emoji.length);
  for (const [at, { look }] of emoji.entries()) {
    let best = Number.POSITIVE_INFINITY;
    for (const wanted of looks) {
      best = Math.min(best, unlike(wanted, look));
    }
    scores[at] = best;
  }
  return Array.from(scores.keys())
    .sort((a, b) => (scores[a] ?? 0) - (scores[b] ?? 0))
    .slice(0, count);
}

/** Emoji pictures by their place in the index; one that fails is left out. */
async function download({
  emoji,
  wanted,
}: {
  emoji: Emoji[];
  wanted: number[];
}): Promise<Map<number, Uint8Array>> {
  const pictures = new Map<number, Uint8Array>();
  let next = 0;
  const worker = async () => {
    while (next < wanted.length) {
      const at = wanted[next] ?? 0;
      next += 1;
      const url = emoji[at]?.url ?? '';
      const response = await fetch(url, {
        signal: AbortSignal.timeout(DOWNLOAD_MS),
      }).catch(() => undefined);
      const bytes = response?.ok
        ? await response.bytes().catch(() => undefined)
        : undefined;
      if (bytes && bytes.length <= MAX_EMOJI_BYTES) {
        pictures.set(at, bytes);
      }
    }
  };
  await Promise.all(Array.from({ length: DOWNLOADS_AT_ONCE }, () => worker()));
  return pictures;
}

const verdictOf = (difference: number) => {
  if (difference <= SAME) {
    return 'same picture';
  }
  return difference <= SIMILAR ? 'similar' : 'different picture';
};

export function matchEmojiTool({
  getSandboxContext,
}: {
  getSandboxContext: () => SandboxContext;
}) {
  return tool({
    description: `Find which workspace custom emoji pictures in your sandbox are (someone uploaded one, or crops of a screenshot). It compares each picture with every emoji and gives the closest ones with how alike they are. Crop to just the emoji first: for a screenshot of many, crop them all in one script, then pass every file in ONE call (up to ${MAX_PICTURES}). The other way round, from a name to its picture, is lookupEmoji.`,
    inputSchema: z.object({
      paths: z
        .array(z.string().min(1))
        .min(1)
        .max(MAX_PICTURES)
        .describe('The pictures, in the sandbox, one emoji each.'),
    }),
    execute: async ({ paths }) => {
      try {
        const context = getSandboxContext();
        // Its own folder: calls can run side by side.
        const folder = nodePath.join(
          context.sessionWorkDir,
          FOLDER,
          Bun.randomUUIDv7()
        );
        const script = nodePath.join(folder, 'picture.py');
        const bundle = nodePath.join(folder, 'emoji.bin');
        const pictures = paths
          .map((path) =>
            shellQuote(nodePath.resolve(context.sessionWorkDir, path))
          )
          .join(' ');
        await context.session.writeBinaryFile({
          content: new TextEncoder().encode(PICTURE_SCRIPT),
          path: script,
        });
        const described = await context.session.run({
          command: `python3 -I ${script} ${pictures}`,
        });
        // Each picture as it is and, on a plain background, without that.
        const looks = paths.map((): Look[] => []);
        for (const line of described.stdout.trim().split('\n')) {
          const [at, look] = line.split(' ');
          if (look) {
            looks[Number(at)]?.push(lookOf(look));
          }
        }
        if (looks.every(({ length }) => length === 0)) {
          return {
            error: `Couldn't read ${paths.length === 1 ? 'that picture' : 'any of those pictures'}: ${described.stderr.trim().split('\n').at(-1) || 'no output'}`,
            success: false,
          };
        }
        const emoji = await emojiIndex();
        const single = paths.length === 1;
        const wanted = looks.map((mine) =>
          mine.length > 0
            ? closest({
                count: single ? CANDIDATES : CANDIDATES_EACH,
                emoji,
                looks: mine,
              })
            : []
        );
        const downloaded = await download({
          emoji,
          wanted: [...new Set(wanted.flat())],
        });
        const order = [...downloaded.keys()];
        const placeOf = new Map(order.map((at, place) => [at, place]));
        const head = {
          sizes: order.map((at) => downloaded.get(at)?.length ?? 0),
          wanted: wanted.map((mine) =>
            mine.flatMap((at) => placeOf.get(at) ?? [])
          ),
        };
        await context.session.writeBinaryFile({
          content: Buffer.concat([
            Buffer.from(`${JSON.stringify(head)}\n`),
            ...downloaded.values(),
          ]),
          path: bundle,
        });
        const compared = await context.session.run({
          command: `python3 -I ${script} --compare ${bundle} ${pictures}; code=$?; rm -rf ${folder}; exit $code`,
        });
        const found = paths.map((): { at: number; difference: number }[] => []);
        for (const line of compared.stdout.trim().split('\n')) {
          const [picture, place, difference] = line.split(' ').map(Number);
          const at = order[place ?? -1];
          if (at !== undefined && difference !== undefined) {
            found[picture ?? -1]?.push({ at, difference });
          }
        }
        const listed = await emojiList();
        const matched = found.map((close) =>
          close
            .sort((a, b) => a.difference - b.difference)
            .slice(0, single ? SHOWN : SHOWN_EACH)
            .flatMap(({ at, difference }) => {
              const entry = emoji[at];
              return entry
                ? [
                    {
                      ...(listed[entry.name]
                        ? {}
                        : { gone: 'deleted since the last index' }),
                      difference,
                      name: `:${entry.name}:`,
                      url: entry.url,
                      verdict: verdictOf(difference),
                    },
                  ]
                : [];
            })
        );
        const tops = matched.map(([first]) => first);
        if (tops.every((candidate) => !candidate)) {
          return {
            error: `No emoji picture could be compared: ${compared.stderr.trim().split('\n').at(-1) || 'none downloaded'}`,
            success: false,
          };
        }
        const [top] = tops;
        const summaries = {
          'different picture': `No workspace emoji looks like it (the closest is ${top?.name}, and that is a different picture). Emoji added since last night are not in the index.`,
          'same picture': `It is ${top?.name}.`,
          similar: `Most likely ${top?.name}, or an edited version of it. A screenshot or a different background also lands here: look at both with viewImage before you say so.`,
        };
        const count = (verdict: string) =>
          tops.filter((one) => one?.verdict === verdict).length;
        return {
          results: matched.map((matches, number) => ({
            ...(single ? {} : { path: paths[number] }),
            ...(matches.length > 0
              ? { matches }
              : { error: 'This picture could not be read or compared.' }),
          })),
          success: true,
          summary:
            single && top
              ? summaries[verdictOf(top.difference)]
              : `${count('same picture')} are certain ("same picture"), ${count('similar')} likely ("similar": normal for a screenshot, the best match is usually right), ${paths.length - count('same picture') - count('similar')} have no real match. Emoji added since last night are not in the index.`,
        };
      } catch (error) {
        return { error: errorMessage(error), success: false };
      }
    },
  });
}
