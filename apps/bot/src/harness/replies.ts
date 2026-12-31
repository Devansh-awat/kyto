import type { WebClient } from '@slack/web-api';
import type { RawSlackMessage } from './harness';

const MS_PER_SECOND = 1000;
const SECONDS_PER_DAY = 86_400;

/**
 * A thread's raw messages, oldest first. Slack pages a thread NEWEST first
 * (each page oldest-first inside, and led by the thread's first message)
 * unless only `oldest` is given, when it pages forward; measured 2026-12-23.
 * Taken for forward paging, a thread past one page came back in the wrong
 * order and "the newest 40" were from hours earlier (#84). So `latest` always
 * goes along, and the pages are put in order here.
 */
export async function readReplies({
  channel,
  client,
  cursor,
  latest,
  oldest,
  pages,
  pageSize,
  threadTs,
  want = Number.POSITIVE_INFINITY,
}: {
  channel: string;
  client: WebClient;
  cursor?: string;
  latest?: string;
  oldest: string | undefined;
  pages: number;
  pageSize: number;
  threadTs: string;
  /** Stop once this many replies are in; the rest are older. */
  want?: number;
}): Promise<{ nextCursor?: string; raw: RawSlackMessage[] }> {
  const byTs = new Map<string, RawSlackMessage>();
  let nextCursor = cursor;
  // A day ahead, so a clock behind Slack's never hides the newest message.
  const until =
    latest ?? (Date.now() / MS_PER_SECOND + SECONDS_PER_DAY).toFixed(6);
  for (let page = 0; page < pages; page += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each page needs the cursor of the one before.
    const result = await client.conversations.replies({
      channel,
      ...(nextCursor ? { cursor: nextCursor } : {}),
      inclusive: latest !== undefined,
      latest: until,
      ...(oldest ? { oldest } : {}),
      limit: pageSize,
      ts: threadTs,
    });
    for (const message of (result.messages ?? []) as RawSlackMessage[]) {
      if (message.ts) {
        byTs.set(message.ts, message);
      }
    }
    nextCursor = result.response_metadata?.next_cursor || undefined;
    if (!nextCursor || byTs.size > want) {
      break;
    }
  }
  return {
    nextCursor,
    raw: [...byTs.values()].sort((a, b) => Number(a.ts) - Number(b.ts)),
  };
}
