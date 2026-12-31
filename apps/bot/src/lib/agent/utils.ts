import type { ThreadHandle as Thread } from '@/harness/thread';
import { decodeThreadId } from '@/harness/thread-id';
import { slack } from '@/lib/chat';
import { isNativeCodeChannel } from '@/lib/code-channels';
import logger from '@/lib/logger';
import { setSessionStatus } from '@/lib/slack/code-channel-api';
import { errorMessage } from '@/lib/utils/error';

// Slack caps the assistant status at 50 characters, "is " and "…" included.
const STATUS_MAX_CHARS = 50;
// setStatus is rate-limited; a burst of short tool calls would trip it.
const STATUS_MIN_INTERVAL_MS = 1500;
const statuses = new Map<
  string,
  {
    at: number;
    sent: string;
    timer?: ReturnType<typeof setTimeout>;
    wanted?: string;
  }
>();

function statusText(title: string): string {
  const phase = title.replace(/\s+/gu, ' ').trim();
  const lowered = phase.charAt(0).toLowerCase() + phase.slice(1);
  const room = STATUS_MAX_CHARS - 'is …'.length;
  return `is ${lowered.length > room ? lowered.slice(0, room).trimEnd() : lowered}…`;
}

export async function startThinking({
  thread,
}: {
  thread: Thread;
}): Promise<void> {
  const { channel, threadTs } = decodeThreadId(thread.id);
  // A native code channel's one conversation: Slack's own "Working…" for the
  // channel's session, cleared at turn end (executeTurn).
  if (!threadTs && isNativeCodeChannel(channel)) {
    await setSessionStatus({ channel, status: 'processing' });
    return;
  }
  // Slack shows a status only inside a thread.
  if (!threadTs) {
    return;
  }

  await slack
    .setAssistantStatus(channel, threadTs, 'is thinking…')
    .catch((error: unknown) => {
      logger.warn(
        { err: errorMessage(error), threadId: thread.id },
        '[agent] failed to set thinking status'
      );
    });
}

/**
 * The status line names what kyto is doing right now, taken from the card
 * that just started ("Searching the web" → "is searching the web…"), so it
 * reads as real progress rather than a rotating joke.
 */
export function showWorkingOn({
  thread,
  title,
}: {
  thread: Thread;
  title: string;
}): void {
  const { channel, threadTs } = decodeThreadId(thread.id);
  if (!threadTs) {
    return;
  }
  const text = statusText(title);
  const entry = statuses.get(thread.id) ?? { at: 0, sent: '' };
  statuses.set(thread.id, entry);
  entry.wanted = text;
  if (entry.timer || entry.sent === text) {
    return;
  }
  const send = () => {
    entry.timer = undefined;
    const { wanted } = entry;
    if (!wanted || wanted === entry.sent) {
      return;
    }
    entry.at = Date.now();
    entry.sent = wanted;
    slack
      .setAssistantStatus(channel, threadTs, wanted)
      .catch((error: unknown) => {
        logger.warn(
          { err: errorMessage(error), threadId: thread.id },
          '[agent] failed to set working status'
        );
      });
  };
  const wait = STATUS_MIN_INTERVAL_MS - (Date.now() - entry.at);
  if (wait <= 0) {
    send();
    return;
  }
  // The newest phase wins once the rate limit allows: a burst of short calls
  // ends on the one still running, not the first.
  entry.timer = setTimeout(send, wait);
}

export function forgetWorkingOn({ thread }: { thread: Thread }): void {
  clearTimeout(statuses.get(thread.id)?.timer);
  statuses.delete(thread.id);
}
