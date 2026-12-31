import { slack } from '@/lib/chat';
import { toRawSlackChannelId } from '@/lib/slack/ids';

// kyto's bot token reads every private channel, DM and group DM kyto is in. A
// read on someone's behalf must not: asked from #general, "summarize #exec"
// would hand a private channel to anyone, and the sandbox's Slack proxy would
// hand over kyto's DMs with other people. The rule (owner's call 2026-10-03):
// a conversation that isn't public is readable from ANOTHER conversation only
// by someone who is a member of it. The conversation the turn is in is always
// readable — everyone asking from there is in it.

const MEMBERSHIP_TTL_MS = 5 * 60 * 1000;
const MEMBERS_PAGE = 1000;
const verdicts = new Map<string, { at: number; allowed: boolean }>();
const VERDICT_SWEEP_AT = 2000;

async function isPublicChannel(channel: string): Promise<boolean> {
  const info = await slack.webClient.conversations.info({ channel });
  const conversation = info.channel;
  return Boolean(
    conversation &&
      !conversation.is_private &&
      !conversation.is_im &&
      !conversation.is_mpim
  );
}

/** Whether `userId` is in `channel`. Throws on a Slack error; callers fail closed. */
export async function isMember({
  channel,
  userId,
}: {
  channel: string;
  userId: string;
}): Promise<boolean> {
  let cursor: string | undefined;
  do {
    // biome-ignore lint/performance/noAwaitInLoops: each page needs the cursor of the one before.
    const page = await slack.webClient.conversations.members({
      channel,
      cursor,
      limit: MEMBERS_PAGE,
    });
    if (page.members?.includes(userId)) {
      return true;
    }
    cursor = page.response_metadata?.next_cursor || undefined;
  } while (cursor);
  return false;
}

/**
 * Whether `askerUserId` may have kyto read `channelId` while the turn is in
 * `currentChannelId`. Public channels: yes. Anything else: only a member.
 * Fails CLOSED — an info/members error is a no.
 */
export async function mayReadChannel({
  askerUserId,
  channelId,
  currentChannelId,
  isPublic,
}: {
  askerUserId: string | undefined;
  channelId: string;
  currentChannelId: string | undefined;
  /** From a `conversations.info` the caller made for this channel in the same
   * call (`ChannelMetadata.isPublic`), so it isn't asked twice. Never a
   * remembered value: a channel can go private. */
  isPublic?: boolean;
}): Promise<boolean> {
  const channel = toRawSlackChannelId(channelId);
  if (currentChannelId && channel === toRawSlackChannelId(currentChannelId)) {
    return true;
  }
  const key = `${channel}:${askerUserId ?? ''}`;
  const cached = verdicts.get(key);
  if (cached && Date.now() - cached.at < MEMBERSHIP_TTL_MS) {
    return cached.allowed;
  }
  let allowed: boolean;
  try {
    allowed =
      (isPublic ?? (await isPublicChannel(channel))) ||
      (Boolean(askerUserId) &&
        (await isMember({ channel, userId: askerUserId ?? '' })));
  } catch {
    return false;
  }
  // One entry per channel × asker; expired ones go once the map is large.
  if (verdicts.size >= VERDICT_SWEEP_AT) {
    for (const [entryKey, entry] of verdicts) {
      if (Date.now() - entry.at >= MEMBERSHIP_TTL_MS) {
        verdicts.delete(entryKey);
      }
    }
  }
  verdicts.set(key, { allowed, at: Date.now() });
  return allowed;
}

export const PRIVATE_CHANNEL_REFUSAL =
  "That conversation is private and the person asking isn't a member of it, so kyto won't read it on their behalf. Only members can have kyto read a private channel or DM from somewhere else — ask them to post it here, or ask from inside that channel.";
