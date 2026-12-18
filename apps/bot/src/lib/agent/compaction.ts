import { getThreadSummary, saveThreadSummary } from '@repo/db/queries';
import type { StoredSummary } from '@/lib/agent/compaction-plan';
import { forgetThinking } from '@/lib/agent/thinking';
import logger from '@/lib/logger';

// ONE compaction for a thread (owner's call 2026-12-18). It used to be three:
// a turn-start fold of old Slack messages (its own model call, awaited before
// the reply: 30-110s when it timed out, and the folded messages vanished from
// the prompt that turn), a separate fold of the stored reasoning, and the
// mid-turn summary, thrown away at the end of its turn.
//
// Now the mid-turn summary is the only one. When a request passes the limit
// (context-trim.ts: ~276k tokens, measured), the model summarizes EVERYTHING it
// has, from the same request, so it is a cache read; that summary is saved
// here. Later turns replay it, then only the Slack messages after the message
// that turn answered, then only the work stored after it (thinking.ts).
//
// Everyone in the thread sees the one summary, private reads included (owner's
// call 2026-12-18: what kyto was asked to read in a thread is part of it).

/** This thread's saved summary, or undefined if it has none. Kept for good. */
export function loadThreadSummary(
  threadId: string
): Promise<StoredSummary | undefined> {
  return getThreadSummary(threadId).catch(() => undefined);
}

/**
 * Save a mid-turn summary as the thread's: it covers every message up to the
 * one the turn answered and all the work stored so far, so that work is
 * dropped from the store (the turn's own later work is stored at its end).
 */
export async function saveCompaction({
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
  try {
    await saveThreadSummary({
      coveredCount,
      summary,
      threadId,
      throughMessageId,
    });
    await forgetThinking(threadId);
    logger.info(
      { chars: summary.length, coveredCount, threadId, throughMessageId },
      '[compaction] saved the thread summary'
    );
  } catch (error) {
    logger.warn({ err: error, threadId }, '[compaction] could not save');
  }
}
