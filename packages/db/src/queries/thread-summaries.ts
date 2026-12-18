import { eq } from 'drizzle-orm';
import { db } from '../client';
import { threadPromptSizes, threadSummaries } from '../schema';
import { threadsInChannel } from './thread-ids';

export type { ThreadSummary } from '../schema';

/**
 * A thread's compacted history, or undefined if there is none. Kept for good:
 * the thread's messages before it are no longer replayed, so it is the only
 * record of them kyto has.
 */
export async function getThreadSummary(
  threadId: string
): Promise<
  | { coveredCount: number; summary: string; throughMessageId: string }
  | undefined
> {
  const [row] = await db
    .select()
    .from(threadSummaries)
    .where(eq(threadSummaries.threadId, threadId))
    .limit(1);
  if (!row) {
    return;
  }
  return {
    coveredCount: row.coveredCount,
    summary: row.summary,
    throughMessageId: row.throughMessageId,
  };
}

export async function saveThreadSummary({
  coveredCount,
  summary,
  threadId,
  throughMessageId,
}: {
  coveredCount: number;
  summary: string;
  threadId: string;
  throughMessageId: string;
}): Promise<void> {
  await db
    .insert(threadSummaries)
    .values({ coveredCount, summary, threadId, throughMessageId })
    .onConflictDoUpdate({
      set: {
        coveredCount,
        summary,
        throughMessageId,
        updatedAt: new Date(),
      },
      target: threadSummaries.threadId,
    });
}

export async function clearThreadSummary(threadId: string): Promise<void> {
  await db
    .delete(threadSummaries)
    .where(eq(threadSummaries.threadId, threadId));
  await db
    .delete(threadPromptSizes)
    .where(eq(threadPromptSizes.threadId, threadId));
}

/** The thread's last measured request (see threadPromptSizes). */
export async function getThreadPromptSize(
  threadId: string
): Promise<{ inputTokens: number } | undefined> {
  const [row] = await db
    .select({ inputTokens: threadPromptSizes.inputTokens })
    .from(threadPromptSizes)
    .where(eq(threadPromptSizes.threadId, threadId))
    .limit(1);
  return row;
}

export async function saveThreadPromptSize({
  inputTokens,
  threadId,
}: {
  inputTokens: number;
  threadId: string;
}): Promise<void> {
  // The char columns belonged to the old turn-start fold; kept, unused.
  await db
    .insert(threadPromptSizes)
    .values({ inputTokens, requestChars: 0, threadId })
    .onConflictDoUpdate({
      set: { inputTokens, updatedAt: new Date() },
      target: threadPromptSizes.threadId,
    });
}

/**
 * Count, then delete, the compacted history of every thread rooted in one
 * channel. Same contract and same reasoning as `deleteThinkingForChannel`: this
 * is how a self-serve erase reaches a table keyed by THREAD rather than by user.
 * Pass the user's own DM channel. Deliberately NOT usable on a shared channel —
 * that summary is derived from everyone in the room.
 */
export async function deleteSummariesForChannel(
  channelId: string
): Promise<number> {
  const removed = await db
    .delete(threadSummaries)
    .where(threadsInChannel(threadSummaries.threadId, channelId))
    .returning({ threadId: threadSummaries.threadId });
  return removed.length;
}
