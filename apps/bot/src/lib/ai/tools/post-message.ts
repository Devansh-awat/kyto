import { getReminder } from '@repo/db/queries';
import { tool } from 'ai';
import { z } from 'zod';
import { env } from '@/env';
import type { KytoBot as Chat } from '@/harness/bot';
import {
  hasBroadcastToken,
  neutralizeBroadcast,
  neutralizeBroadcastDeep,
  restoreAnnotatedMentions,
} from '@/harness/markdown';
import { channelIdFromThreadId } from '@/harness/thread-id';
import type { PostContent } from '@/harness/types';
import { membersCanPost } from '@/lib/ai/tools/channels';
import { requestApproval } from '@/lib/approvals/request';
import { slack } from '@/lib/chat';
import { requestPostConfirmation } from '@/lib/confirm-post/request';
import type { ResolvedIdentity } from '@/lib/identity';
import { resolveIdentity } from '@/lib/identity';
import { resolvePostIdentity } from '@/lib/post-identity';
import type { PostTarget as GrantTarget } from '@/lib/reminders/post-grants';
import {
  describePostTarget,
  ensurePostGrant,
} from '@/lib/reminders/post-grants';
import {
  blockKitProblems,
  describeBlockKitProblems,
} from '@/lib/slack/block-kit';
import { isMember } from '@/lib/slack/channel-access';
import {
  isRawSlackChannelId,
  toRawSlackChannelId,
  toRawSlackUserId,
} from '@/lib/slack/ids';
import { resolveChannel } from '@/lib/slack/names';
import type { ChannelMetadata } from '@/lib/slack/rule-tags';
import {
  joinRefusalFor,
  memberRefusal,
  rememberChannelTags,
  tagsFromChannel,
} from '@/lib/slack/rule-tags';

interface PostTarget {
  id: string;
  type: 'thread' | 'channel' | 'user';
}

interface ChannelMembershipClient {
  conversations: {
    info: (options: { channel: string }) => Promise<{
      channel?: ChannelMetadata & { is_member?: boolean };
    }>;
    join: (options: { channel: string }) => Promise<unknown>;
  };
}

/** Join a target only when the app is not already a member. */
export async function ensureAppMembershipForPost({
  channel,
  client = slack.webClient,
}: {
  channel: string;
  client?: ChannelMembershipClient;
}): Promise<void> {
  const info = await client.conversations.info({ channel });
  if (info.channel?.is_member !== false) {
    return;
  }
  // RFC 2i: the info just read carries the topic and description.
  const tags = tagsFromChannel({ ...info.channel, id: channel });
  rememberChannelTags(tags);
  const refusal = joinRefusalFor(tags);
  if (refusal) {
    throw new Error(refusal);
  }
  await client.conversations.join({ channel });
}

/**
 * Actually deliver a post. Shared by the immediate (same-channel) path and by
 * the confirm-button handler, so a confirmed cross-channel post travels the
 * exact same code as an inline one.
 */
export async function executePostMessage(
  bot: Chat,
  {
    allowBroadcast = false,
    target,
    body,
    blocks,
    fromUserAccount = false,
    identity: override,
  }: {
    /**
     * Whether this post may carry a real @channel/@here ping. Only the caller
     * knows — the gate is "owner AND the channel kyto was invoked in" — and
     * `ThreadHandle.post` strips broadcasts unless told otherwise, so an
     * omitted flag fails CLOSED.
     */
    allowBroadcast?: boolean;
    target: PostTarget;
    body: string;
    blocks?: unknown[];
    /** Send from kyto's own Slack user account; the gates are the caller's. */
    fromUserAccount?: boolean;
    identity?: ResolvedIdentity;
  }
): Promise<{ messageId: string; threadId: string }> {
  // RFC 2i: no post, from either identity, into a channel tagged
  // `no-agents-as-members` (a DM has no tags).
  if (target.type !== 'user') {
    // A thread id (`slack:C…:ts`) or a channel id; either reduces to C….
    const refusal = await memberRefusal(target.id);
    if (refusal) {
      throw new Error(refusal);
    }
  }
  const base: PostContent = {
    ...(blocks ? { blocks, fallbackText: body } : { markdown: body }),
    allowBroadcast,
  };
  if (fromUserAccount) {
    // A user post shows the account's own name and picture; there is no
    // identity to apply.
    const content: PostContent = { ...base, fromUserAccount: true };
    if (target.type === 'user') {
      const dm = await bot.openUserAccountDM(target.id);
      const sent = await dm.post(content);
      return { messageId: sent.id, threadId: sent.threadId };
    }
    const sent = await (target.type === 'thread'
      ? bot.thread(target.id)
      : bot.channel(target.id)
    ).post(content);
    return { messageId: sent.id, threadId: sent.threadId };
  }
  // A per-post override (custom name/icon, or a person/bot to mirror) replaces
  // kyto's configured identity; without one, the normal profile applies.
  const identity = override ?? (await resolveIdentity('normal'));
  const content: PostContent = {
    ...base,
    iconEmoji: identity.iconEmoji,
    iconUrl: identity.iconUrl,
    username: identity.username,
  };
  // `chat.postMessage` fails with `not_in_channel` for an owner-confirmed post
  // to a public channel kyto has not joined yet. Check membership immediately
  // before delivery so a post delayed behind a confirmation follows the same
  // rule as one sent inline.
  if (target.type !== 'user') {
    await ensureAppMembershipForPost({ channel: rawChannelOf(target.id) });
  }
  if (target.type === 'thread') {
    const sent = await bot.thread(target.id).post(content);
    return { messageId: sent.id, threadId: sent.threadId };
  }
  if (target.type === 'channel') {
    const sent = await bot.channel(target.id).post(content);
    return { messageId: sent.id, threadId: sent.threadId };
  }
  const dm = await bot.openDM(target.id);
  const sent = await dm.post(content);
  return { messageId: sent.id, threadId: sent.threadId };
}

// Slack rejects a message with more than 50 blocks.
const MAX_BLOCKS = 50;

// Cross-channel posting is gated: only the OWNER can make Kyto post outside the
// channel it was invoked in. For everyone else Kyto may only post back into the
// SAME channel/thread it was mentioned in — a workspace-admin requirement, so a
// non-owner can't tell it (from a thread in #general) to post into
// #announcements or DM a stranger.
function rawChannelOf(threadIdOrChannel: string): string {
  return toRawSlackChannelId(
    threadIdOrChannel.startsWith('slack:')
      ? channelIdFromThreadId(threadIdOrChannel)
      : threadIdOrChannel
  );
}

export function parseBlocks(raw: string): {
  blocks?: unknown[];
  error?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: 'blocks must be a valid JSON array of Block Kit blocks.' };
  }
  if (!Array.isArray(parsed)) {
    return { error: 'blocks must be a JSON ARRAY of Block Kit blocks.' };
  }
  if (parsed.length === 0 || parsed.length > MAX_BLOCKS) {
    return { error: `blocks must hold 1 to ${MAX_BLOCKS} blocks.` };
  }
  return { blocks: parsed };
}

export function postMessageTool({
  asUserAccount = false,
  authorUserId,
  bot,
  currentThreadId,
  extendAttemptDeadline,
  isOwner,
  reminderJob,
}: {
  /** The turn answers as kyto's user account: posts default to it, too. */
  asUserAccount?: boolean;
  authorUserId: string;
  bot: Chat;
  currentThreadId: string;
  extendAttemptDeadline?: (extraMs: number) => () => void;
  isOwner: boolean;
  /**
   * A reminder job is running this, with nobody watching: `channelId` is where
   * the reminder itself posts (null = the creator's DM).
   */
  reminderJob?: { channelId: string | null; id: string };
}) {
  const currentChannel = rawChannelOf(currentThreadId);
  const userAccountConfigured = Boolean(
    env.KYTO_USER_TOKEN && env.KYTO_USER_COOKIE
  );
  const permission = isOwner
    ? 'Post to another target. Type must be thread, channel, or user.'
    : "You may post into the current thread freely, and `type: \"channel\"` on the channel you were mentioned in is delivered as a reply in that thread, because starting a top-level post is the owner's alone. A DM to the person who asked you for it (type user, their own id) is sent straight away; a DM to anyone else is held until the owner clicks Confirm, which can take a while or never come. If what they want is a message FROM THEM (under their own name, from their own Slack account), use `sendAsUser` instead: it needs only their own click, never the owner's. Posting into a DIFFERENT channel is queued for the owner's approval: it is posted in this thread with Approve/Deny buttons, never expires, and nothing is sent unless they approve. Say it is waiting; do not claim it was sent, and do not look for another way to send it.";
  let userAccountNote = '';
  if (userAccountConfigured) {
    userAccountNote = asUserAccount
      ? " You are answering as kyto's own Slack USER account, so posts go out from that account by default: the same rules, confirmations and approvals apply, and it only reaches channels that account has joined. Pass `fromUserAccount: false` only if the kyto APP must send it (a custom identity needs that)."
      : " Pass `fromUserAccount: true` to send it from kyto's own Slack USER account (a normal member account named kyto) instead of the app: the same rules, confirmations and approvals apply. It only reaches channels that account has joined, and it cannot be combined with a custom identity.";
  }
  return tool({
    description: `Post a message. ${permission} Body is markdown; pass \`blocks\` to send Block Kit instead (the markdown body is then the notification fallback text). Broadcast pings (<!channel>/<!here>/<!everyone>) NEVER survive a post into a different channel or a DM: they are stripped to plain text there even for the owner, who can only broadcast in the channel kyto was invoked in. Those tokens are LIVE pings, not text: to merely talk about @here/@channel (quoting a rule, answering a question about it), write the words without angle brackets: a post holding a real token from anyone but the owner is held for the owner's approval instead of being sent. A post into the thread you are answering lands in that same thread, and any text you write after it is ALSO posted there as your reply. So nothing like "Posted." or "Done" afterwards; write more only if it adds something, else call skip.${
      isOwner
        ? ' You can post under a custom identity: `asName` + `asIcon` for a fully custom display name and avatar, or `asUser` (a user/bot id or @mention) to post looking like that person/bot (their name + avatar). Slack still marks it as an app.'
        : ''
    }${userAccountNote}`,
    inputSchema: z.object({
      blocks: z
        .string()
        .optional()
        .describe(
          `Optional Block Kit payload: a JSON array of up to ${MAX_BLOCKS} blocks (e.g. [{"type":"section","text":{"type":"mrkdwn","text":"hi"}}]). Replaces the markdown body; \`message\` is still sent as the notification fallback. Do NOT append a "Posted by kyto"/"sent by kyto in #channel" or any author/attribution context block: Slack already shows who sent the message and the channel, so such a footer is noise; only include blocks that carry real content.`
        ),
      fromUserAccount: z
        .boolean()
        .optional()
        .describe(
          "Send from kyto's own Slack user account instead of the app. Same gates as any post."
        ),
      id: z.string().min(1),
      message: z
        .string()
        .min(1)
        .describe(
          'Markdown message body. With `blocks`, this is the notification fallback text.'
        ),
      type: z
        .enum(['thread', 'channel', 'user'])
        .describe('Target kind: thread, channel, or user.'),
      asName: z
        .string()
        .optional()
        .describe(
          "Owner only. Custom display name to post under (overrides kyto's name and any asUser name)."
        ),
      asIcon: z
        .string()
        .optional()
        .describe(
          'Owner only. Avatar for the post: a :emoji: code or an https image URL. Overrides any asUser avatar.'
        ),
      asUser: z
        .string()
        .optional()
        .describe(
          "Owner only. A user/bot id or @mention to mirror: the post wears that person/bot's display name and avatar. A plain name (not an id) is used as the display name only."
        ),
    }),
    execute: async (
      {
        blocks: rawBlocks,
        fromUserAccount: requestedUserAccount,
        id,
        message,
        type,
        asName,
        asIcon,
        asUser,
      },
      { abortSignal }
    ) => {
      // A turn answering as the user account speaks as it throughout: its own
      // posts defaulting to the app split one conversation across two senders.
      const fromUserAccount =
        requestedUserAccount ?? (asUserAccount && userAccountConfigured);
      // kyto's user account asked the APP something (an exam it posted, with
      // the app as a candidate): an answer sent from the account is the asker
      // answering itself. The app answered Exam 1 that way and it was graded
      // as no submission.
      if (
        fromUserAccount &&
        !asUserAccount &&
        authorUserId === slack.userAccountId
      ) {
        return {
          error:
            "This message came from kyto's user account and you are answering as the kyto app, so posting from the user account would be the account answering itself. Reply as the app: write the answer as your reply (or post without fromUserAccount).",
        };
      }
      if (fromUserAccount && !userAccountConfigured) {
        return {
          error:
            "kyto's user account is not configured, so it can only post as the app.",
        };
      }
      // A user post always shows that account's own name and face, so a
      // custom identity cannot apply. Refused rather than silently dropped.
      if (fromUserAccount && (asName || asIcon || asUser)) {
        return {
          error:
            'fromUserAccount posts as the kyto user account and cannot take asName/asIcon/asUser. Drop one or the other.',
        };
      }
      const target = type === 'user' ? undefined : rawChannelOf(id);
      // Reject a wrong-shaped id BEFORE it can be queued and confirmed. The model
      // sometimes passes a message timestamp (`1785…`) as a "channel", or a DM
      // channel id as a "user" — either sails through the gate below and only
      // fails deep in the Web API as `channel_not_found`, sometimes after the
      // approver has already clicked Confirm. Fail here with actionable text so
      // the model can correct the id instead of the human seeing a dead confirm.
      if (type === 'user' && !toRawSlackUserId(id)) {
        return {
          error: `"${id}" is not a Slack user id, so it can't be a DM target. To DM someone pass their user id (U…/W… or an <@mention>) with type "user". To reply inside an existing DM or channel thread, use type "thread" with a slack:CHANNEL:TS id.`,
        };
      }
      if (target !== undefined && !isRawSlackChannelId(target)) {
        return {
          error: `"${id}" is not a Slack channel/thread id: it looks like a message timestamp. Pass a channel id (C…/G…/D…), an <#channel> mention, or a slack:CHANNEL[:TS] thread id.`,
        };
      }
      // A non-owner's "post to the channel" becomes a reply in the thread kyto
      // was invoked in, rather than a new top-level message.
      //
      // Slack lets a channel be configured so ordinary members may reply in a
      // thread but not start a post — an announcement channel. Kyto's own token
      // is not necessarily under that restriction, so "same channel" was NOT
      // the same as "something this person could have posted themselves": they
      // could get a top-level announcement into a room they are only allowed to
      // reply in. There is no API that reports a channel's posting
      // restrictions, so the check cannot be "may they post here" — instead the
      // post is placed where they demonstrably could have put it, which is the
      // thread they are talking to kyto in.
      // A DM to the person who asked for it reaches nobody who isn't already
      // in this conversation, so holding it for the owner's click only made
      // "dm me" wait on someone else (owner's call, 2026-10-02).
      const dmToRequester =
        type === 'user' && toRawSlackUserId(id) === authorUserId;
      const redirectedToThread =
        !isOwner && type === 'channel' && target === currentChannel;
      const crossChannelForNonOwner =
        !(isOwner || type === 'user') && target !== currentChannel;
      // A non-owner asking to post into a DIFFERENT channel used to be refused
      // flat, with no way to appeal it and nothing said to anybody. It is now
      // queued for the owner instead — publicly, in this thread, so the person
      // who asked can see the request exists. Still impossible without an
      // owner: there would be nobody to decide.
      if (crossChannelForNonOwner && !env.OWNER_USER_ID) {
        return {
          error:
            'Not allowed: you can only post into the channel you were mentioned in, and no owner is configured to approve otherwise.',
        };
      }
      // A non-owner's DM request is not refused — it is held for the OWNER to
      // approve. Without a configured owner there is nobody to approve, so it
      // stays impossible.
      if (
        !(isOwner || dmToRequester) &&
        type === 'user' &&
        !env.OWNER_USER_ID
      ) {
        return {
          error:
            'Not allowed: DMing a user requires owner approval, and no owner is configured.',
        };
      }
      // Broadcast pings are owner-only AND here-only: a post that lands anywhere
      // other than the channel kyto was invoked in never notifies, even for the
      // owner. Being allowed to post into #announcements is not the same as
      // being allowed to @channel a room kyto isn't part of the conversation in
      // — the owner can send that ping from the channel itself if they mean it.
      const allowBroadcast = isOwner && target === currentChannel;
      // Un-annotate mentions the same way the streamed reply does, so a person
      // named in a posted message actually gets pinged (see
      // restoreAnnotatedMentions). Runs BEFORE the broadcast strip, which can
      // then still neutralize anything the model wrote.
      const restored = restoreAnnotatedMentions(message);
      const body = allowBroadcast ? restored : neutralizeBroadcast(restored);

      let blocks: unknown[] | undefined;
      // The blocks exactly as the model wrote them, kept for a broadcast the
      // owner might approve — that approval is a decision to let the pings
      // through, so the neutralized copy would be the wrong thing to send.
      let rawParsedBlocks: unknown[] | undefined;
      if (rawBlocks) {
        const parsed = parseBlocks(rawBlocks);
        if (parsed.error) {
          return { error: parsed.error };
        }
        // Checked before anything is queued or posted: Slack's own refusal is
        // a bare `invalid_blocks`, and an approval card for blocks that can't
        // be sent would be approved for nothing.
        const { problems } = await blockKitProblems({
          blocks: parsed.blocks ?? [],
          surface: 'message',
        });
        if (problems.length > 0) {
          return { error: describeBlockKitProblems(problems) };
        }
        rawParsedBlocks = parsed.blocks;
        blocks = allowBroadcast
          ? parsed.blocks
          : neutralizeBroadcastDeep(parsed.blocks);
      }

      // A scheduled job posting outside the conversation it runs in. Nobody is
      // watching to click Confirm, so instead each target is GRANTED to the
      // job by the owner once (lib/reminders/post-grants): a granted one posts
      // now, an unasked one DMs the owner a card holding this post, and the
      // job's own channel keeps its old rule below. Before this every such
      // post was refused, so "DM abc the summary every morning" was impossible.
      const leavesHere =
        (type === 'user' && !dmToRequester) ||
        (type !== 'user' && target !== currentChannel);
      const toJobChannel =
        type === 'channel' && target === reminderJob?.channelId;
      if (reminderJob && leavesHere && !toJobChannel) {
        if (asName || asIcon || asUser) {
          return {
            error:
              'A scheduled job posts outside its own channel only as kyto: drop asName/asIcon/asUser and post again.',
            success: false,
          };
        }
        if (target?.startsWith('D')) {
          return {
            error:
              'To DM someone from a scheduled job, pass their user id with type "user", not a DM channel id.',
            success: false,
          };
        }
        const job = await getReminder(reminderJob.id);
        if (!job) {
          return {
            error: 'This scheduled job no longer exists.',
            success: false,
          };
        }
        const grantTarget: GrantTarget =
          type === 'user'
            ? { targetId: toRawSlackUserId(id) ?? id, targetType: 'user' }
            : { targetId: target ?? id, targetType: 'channel' };
        const where = describePostTarget(grantTarget);
        const grant = await ensurePostGrant({
          held: {
            ...(blocks ? { blocks } : {}),
            body,
            ...(fromUserAccount ? { fromUserAccount } : {}),
            targetId: id,
            targetType: type,
          },
          reminder: job,
          target: grantTarget,
        });
        if (grant.state === 'granted') {
          const sent = await executePostMessage(bot, {
            allowBroadcast: false,
            blocks,
            body,
            fromUserAccount,
            target: { id, type },
          });
          return {
            ...sent,
            summary: `Posted to ${where} (the owner approved this job posting there). Do not repeat it in your report.`,
          };
        }
        if (grant.state === 'pending') {
          return {
            error: `Not sent. The owner hasn't answered yet on letting this job post to ${where} (request #${grant.requestId}), and only the first message is held for that. If this one matters, put it in your final report instead.`,
            success: false,
          };
        }
        if (grant.state === 'denied') {
          return {
            error: `Not sent: the owner denied this job posting to ${where} (request #${grant.requestId}). Don't try another route. Say so in your report if it matters. Only the job's creator can ask again, by editing the job.`,
            success: false,
          };
        }
        if (grant.state === 'unavailable') {
          return {
            error: `Not sent: posting to ${where} from a scheduled job needs the owner's approval, and no owner is configured.`,
            success: false,
          };
        }
        return {
          pending: true,
          summary: `Not sent yet. This job had no permission to post to ${where}, so the owner has been DM'd a request (#${grant.requestId}) holding this exact message. If they approve, it goes out then, and every later run can post there directly. Don't claim it was sent, don't look for another route, and don't repeat it in your report.`,
        };
      }

      // A non-owner's post into another channel: queue it and move on. The
      // stored payload carries the ALREADY-NEUTRALIZED body, so approving it
      // sends what the owner read on the card — not a broadcast the model
      // slipped in.
      if (crossChannelForNonOwner) {
        const { message: queued } = await requestApproval({
          detail: message,
          kind: 'post',
          payload: {
            ...(blocks ? { blocks } : {}),
            body,
            ...(fromUserAccount ? { fromUserAccount } : {}),
            targetId: id,
            targetType: type,
          },
          requestedBy: authorUserId,
          summary: `post into <#${target}>${fromUserAccount ? " from kyto's user account" : ''}`,
          threadId: currentThreadId,
        });
        return { pending: true, summary: queued };
      }

      // A broadcast that the gate above stripped, asked for by someone who is
      // allowed to post here. Rather than silently sending a defanged message
      // and letting the model believe it pinged everyone, offer the real thing
      // to the owner. Only if the model actually wrote a broadcast token.
      if (
        !allowBroadcast &&
        env.OWNER_USER_ID &&
        target === currentChannel &&
        hasBroadcastToken(message)
      ) {
        const { message: queued } = await requestApproval({
          detail: message,
          kind: 'broadcast',
          payload: {
            ...(rawParsedBlocks ? { blocks: rawParsedBlocks } : {}),
            body: restored,
            ...(fromUserAccount ? { fromUserAccount } : {}),
            targetId: id,
            targetType: type,
          },
          requestedBy: authorUserId,
          summary: `post here and ping the whole channel${fromUserAccount ? " from kyto's user account" : ''}`,
          threadId: currentThreadId,
        });
        return { pending: true, summary: queued };
      }

      // Owner-only: wear a custom name/icon or mirror a person/bot. A non-owner
      // (who can only post same-channel) must not be able to post under someone
      // else's name — that is the impersonation vector. Overrides are ignored
      // for them; kyto's normal identity applies.
      const override = isOwner
        ? await resolvePostIdentity({ asIcon, asName, asUser })
        : undefined;
      const identity = override?.identity;
      // Wearing a REAL PERSON's name and picture needs THEIR yes, not the
      // owner's (owner's call, 2026-07-30) — it is their reputation on the
      // message. So the confirm click is theirs, and a post that would otherwise
      // have gone out instantly (same channel) now waits for it too: the
      // instant path was the one place kyto could impersonate someone with
      // nobody but the requester having agreed to it.
      const mirrored =
        override?.mirroredUserId === authorUserId
          ? undefined
          : override?.mirroredUserId;

      // A post that leaves the current channel (a different channel, or a DM to
      // someone) is only reachable by the owner, and now never fires inline: it
      // waits for the owner to click a confirm button. This is the human-click
      // gate that a prompt injection cannot forge — it can request the post but
      // can't press the button. Same-channel replies still post immediately.
      const crossChannel =
        (type === 'user' && !dmToRequester) ||
        (type !== 'user' && target !== currentChannel);
      // A reminder job posting to the very channel the reminder was set up to
      // post in needs no click, as long as its creator is in that channel
      // (public or private: it posts as their job) and ordinary members may
      // post there. Anywhere else, nobody is watching to click Confirm: the ad
      // job blocked ten minutes on an ephemeral button in a two-day-old DM
      // thread, then its "wasn't approved" line was posted to #neighbourhood.
      const reminderOwnChannel =
        reminderJob !== undefined &&
        !mirrored &&
        type === 'channel' &&
        target !== undefined &&
        target === reminderJob.channelId &&
        (await membersCanPost(target)) &&
        (await isMember({ channel: target, userId: authorUserId }).catch(
          () => false
        ));
      if ((crossChannel || mirrored) && reminderJob && !reminderOwnChannel) {
        return {
          error: `This is a scheduled job with nobody watching, so a post that needs a confirm click can't be sent. The reminder's own channel${reminderJob.channelId ? ` (<#${reminderJob.channelId}>)` : ''} is postable only while its creator is a member and ordinary members can post there, and never under someone else's name. Your final reply is posted to the job's destination by itself; to post there, just write the message as your reply.`,
          success: false,
        };
      }
      if ((crossChannel || mirrored) && !reminderOwnChannel) {
        let where = 'this channel';
        if (crossChannel) {
          where = type === 'user' ? `a DM to <@${id}>` : `<#${target ?? id}>`;
        }
        // Who is asked, and why. Normally the OWNER — for a non-owner's DM
        // request the button lands in the owner's DM (fallbackToDM), and the
        // summary names who asked so they know whose words these are. For an
        // impersonated post it is the person whose face it wears instead.
        const requestedFor =
          authorUserId === env.OWNER_USER_ID
            ? ''
            : ` (requested by <@${authorUserId}>)`;
        const asWhom = identity?.username ? ` as "${identity.username}"` : '';
        const askedBecause = mirrored
          ? `: <@${authorUserId}> asked me to send it under your name and picture`
          : '';
        return await requestPostConfirmation({
          abortSignal,
          approverUserId: mirrored ?? env.OWNER_USER_ID ?? authorUserId,
          extendAttemptDeadline,
          post: {
            ...(mirrored ? { approverUserId: mirrored } : {}),
            blocks,
            body,
            ...(fromUserAccount ? { fromUserAccount } : {}),
            identity,
            kind: 'postMessage',
            requestedBy: authorUserId,
            summary: `post to ${where}${blocks ? ' (Block Kit)' : ''}${fromUserAccount ? " from kyto's user account" : ''}${asWhom}${requestedFor}${askedBecause}`,
            target: { id, type },
          },
          thread: bot.thread(currentThreadId),
        });
      }

      const sent = await executePostMessage(bot, {
        // Same-channel owner post: the only postMessage that may really ping.
        // A cross-channel/DM post never reaches here — it goes through the
        // confirm gate above, where allowBroadcast is left off.
        allowBroadcast,
        blocks,
        body,
        fromUserAccount,
        identity,
        target: redirectedToThread
          ? { id: currentThreadId, type: 'thread' }
          : { id, type },
      });
      // Where it really went, by id AND name: two channels both named "kyto"
      // and the model wrote the other one's id three times (#163).
      const landedChannel = sent.threadId.split(':')[1] ?? '';
      const landedName = landedChannel
        ? (await resolveChannel(landedChannel)).name
        : undefined;
      const landedIn = `<#${landedChannel}>${landedName ? ` (#${landedName}, ${landedChannel})` : ''}`;
      const nameIt = ` It landed in ${landedIn}: if you say where it went, write exactly <#${landedChannel}>, never a channel id from memory.`;
      if (redirectedToThread) {
        return {
          ...sent,
          landedIn,
          summary: `Posted as a reply in this thread rather than as a new message in the channel. Only the bot owner can have me start a top-level post. Say so if it matters; do not try another route. Your reply goes into this same thread, so do not repeat what you posted.${nameIt}`,
        };
      }
      // The model posted into the thread it is answering and then wrote the
      // same thing again as its reply: two copies of one message.
      return sent.threadId === currentThreadId
        ? {
            ...sent,
            landedIn,
            summary: `Posted in this same thread you are answering. Any text you write from here on is ALSO posted in this thread, so do not repeat it or confirm it (no "Posted."/"Done"). If the request asked for more than this post, carry on with the rest now; call skip only once everything asked is done and there is nothing to add.${nameIt}`,
          }
        : { ...sent, landedIn, summary: `Posted.${nameIt}` };
    },
  });
}
