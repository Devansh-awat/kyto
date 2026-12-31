import { appendThreadWake } from '@repo/db/queries';
import type { ThreadHandle } from '@/harness/thread';
import type { Message } from '@/harness/types';
import { SharedCapError } from '@/lib/errors/shared-cap';
import logger from '@/lib/logger';
import { DAILY_SHARED_CAP_USD } from '@/lib/spend';
import { errorMessage } from '@/lib/utils/error';

type NoticeThread = Pick<ThreadHandle, 'id' | 'post' | 'postEphemeral'>;

// The synthetic messages kyto wakes a thread with (tools/subagent.ts,
// tools/background.ts, agent/wakes.ts), as opposed to one a person sent.
const AUTOMATIC_ID = /^(?:subagent-report|process-report|thread-wake)-/u;
const WAKE_CHAIN = /^thread-wake-(?<depth>\d+)-/u;
const DAY_MS = 24 * 60 * 60 * 1000;
// Past midnight by a little, so the new day's spend is what the wake reads.
const RESET_MARGIN_MS = 60_000;
const MAX_TRACKED_NOTICES = 1000;

const HELD_NOTICE = `_some background work here just finished, but you've hit today's limit on my shared ai budget. i saved the results and will pick them up in this thread just after midnight utc_`;

const lastNoticeDay = new Map<string, number>();

/**
 * Whether an automatic turn should say its work is held, claiming it if so:
 * once per person per thread per UTC day. Seven subagents finishing past the
 * cap once meant seven copies of the notice.
 */
export function claimSharedCapNotice({
  threadId,
  userId,
  now = new Date(),
}: {
  threadId: string;
  userId: string;
  now?: Date;
}): boolean {
  const day = new Date(now).setUTCHours(0, 0, 0, 0);
  const key = `${threadId}:${userId}`;
  if (lastNoticeDay.get(key) === day) {
    return false;
  }
  if (lastNoticeDay.size > MAX_TRACKED_NOTICES) {
    for (const [existing, existingDay] of lastNoticeDay) {
      if (existingDay !== day) {
        lastNoticeDay.delete(existing);
      }
    }
  }
  lastNoticeDay.set(key, day);
  return true;
}

/** Tell the person they are capped. False when Slack took no form of it. */
export async function postSharedCapNotice({
  asUserAccount,
  message,
  text = new SharedCapError(DAILY_SHARED_CAP_USD).message,
  thread,
}: {
  asUserAccount: boolean;
  message: Message;
  text?: string;
  thread: NoticeThread;
}): Promise<boolean> {
  try {
    if (asUserAccount) {
      // The app can't see the user account's DMs: its ephemeral and its post
      // both failed there, and capped people got silence (#452).
      await thread.post({ fromUserAccount: true, markdown: text });
    } else {
      await thread
        .postEphemeral(message.author, text)
        .catch(() => thread.post({ markdown: text }));
    }
    return true;
  } catch (error) {
    logger.warn(
      { err: errorMessage(error), threadId: thread.id },
      '[agent] could not post the shared-cap notice'
    );
    return false;
  }
}

/**
 * A turn refused at its start because the person is capped. Someone who wrote
 * is always answered. An automatic turn carries work that exists nowhere else
 * (a subagent's report), so it is held until the cap resets (#454).
 */
export async function refuseCappedTurn({
  asUserAccount,
  hold = appendThreadWake,
  message,
  now = new Date(),
  thread,
}: {
  asUserAccount: boolean;
  hold?: typeof appendThreadWake;
  message: Message;
  now?: Date;
  thread: NoticeThread;
}): Promise<void> {
  if (!AUTOMATIC_ID.test(message.id)) {
    await postSharedCapNotice({ asUserAccount, message, thread });
    return;
  }
  const { userId } = message.author;
  const resetsAt = new Date(now).setUTCHours(0, 0, 0, 0) + DAY_MS;
  try {
    await hold({
      asUserAccount,
      chain: Number(message.id.match(WAKE_CHAIN)?.[1] ?? 1),
      id: `capped-${resetsAt}-${userId}-${thread.id}${asUserAccount ? '-user' : ''}`,
      note: `Held at ${now.toISOString()} because the shared budget had run out for the day; nobody has seen it yet:\n${message.text}`,
      threadId: thread.id,
      userId,
      wakeAt: new Date(resetsAt + RESET_MARGIN_MS),
    });
  } catch (error) {
    logger.error(
      { err: errorMessage(error), messageId: message.id, threadId: thread.id },
      '[agent] could not hold a capped wake; its work is lost'
    );
    await postSharedCapNotice({ asUserAccount, message, thread });
    return;
  }
  logger.info(
    { messageId: message.id, threadId: thread.id, userId },
    '[agent] capped wake held until the budget resets'
  );
  if (!claimSharedCapNotice({ now, threadId: thread.id, userId })) {
    return;
  }
  const told = await postSharedCapNotice({
    asUserAccount,
    message,
    text: HELD_NOTICE,
    thread,
  });
  if (!told) {
    lastNoticeDay.delete(`${thread.id}:${userId}`);
  }
}
