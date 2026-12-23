import { recordOptIn } from '@repo/db/queries';
import { z } from 'zod';
import { env } from '@/env';
import type { ThreadHandle } from '@/harness/thread';
import type { ActionEvent, Author } from '@/harness/types';
import { mrkdwn, plainText } from '@/harness/views';
import { addAllowedUser } from '@/lib/allowed-users';
import { slack } from '@/lib/chat';
import logger from '@/lib/logger';
import { toLogError } from '@/lib/utils/error';

// First-time onboarding for the opt-in allowlist. When OPT_IN_CHANNEL gates
// access, an un-opted-in user who pings Kyto sees an opt-in card instead of
// silence. Either button is the recorded consent. "i accept" invites them into
// the terms channel, whose membership is the durable record; "without joining"
// (owner's ask, 2026-09-29 — some people don't want another channel) writes the
// acceptance to `opt_ins` instead.

export const OPT_IN_ACCEPT_ACTION = 'opt_in_accept';
export const OPT_IN_NO_JOIN_ACTION = 'opt_in_accept_no_join';

// The message that got someone the opt-in card, answered once they accept:
// "you're all set, ask me anything" made them type the same question twice.
// In memory, so a restart in between loses it and they're told to ask again.
const PENDING_ASK_MS = 60 * 60_000;
const pendingAsks = new Map<
  string,
  { at: number; replay: () => Promise<void> }
>();
const askKey = (userId: string, threadId: string) => `${userId}|${threadId}`;

const slackErrorSchema = z.looseObject({
  data: z
    .looseObject({
      error: z.string().optional(),
    })
    .optional(),
});

export async function offerOptIn({
  replay,
  thread,
  user,
}: {
  /** Runs the message that was gated, once they accept; none if it asked nothing. */
  replay?: () => Promise<void>;
  thread: ThreadHandle;
  user: Author;
}): Promise<void> {
  if (!env.OPT_IN_CHANNEL) {
    return;
  }
  const now = Date.now();
  for (const [key, ask] of pendingAsks) {
    if (now - ask.at > PENDING_ASK_MS) {
      pendingAsks.delete(key);
    }
  }
  if (replay) {
    pendingAsks.set(askKey(user.userId, thread.id), { at: now, replay });
  }
  try {
    // Posted as a visible in-thread reply (not ephemeral): an un-opted-in user
    // should clearly see the prompt — and so should others in the thread, the
    // way gorkie surfaces its own join gate.
    await thread.post({
      blocks: [
        {
          text: plainText(':wave: first time meeting kyto'),
          type: 'header',
        },
        {
          text: mrkdwn(
            `hi <@${user.userId}>! i'm kyto. before i can help, you need to accept the terms posted in <#${env.OPT_IN_CHANNEL}>.`
          ),
          type: 'section',
        },
        {
          text: mrkdwn(
            `tap below to opt in${replay ? " and i'll answer what you just asked" : ''}. i can add you to the terms channel, or you can opt in without joining it.`
          ),
          type: 'section',
        },
        {
          elements: [
            {
              action_id: OPT_IN_ACCEPT_ACTION,
              style: 'primary',
              text: plainText('i accept, opt me in'),
              type: 'button',
              value: thread.id,
            },
            {
              action_id: OPT_IN_NO_JOIN_ACTION,
              text: plainText("i accept, but don't add me to the channel"),
              type: 'button',
              value: thread.id,
            },
          ],
          type: 'actions',
        },
      ],
      fallbackText: 'kyto opt-in: accept the terms to get started.',
    });
  } catch (error) {
    logger.warn(
      { ...toLogError(error), userId: user.userId },
      '[onboarding] failed to offer opt-in'
    );
  }
}

export async function acceptOptIn(event: ActionEvent): Promise<void> {
  const userId = event.user.userId;
  if (event.actionId === OPT_IN_NO_JOIN_ACTION) {
    // Written BEFORE the in-memory grant: a consent that is only in memory is
    // gone at the next restart, and then they are asked all over again.
    try {
      await recordOptIn(userId);
    } catch (error) {
      logger.warn(
        { ...toLogError(error), userId },
        '[onboarding] could not record a without-joining opt-in'
      );
      await event.thread
        ?.postEphemeral(
          event.user,
          "that didn't save, try again in a moment.",
          {
            fallbackToDM: false,
          }
        )
        .catch(() => undefined);
      return;
    }
    await addAllowedUser(userId);
  } else {
    await addAllowedUser(userId);
    await inviteToOptInChannel(userId);
  }
  // The button carries the thread it was offered in (the card's own thread
  // id can differ in a DM).
  const key = askKey(userId, event.value ?? event.threadId);
  const ask = pendingAsks.get(key);
  pendingAsks.delete(key);
  const pending = ask && Date.now() - ask.at <= PENDING_ASK_MS;
  await event.thread
    ?.postEphemeral(
      event.user,
      pending
        ? "you're all set, welcome to kyto. on it."
        : "you're all set, welcome to kyto. ask me anything.",
      { fallbackToDM: true }
    )
    .catch((error: unknown) => {
      logger.warn(
        { ...toLogError(error), userId },
        '[onboarding] failed to confirm opt-in'
      );
    });
  if (pending) {
    await ask.replay().catch((error: unknown) => {
      logger.warn(
        { ...toLogError(error), userId },
        '[onboarding] could not answer the question asked before opting in'
      );
    });
  }
}

async function inviteToOptInChannel(userId: string): Promise<void> {
  const channel = env.OPT_IN_CHANNEL;
  if (!channel) {
    return;
  }
  try {
    await slack.webClient.conversations.invite({ channel, users: userId });
  } catch (error) {
    // Already a member is success; external users can't be invited (we log it).
    const slackError = slackErrorSchema.safeParse(error).data?.data?.error;
    if (slackError === 'already_in_channel') {
      return;
    }
    logger.warn(
      { ...toLogError(error), channel, userId },
      '[onboarding] failed to invite to opt-in channel'
    );
  }
}
