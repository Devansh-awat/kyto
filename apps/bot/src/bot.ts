import { env } from '@/env';
import { noteAccountInChannel } from '@/features/channel-pairing';
import type { KytoBot } from '@/harness/bot';
import type { ThreadHandle as Thread } from '@/harness/thread';
import { decodeThreadId, encodeThreadId } from '@/harness/thread-id';
import type { Message } from '@/harness/types';
import { runTurn, stopTurn } from '@/lib/agent';
import { isAwaitedReply } from '@/lib/agent/awaited-reply';
import { isFocusAllowed } from '@/lib/agent/focus';
import { isUserAllowed } from '@/lib/allowed-users';
import { onAnchorMessage } from '@/lib/anchors';
import { activeBan, banNotice, runBanCommand } from '@/lib/bans';
import {
  allowBotTurn,
  MAX_BOT_TURNS_IN_A_ROW,
  noteHumanMessage,
} from '@/lib/bot-pings';
import { FOLLOW_UP_ACTIONS } from '@/lib/cards';
import { bot, slack, userBot } from '@/lib/chat';
import {
  enableCodeChannel,
  getCodeChannel,
  isCodeChannel,
  isNativeCodeChannel,
  knownCodeChannel,
} from '@/lib/code-channels';
import { handleCommand } from '@/lib/commands';
import { withoutFlags } from '@/lib/flags';
import { helpText } from '@/lib/help';
import logger from '@/lib/logger';
import { recordRevision } from '@/lib/message-revisions';
import {
  acceptOptIn,
  OPT_IN_ACCEPT_ACTION,
  OPT_IN_NO_JOIN_ACTION,
  offerOptIn,
} from '@/lib/onboarding';
import { onSlackMessage, onSlackReaction } from '@/lib/reminders/events';
import { handleSecret, secretQuestion } from '@/lib/secret';
import { kytoIsAgentOf } from '@/lib/slack/code-channel-api';
import type { ChannelTags } from '@/lib/slack/rule-tags';
import {
  channelTags,
  leaveTaggedChannel,
  memberRefusalFor,
  subscriptionRefusalFor,
} from '@/lib/slack/rule-tags';
import { onThreadMessage } from '@/lib/todo-list';
import { toLogError } from '@/lib/utils/error';
import {
  isAddressedOnly,
  isHiddenFromBot,
  pingsGroup,
  rawSlackText,
  rawText,
  withoutLeadingMentions,
} from '@/lib/utils/message';
import '@/features/approvals';
import '@/features/ask-question';
import '@/features/assistant';
import '@/features/channel-instructions';
import '@/features/reminders';
import { runCodeChannelCommand } from '@/features/code-channels';
import '@/features/confirm-post';
import '@/features/customizations';
import '@/features/feedback';
import '@/features/memory-suggestions';
import '@/features/message-info';
import '@/features/thread-cleanup';
import '@/features/mcp-permissions';
import { runAnchorCommand } from '@/features/anchors';
import '@/features/nps';
import '@/features/poll';

export { bot } from '@/lib/chat';

listen(bot);
if (userBot) {
  listen(userBot);
}

// A double-click (or Slack's retry) must not ask the same question twice.
const FOLLOW_UP_SEEN_LIMIT = 500;
const followUpsSeen = new Set<string>();

// A card's follow-up button asks kyto its label as the person who clicked. The
// label goes up as a visible line so the thread still reads as a conversation,
// then runs through every gate a ping does (bans, opt-in, focus, rule tags).
bot.onAction(FOLLOW_UP_ACTIONS, async (event) => {
  const { thread } = event;
  const label = event.value?.trim();
  if (!(thread && label) || event.user.isBot === true) {
    return;
  }
  const key = `${event.messageId}|${event.actionId}|${event.user.userId}`;
  if (followUpsSeen.has(key)) {
    return;
  }
  if (followUpsSeen.size >= FOLLOW_UP_SEEN_LIMIT) {
    followUpsSeen.clear();
  }
  followUpsSeen.add(key);
  try {
    // A real mention, not their display name as text: it shows as their
    // profile link in Slack and the thread reads who asked.
    const posted = await thread.post({
      markdown: `<@${event.user.userId}>: ${label}`,
    });
    const { channel } = decodeThreadId(thread.id);
    await answerMention({
      asUserAccount: false,
      message: {
        attachments: [],
        author: event.user,
        id: posted.id,
        isMention: true,
        metadata: { dateSent: new Date() },
        raw: { channel, text: label, ts: posted.id, user: event.user.userId },
        text: label,
        threadId: thread.id,
      },
      thread,
    });
  } catch (error) {
    logger.warn(
      { ...toLogError(error), threadId: thread.id },
      '[cards] a follow-up click failed'
    );
  }
});

// Messages the ACCOUNT has already taken, from either connection: a channel
// message can reach it through both, and must be answered once.
const accountSeen = new Set<string>();
const ACCOUNT_SEEN_LIMIT = 1000;

function firstTimeForAccount(message: Message): boolean {
  const key = `${message.threadId}:${message.id}`;
  if (accountSeen.has(key)) {
    return false;
  }
  accountSeen.add(key);
  if (accountSeen.size > ACCOUNT_SEEN_LIMIT) {
    const oldest = accountSeen.values().next().value;
    if (oldest) {
      accountSeen.delete(oldest);
    }
  }
  return true;
}

function pingsAccount(message: Message): boolean {
  return Boolean(
    slack.userAccountId &&
      (rawSlackText(message) ?? '').includes(`<@${slack.userAccountId}>`)
  );
}

/**
 * A top-level message roots a thread of its own, which nobody can have had
 * kyto follow yet: its stored state is always empty. Not reading it spares a
 * query (two, one per kyto) for every message in every channel kyto is in.
 */
function rootsNewThread(message: Message): boolean {
  return decodeThreadId(message.threadId).threadTs === message.id;
}

/**
 * A channel message, handed to the ACCOUNT. Slack only delivers the account's
 * DMs to its events app (channel messages never arrive there), so the APP's
 * connection — which sees every message in the channels it is in — passes on
 * the ones the account should hear: a ping of it, or a reply in a thread it
 * follows (answerThreadMessage checks that). Needs only the account's session.
 */
async function answerAsAccount({
  message,
  thread,
}: {
  message: Message;
  thread: Thread;
}): Promise<void> {
  if (!slack.userAccountId) {
    return;
  }
  const pinged = pingsAccount(message);
  const asAccount = { ...message, isMention: pinged };
  if (pinged) {
    if (firstTimeForAccount(message)) {
      await answerMention({ asUserAccount: true, message: asAccount, thread });
    }
    return;
  }
  // Only a thread the account follows is worth claiming the message for.
  if (rootsNewThread(message)) {
    return;
  }
  const state = await thread.state;
  if (
    (state?.respondOnThreadMessages === true
      ? state.respondAs === 'user'
      : isAwaitedReply({
          asUserAccount: true,
          message,
          selfIds: [slack.botUserId, slack.userAccountId],
        })) &&
    firstTimeForAccount(message)
  ) {
    await answerThreadMessage({
      asUserAccount: true,
      message: asAccount,
      thread,
    });
  }
}

/**
 * The same gates on both connections: the app, and kyto's Slack USER account
 * (lib/chat `userBot`). Only who answers differs — the account answers as a
 * person would, through its own session (runTurn `asUserAccount`).
 */
function listen(target: KytoBot): void {
  const asUserAccount = target.answersAs === 'user';
  target.onRawEvent((event) => {
    if (event.type === 'reaction_added') {
      return onSlackReaction(event);
    }
  });
  for (const observer of [
    recordRevision,
    // A live to-do list, and an anchored card, move under anything newer.
    onThreadMessage,
    onAnchorMessage,
    onSlackMessage,
  ]) {
    target.onRawEvent((event) => {
      if (event.type === 'message') {
        return observer(event);
      }
    });
  }
  target.onNewMention(async (mentionThread, mentionMessage) => {
    if (!asUserAccount && skipsCodeChannelOpener(mentionMessage)) {
      return;
    }
    const { message, thread } = asUserAccount
      ? { message: mentionMessage, thread: mentionThread }
      : await adoptStartedCodeChannel({
          message: mentionMessage,
          thread: mentionThread,
        });
    if (asUserAccount) {
      if (firstTimeForAccount(message)) {
        noteAccountInChannel(decodeThreadId(thread.id).channel).catch(
          () => undefined
        );
        await answerMention({ asUserAccount, message, thread });
      }
      return;
    }
    // The user account pinging the app: its posts are `isMe` (so neither kyto
    // answers its own words), which dropped this ping too. Answered as a bot's
    // ping instead — explicit mention only, the bot-loop cap, never joining the
    // thread. One way only: the account still ignores the app, so the two can't
    // ping-pong.
    if (message.author.userId === slack.userAccountId) {
      await answerMention({
        asUserAccount,
        message: {
          ...message,
          author: { ...message.author, isBot: true, isMe: false },
        },
        thread,
      });
      return;
    }
    // Not awaited one after the other: each resolves only when its whole
    // turn is done, and a message pinging both kytos is for both.
    await Promise.all([
      answerMention({ asUserAccount, message, thread }),
      answerAsAccount({ message, thread }),
    ]);
  });
  target.onDirectMessage(async (thread, message) => {
    if (asUserAccount && !firstTimeForAccount(message)) {
      return;
    }
    // Bots are answered on a mention in a shared room, not in a DM with nobody
    // human watching the two of them talk.
    if (shouldIgnore(message) || message.author.isBot === true) {
      return;
    }
    if (await refuseBanned(thread, message)) {
      return;
    }
    const answer = async () => {
      await thread.subscribe();
      await runCommandOrTurn({ asUserAccount, message, thread });
    };
    if (!(await isUserAllowed(message.author.userId))) {
      await offerOptInAs({ asUserAccount, message, replay: answer, thread });
      return;
    }
    await answer();
  });
  target.onSubscribedMessage(async (thread, message) => {
    if (asUserAccount) {
      if (message.isMention) {
        if (firstTimeForAccount(message)) {
          await answerMention({ asUserAccount, message, thread });
        }
        return;
      }
      await answerAsAccount({ message, thread });
      return;
    }
    await Promise.all([
      answerThreadMessage({ asUserAccount, message, thread }),
      answerAsAccount({ message, thread }),
    ]);
  });
}

const ADDRESSED_BOT_WINDOW_SECONDS = 60 * 60;
// kyto's one manifest slash command.
const KYTO_COMMAND = '/kyto';

// Slack opens a code channel linked to a request with a "Context from #origin"
// message quoting it — mention included — posted as the request's author.
const CONTEXT_OPENER =
  /^<https?:\/\/[^|>]+\/archives\/[A-Z0-9]+\/p\d+[^|>]*\|Context> from <#/u;

/**
 * That opener, in a code channel kyto created: the handoff turn
 * (tools/code-channel) already carries the request, so answering the quote too
 * would start the same work twice. In a channel someone started from Slack's
 * own UI it is the request itself, and is answered.
 */
function skipsCodeChannelOpener(message: Message): boolean {
  const row = knownCodeChannel(decodeThreadId(message.threadId).channel);
  return Boolean(
    row?.native &&
      row.originThreadId &&
      CONTEXT_OPENER.test(rawSlackText(message) ?? '')
  );
}

/**
 * A mention at the top of a code channel someone started with kyto from
 * Slack's own UI (its first message is that mention): register it as a native
 * code channel, and answer as the channel's one conversation from then on.
 */
async function adoptStartedCodeChannel({
  message,
  thread,
}: {
  message: Message;
  thread: Thread;
}): Promise<{ message: Message; thread: Thread }> {
  const { channel, threadTs } = decodeThreadId(message.threadId);
  if (
    threadTs !== message.id ||
    message.author.isBot === true ||
    (await getCodeChannel(channel)) ||
    !(await kytoIsAgentOf(channel))
  ) {
    return { message, thread };
  }
  await enableCodeChannel({
    channelId: channel,
    enabledBy: message.author.userId,
    native: true,
  });
  logger.info(
    { channel, userId: message.author.userId },
    '[code-channel] adopted a code channel started from Slack'
  );
  const channelThreadId = encodeThreadId({ channel, threadTs: '' });
  return {
    message: { ...message, threadId: channelThreadId },
    thread: bot.thread(channelThreadId),
  };
}

/**
 * The bot-loop cap (lib/bot-pings), and the one line kyto says when it hits it
 * — otherwise the conversation just goes quiet and nobody knows why.
 */
async function allowBotTurnHere({
  asUserAccount,
  message,
  thread,
}: {
  asUserAccount: boolean;
  message: Message;
  thread: Thread;
}): Promise<boolean> {
  const verdict = allowBotTurn(thread.id);
  if (verdict === 'allowed') {
    return true;
  }
  logger.info(
    { botId: message.author.userId, threadId: thread.id, verdict },
    '[bots] ignored a bot: too many bot turns in a row here'
  );
  if (verdict === 'stopped-now') {
    await thread
      .post({
        ...(asUserAccount ? { fromUserAccount: true } : {}),
        markdown: `_stopped automatically after ${MAX_BOT_TURNS_IN_A_ROW} bot turns in a row. anyone can ping me to keep going._`,
      })
      .catch((error: unknown) =>
        logger.warn(toLogError(error), '[bots] stop notice failed')
      );
  }
  return false;
}

/**
 * A bot that answers without pinging back (Kevin): its reply in a thread this
 * kyto follows counts as addressed to kyto if kyto @mentioned that bot there in
 * the last hour — the two are mid-conversation. Anything else a bot says in a
 * followed thread (coolton's "Done", a haiku) stays ignored.
 */
async function kytoPingedThisBot({
  asUserAccount,
  message,
  thread,
}: {
  asUserAccount: boolean;
  message: Message;
  thread: Thread;
}): Promise<boolean> {
  const selfId = asUserAccount ? slack.userAccountId : slack.botUserId;
  if (!selfId) {
    return false;
  }
  const since = Number(message.id) - ADDRESSED_BOT_WINDOW_SECONDS;
  const recent = await slack
    .fetchMessages(thread.id, {
      asUserAccount,
      ...(Number.isFinite(since) ? { oldest: since.toFixed(6) } : {}),
    })
    .catch(() => undefined);
  const ping = `<@${message.author.userId}>`;
  return (recent?.messages ?? []).some(
    (earlier) =>
      earlier.author.userId === selfId &&
      earlier.id !== message.id &&
      (rawSlackText(earlier) ?? '').includes(ping)
  );
}

// A mention, or a top-level message in a code channel (which is answered as if
// it were one): the same gates either way — bans, opt-in, focus, the bot loop.
async function answerMention({
  asUserAccount,
  message,
  thread,
}: {
  asUserAccount: boolean;
  message: Message;
  thread: Thread;
}): Promise<void> {
  if (shouldIgnore(message)) {
    return;
  }
  const tags = await actingTags(message);
  if (!tags) {
    return;
  }
  const fromBot = message.author.isBot === true;
  if (
    fromBot &&
    !(await allowBotTurnHere({ asUserAccount, message, thread }))
  ) {
    return;
  }
  if (!fromBot) {
    noteHumanMessage(thread.id);
  }
  // The event is already acked, so Slack won't redeliver it: a throw in these
  // gates (a Postgres blip reading the ban or opt-in) used to leave the person
  // with no reply and no sign anything went wrong.
  try {
    // Focus mode: in a focused thread, ignore mentions from non-focused users so
    // they can't hijack kyto away from the people it was told to attend to.
    if (!isFocusAllowed(await thread.state, message.author.userId)) {
      return;
    }
    if (await refuseBanned(thread, message)) {
      return;
    }
    // A bot cannot click "i accept", so the opt-in gate is a person's; a bot is
    // still subject to bans, and to the loop guard above.
    if (!(fromBot || (await isUserAllowed(message.author.userId)))) {
      await offerOptInAs({
        asUserAccount,
        message,
        // Accepting re-runs this whole path, every gate included.
        replay: () => answerMention({ asUserAccount, message, thread }),
        thread,
      });
      return;
    }
    // Pinged on the thread's ROOT, stay for the replies (RFC i); pinged in a
    // reply, answer that message alone — following the thread then takes the
    // joinThread tool. A thread kyto already follows is taken over by
    // whichever kyto was pinged last, so it never gets an answer from both.
    // Never where the channel forbids thread subscriptions (RFC 2i). Not for
    // a bot — joining would have kyto answering a thread nobody human asked
    // it into. Not for `!secret` either: subscribing makes the thread's later
    // replies kyto's to answer, and a private question shouldn't leave that
    // trail.
    const atRoot = message.id === decodeThreadId(message.threadId).threadTs;
    if (
      !fromBot &&
      secretQuestion(message) === null &&
      subscriptionRefusalFor(tags) === undefined &&
      (atRoot || (await thread.state)?.respondOnThreadMessages === true)
    ) {
      await thread.setState({
        respondAs: asUserAccount ? 'user' : 'app',
        respondOnThreadMessages: true,
      });
    }
  } catch (error) {
    logger.error(
      { ...toLogError(error), threadId: thread.id },
      '[bot] message gates failed before the turn'
    );
    if (!fromBot && secretQuestion(message) === null) {
      await thread
        .postEphemeral(
          message.author,
          '_something broke on my side before i could start on that. try again in a moment_',
          { fallbackToDM: false }
        )
        .catch(() => undefined);
    }
    return;
  }
  await runCommandOrTurn({ asUserAccount, message, thread });
}

async function answerThreadMessage({
  asUserAccount,
  message,
  thread,
}: {
  asUserAccount: boolean;
  message: Message;
  thread: Thread;
}): Promise<void> {
  // A code channel: a person's messages there are for kyto (the app — the
  // user account is not a code channel's agent) without a mention. In a
  // native one that is every message, threads included — Slack's design is
  // that the agent answers everything in its channel; in an ordinary one,
  // every top-level message. Bots still need an explicit mention there
  // (lib/bot-pings).
  const { channel, threadTs } = decodeThreadId(message.threadId);
  if (!asUserAccount && message.author.isBot !== true) {
    if (isNativeCodeChannel(channel)) {
      if (!skipsCodeChannelOpener(message)) {
        await answerMention({ asUserAccount, message, thread });
      }
      return;
    }
    if (threadTs === message.id && (await isCodeChannel(channel))) {
      await answerMention({ asUserAccount, message, thread });
      return;
    }
  }
  // Pinging the OTHER kyto is talking to it, not to this one — both
  // connections see the message, and the pinged one answers it.
  const otherId = asUserAccount ? slack.botUserId : slack.userAccountId;
  if (
    !message.isMention &&
    otherId &&
    (rawSlackText(message) ?? '').includes(`<@${otherId}>`)
  ) {
    return;
  }
  if (rootsNewThread(message)) {
    return;
  }
  const state = await thread.state;
  // Not in a thread some kyto follows: that one answers it already.
  const awaited =
    message.author.isBot !== true &&
    state?.respondOnThreadMessages !== true &&
    isAwaitedReply({
      asUserAccount,
      message,
      selfIds: [slack.botUserId, slack.userAccountId],
    });
  const shouldRespondToThread =
    state?.respondOnThreadMessages === true &&
    (state.respondAs ?? 'app') === (asUserAccount ? 'user' : 'app');

  // A bot that answers without pinging back (Kevin) is heard when kyto pinged
  // it here first; see kytoPingedThisBot.
  const heard =
    message.author.isBot === true &&
    message.author.isMe !== true &&
    !message.isMention &&
    shouldRespondToThread &&
    (await kytoPingedThisBot({ asUserAccount, message, thread }))
      ? { ...message, isMention: true }
      : message;
  if (shouldIgnore(heard)) {
    return;
  }
  const fromBot = heard.author.isBot === true;
  if (!fromBot) {
    noteHumanMessage(thread.id);
  }
  if (
    !(
      (shouldRespondToThread || heard.isMention || awaited) &&
      isFocusAllowed(state, message.author.userId)
    ) ||
    (await activeBan(message.author.userId)) !== null ||
    !(fromBot || (await isUserAllowed(message.author.userId)))
  ) {
    return;
  }
  // RFC 2i: under `no-agent-thread-subscriptions` kyto follows no thread, so
  // only a message that pings it is answered — even in a thread it followed
  // before the tag landed.
  const tags = await actingTags(message);
  if (!(tags && (message.isMention || !subscriptionRefusalFor(tags)))) {
    return;
  }
  if (
    fromBot &&
    !(await allowBotTurnHere({ asUserAccount, message: heard, thread }))
  ) {
    return;
  }
  await runCommandOrTurn({ asUserAccount, message: heard, thread });
}

/**
 * The opt-in prompt carries buttons, which only the app can post. The user
 * account (often in a DM the app is not part of) says it in words instead.
 */
async function offerOptInAs({
  asUserAccount,
  message,
  replay,
  thread,
}: {
  asUserAccount: boolean;
  message: Message;
  replay: () => Promise<void>;
  thread: Thread;
}): Promise<void> {
  if (!asUserAccount) {
    // A bare ping that opened its own thread asks nothing: replayed, it ran a
    // 39-second turn about an empty message (#378). In a reply it points at the
    // thread above it, so that one is answered.
    const empty =
      rootsNewThread(message) &&
      message.attachments.length === 0 &&
      withoutFlags(withoutLeadingMentions(rawText(message))).trim() === '';
    await offerOptIn({
      ...(empty ? {} : { replay }),
      thread,
      user: message.author,
    });
    return;
  }
  if (!env.OPT_IN_CHANNEL) {
    return;
  }
  await thread
    .post({
      fromUserAccount: true,
      markdown: `hey! you'll need to accept the terms in <#${env.OPT_IN_CHANNEL}> first, then ping me again`,
    })
    .catch((error: unknown) => {
      logger.warn(
        { ...toLogError(error), threadId: thread.id },
        '[user-account] could not point someone at the opt-in'
      );
    });
}

// `/kyto ban @someone 1d reason`, `/kyto unban @someone`, `/kyto bans`. The
// same three run as `@kyto!ban …` (lib/commands); this is the form the owner
// asked for, and it costs no model turn either.
bot.onSlashCommand(async ({ channelId, command, text, triggerId, userId }) => {
  // Any other command is one a code channel registered (features/code-channels).
  if (command && command !== KYTO_COMMAND) {
    return await runCodeChannelCommand({ channelId, command, text, userId });
  }
  const [word = '', ...rest] = text.trim().split(/\s+/u);
  const action = word.toLowerCase();
  if (action === '' || action === 'help') {
    return helpText({ userId });
  }
  if (action === 'ban' || action === 'unban' || action === 'bans') {
    return await runBanCommand({ action, args: rest.join(' '), userId });
  }
  if (action === 'nps' || action === 'poll' || action === 'anchor') {
    return runAnchorCommand({
      action,
      args: rest,
      channelId,
      triggerId,
      userId,
    });
  }
});

bot.onAction([OPT_IN_ACCEPT_ACTION, OPT_IN_NO_JOIN_ACTION], acceptOptIn);

bot.onAction('stop_turn', async (event) => {
  const threadId = event.value ?? event.threadId;
  const stopped = stopTurn({
    source: 'stop_turn button',
    threadId,
    userId: event.user.userId,
  });

  if (!stopped) {
    await event.thread
      ?.postEphemeral(event.user, 'no active response to stop.', {
        fallbackToDM: false,
      })
      .catch((error: unknown) => {
        logger.warn(
          {
            ...toLogError(error),
            threadId,
            userId: event.user.userId,
          },
          'Failed to post stop feedback'
        );
      });
  }
});

async function runCommandOrTurn({
  asUserAccount,
  message,
  thread,
}: {
  asUserAccount: boolean;
  message: Message;
  thread: Thread;
}): Promise<void> {
  if (await handleCommand({ message, thread })) {
    return;
  }
  // `!secret` DOES cost a turn (it is a real question), but its plumbing is
  // different enough — message deleted first, answer ephemeral, nothing
  // persisted — to sit beside the no-turn commands rather than inside runTurn.
  if (await handleSecret({ message, thread })) {
    return;
  }
  await runTurn({ asUserAccount, message, thread });
}

/**
 * A banned person gets one ephemeral saying so, and nothing else — no turn, no
 * opt-in prompt, no reply. Ephemeral rather than a public reply so a ban is not
 * announced to the channel every time they type.
 */
async function refuseBanned(
  thread: Thread,
  message: Message
): Promise<boolean> {
  const ban = await activeBan(message.author.userId);
  if (!ban) {
    return false;
  }
  logger.info(
    { threadId: thread.id, userId: message.author.userId },
    '[bans] ignored a banned user'
  );
  await thread
    .postEphemeral(message.author, banNotice(ban), { fallbackToDM: false })
    .catch((error: unknown) => {
      logger.warn(
        { ...toLogError(error), userId: message.author.userId },
        '[bans] could not tell them they are banned'
      );
    });
  return true;
}

/**
 * RFC 2i, before any command or model call: a channel tagged
 * `no-agents-as-members` is left (once, saying why) and nothing else happens
 * there; otherwise its tags, for the caller's subscription decision. Tags that
 * can't be read don't silence kyto in a channel it is already in — only a
 * JOIN needs their absence proven.
 */
async function actingTags(message: Message): Promise<ChannelTags | undefined> {
  const { channel } = decodeThreadId(message.threadId);
  const tags = await channelTags(channel);
  if (memberRefusalFor(tags)) {
    await leaveTaggedChannel(channel);
    return;
  }
  return tags;
}

function shouldIgnore(message: Message): boolean {
  if (message.author.userId === 'USLACKBOT' || message.author.isMe === true) {
    return true;
  }
  // Another bot is answered only when it @mentions kyto (lib/bot-pings) —
  // never just for talking in a thread kyto joined, and never in a DM.
  if (message.author.isBot === true && !message.isMention) {
    return true;
  }
  // `<>` at the front means "only the agents named here should answer". Applied
  // uniformly, DMs included (owner's call, 2026-08-07: whichever is simpler) —
  // one rule to explain, and in a DM it is still the sender saying "not you".
  if (isAddressedOnly(message) && !message.isMention) {
    return true;
  }
  // A usergroup / @here / @channel ping that doesn't name kyto is people
  // addressing a team, not kyto (RFC i) — even in a thread kyto follows.
  if (pingsGroup(message) && !message.isMention) {
    return true;
  }

  return isHiddenFromBot(message);
}
