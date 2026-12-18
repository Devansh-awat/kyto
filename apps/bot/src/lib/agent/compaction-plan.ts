// One compaction (owner's call 2026-12-18): the model summarizes its whole
// context mid-turn once a request passes the limit (context-trim.ts), and that
// summary is saved for the thread. Later turns replay it, then only the
// messages and work after it. This module renders the block; compaction.ts
// does the IO.

export interface StoredSummary {
  /** How many earlier messages the stored summary accounts for. */
  coveredCount: number;
  summary: string;
  /** Id of the newest message the stored summary accounts for. */
  throughMessageId: string;
}

/**
 * The block for a thread too long to read to the end.
 *
 * There is no count here on purpose: kyto genuinely does not know how many
 * messages it did not see, and inventing a number would be worse than saying
 * so. Compaction is skipped for such a turn, because a slice that does not join
 * onto the stored digest cannot be folded into it — so a digest from before,
 * when there is one, is shown as-is.
 */
export function renderUnreadableBlock({
  summary,
}: {
  summary?: string;
}): string {
  const header =
    '<earlier_in_this_thread>\nThis thread is far too long to read in full — you are seeing only its most recent messages, and there is a large amount of earlier conversation you cannot see. Do not treat the replay below as the beginning.';
  const digest = summary
    ? `\n\nA digest of an earlier part of it:\n\n${summary}`
    : '';
  return `${header}${digest}\n\nUse the Slack history tools to read a specific stretch if you need it, and say plainly that you cannot see the whole thread rather than guessing.\n</earlier_in_this_thread>`;
}

/**
 * The prompt block. It ALWAYS states the count, with or without a summary:
 * silent truncation is what it replaces, so a thread cut without one still
 * leaves the model knowing the conversation has a beginning it cannot see.
 */
export function renderCompactedBlock({
  count,
  summary,
}: {
  count: number;
  summary?: string;
}): string {
  const header = `<earlier_in_this_thread>\nThis thread has ${count} earlier message(s) that are no longer replayed below. They are part of the SAME conversation — do not treat the replayed history as its beginning.`;
  if (!summary) {
    return `${header}\n\nThere is no summary of them, so you are seeing only the count. If anything below seems to reference something you cannot see, it is probably in there — read it with the Slack history tools rather than guessing or asking the user to repeat themselves.\n</earlier_in_this_thread>`;
  }
  return `${header}\n\nYour own summary of everything up to that point (the messages and the work you did on them), written when the context was compacted:\n\n${summary}\n\nThis is a compacted summary, not a transcript. If you need something it does not cover, read the thread with the Slack history tools or run the tool again.\n</earlier_in_this_thread>`;
}
