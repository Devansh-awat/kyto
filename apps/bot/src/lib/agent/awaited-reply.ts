import type { Message } from '@/harness/types';
import { rawSlackText } from '@/lib/utils/message';

// A ping in the middle of a thread is answered alone (RFC i), so when kyto's
// answer ended on a question, the person's reply to it started nothing (#400).
// Owner's call 2026-12-23: whoever kyto asked may answer without a ping for a
// while. In memory: a restart only costs them the ping.
const AWAIT_MS = 30 * 60 * 1000;
const MAX_AWAITED = 1000;
// The question is at the end, but a source line or an emoji may follow it.
const TAIL_CHARS = 400;
const QUESTION = /\?(?=[\s*_~`")\]]|$)/u;
const LINK = /https?:\/\/\S+/gu;
const USER_MENTION = /<@(?<userId>[A-Z0-9]+)(?:\|[^>]*)?>/gu;

const awaited = new Map<string, number>();
const keyOf = ({
  asUserAccount,
  threadId,
  userId,
}: {
  asUserAccount: boolean;
  threadId: string;
  userId: string;
}) => `${asUserAccount ? 'user' : 'app'}|${threadId}|${userId}`;

export function asksSomething(reply: string): boolean {
  return QUESTION.test(reply.trim().slice(-TAIL_CHARS).replace(LINK, ''));
}

/** Record how kyto's reply to this person ended. */
export function noteReply({
  now = Date.now(),
  reply,
  ...who
}: {
  asUserAccount: boolean;
  now?: number;
  reply: string;
  threadId: string;
  userId: string;
}): void {
  const key = keyOf(who);
  awaited.delete(key);
  if (!asksSomething(reply)) {
    return;
  }
  awaited.set(key, now + AWAIT_MS);
  const oldest = awaited.keys().next().value;
  if (awaited.size > MAX_AWAITED && oldest !== undefined) {
    awaited.delete(oldest);
  }
}

/** Told to leave the thread, kyto waits for nobody's answer in it. */
export function forgetAwaited(threadId: string): void {
  for (const key of awaited.keys()) {
    if (key.split('|')[1] === threadId) {
      awaited.delete(key);
    }
  }
}

/** Is this unpinged message from the person kyto just asked something? */
export function isAwaitedReply({
  asUserAccount,
  message,
  now = Date.now(),
  selfIds,
}: {
  asUserAccount: boolean;
  message: Message;
  now?: number;
  selfIds: (string | undefined)[];
}): boolean {
  const until = awaited.get(
    keyOf({
      asUserAccount,
      threadId: message.threadId,
      userId: message.author.userId,
    })
  );
  if (until === undefined || until <= now) {
    return false;
  }
  // Said to somebody else by name, it is not the answer.
  return [...(rawSlackText(message) ?? '').matchAll(USER_MENTION)].every(
    ([, id]) => selfIds.includes(id)
  );
}
