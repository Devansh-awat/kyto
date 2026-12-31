import {
  clearThreadSandbox,
  clearUserCustomization,
  deleteChannelInstructionsSetBy,
  deleteChatgptAccount,
  deleteMcpThreadGrantsForUser,
  deleteMemoryCurationsByAuthor,
  deleteNotebook,
  deleteNpsResponsesForUser,
  deletePrivateMemoriesByAuthor,
  deleteRevisionsForUser,
  deleteSlackGrant,
  deleteSubmittedFeedbackForUser,
  deleteSummariesForChannel,
  deleteThinkingForChannel,
  deleteThreadLogsForChannel,
  deleteThreadWakesByUser,
  deleteUserAsUserRequests,
  deleteUserModelCredential,
  getUserCustomization,
  listMcpServers,
  listMemoriesByAuthor,
  listThreadSandboxesForChannel,
  listUserModelCredentials,
  removeMcpServer,
} from '@repo/db/queries';
import { isMissingSandboxError, killSandbox } from '@repo/sandbox';
import { env } from '@/env';
import { bot } from '@/lib/chat';
import logger from '@/lib/logger';
import { mapConcurrent } from '@/lib/utils/concurrency';
import { errorMessage } from '@/lib/utils/error';

const KILLS_AT_ONCE = 5;

/** Promoted past its author — global, or shared with a channel or group. */
function isPromoted(memory: { isGlobal: boolean; scopeKind: string | null }) {
  return memory.isGlobal || memory.scopeKind !== null;
}

/**
 * Self-serve erase: what kyto has derived from someone's conversations, removed
 * by that person, without the bot owner in the loop.
 *
 * Consent is the point. Hack Club confirmed kyto's temporary storage is fine, but
 * until now withdrawing it meant asking the owner to delete memories on the
 * dashboard and then waiting out the ~30-day `thread_thinking` retention window.
 * "Ask the admin and wait a month" is not a consent withdrawal mechanism.
 *
 * Two things bound what this can honestly do:
 *
 *  - `thread_thinking` is keyed by THREAD, not user, and a channel thread's
 *    reasoning is derived from everyone who was in it. So only the user's own DM
 *    channel with kyto is erased. Reasoning in shared channels ages out on the
 *    normal retention window, and `summarize()` says so rather than implying a
 *    clean sweep.
 *  - A PROMOTED (global) memory belongs to the bot owner now; custody transfer is
 *    what stops "get it promoted, then rewrite it". Those are reported back by
 *    title so the user can ask, never silently left behind unmentioned.
 */

export interface EraseResult {
  /** Titles of promoted memories that only the bot owner can now remove. */
  promotedMemories: string[];
  removed: {
    /** Channels whose instructions this person last saved, now removed. */
    channelInstructions: number;
    chatgptAccount: boolean;
    customInstructions: boolean;
    mcpServers: number;
    memories: number;
    /** Kept earlier versions of their edited messages, and deleted ones. */
    messageRevisions: number;
    modelKeys: number;
    /** Whether kyto's notebook (lib/notebooks.ts) for the DM was deleted. */
    dmNotebook: boolean;
    sandboxes: number;
    /** Sandboxes E2B would not kill this time; their rows are kept. */
    sandboxesLeft: number;
    /** Feedback they gave kyto in conversation (the submitFeedback tool). */
    submittedFeedback: number;
    /** Their scores and comments on NPS surveys. */
    npsResponses: number;
    /** DM threads whose compacted history (lib/agent/compaction) was deleted. */
    summarizedThreads: number;
    thinkingThreads: number;
    /** Turns kyto had scheduled to come back to in their threads (wake). */
    threadWakes: number;
  };
}

/** What `eraseUserData` will touch, so the confirmation can be specific. */
export interface ErasePreview {
  customInstructions: boolean;
  mcpServers: number;
  modelKeys: number;
  privateMemories: number;
  promotedMemories: number;
}

export async function previewUserData(userId: string): Promise<ErasePreview> {
  const [memories, mcpServers, modelKeys, customization] = await Promise.all([
    listMemoriesByAuthor(userId).catch(() => []),
    listMcpServers(userId).catch(() => []),
    listUserModelCredentials(userId).catch(() => []),
    getUserCustomization(userId).catch(() => undefined),
  ]);
  return {
    customInstructions: Boolean(customization?.prompt),
    mcpServers: mcpServers.length,
    modelKeys: modelKeys.length,
    // "Promoted" is any memory the owner moved beyond its author — global, or
    // into a channel or channel group. All of them transfer custody, so all of
    // them survive an erase and all of them have to be REPORTED rather than
    // quietly left behind.
    privateMemories: memories.filter((memory) => !isPromoted(memory)).length,
    promotedMemories: memories.filter((memory) => isPromoted(memory)).length,
  };
}

/**
 * Erase this user's data. `includeSettings` also removes what they configured
 * (custom instructions, MCP servers, their own model keys, a linked ChatGPT
 * account) — kept separate because someone who wants kyto to forget what it
 * learned about them does not necessarily want their API keys deleted too.
 *
 * Reminders, hosted sites and hosted apps are deliberately NOT touched: those are live things
 * other people may depend on, and silently cancelling them is a surprise, not a
 * privacy win. Each can be deleted on its own (App Home, or by asking kyto).
 */
export async function eraseUserData({
  includeSettings,
  userId,
}: {
  includeSettings: boolean;
  userId: string;
}): Promise<EraseResult> {
  const authored = await listMemoriesByAuthor(userId).catch(() => []);
  const promotedMemories = authored
    .filter((memory) => isPromoted(memory))
    .map((memory) => memory.title);

  // The curation log keeps the full text of merged and removed memories (so
  // they can be restored); erasing the memories without it would leave them.
  await deleteMemoryCurationsByAuthor(userId).catch((error: unknown) => {
    logger.error(
      { err: errorMessage(error), userId },
      '[erase] failed to delete the memory curation log'
    );
  });
  const memoryCount = await deletePrivateMemoriesByAuthor(userId).catch(
    (error: unknown) => {
      logger.error(
        { err: errorMessage(error), userId },
        '[erase] failed to delete memories'
      );
      return 0;
    }
  );

  // The user's DM channel with kyto: the one conversation whose derived text is
  // unambiguously theirs alone. openDM is idempotent and returns the existing
  // channel, so this does not create anything.
  const dmChannelId = await bot
    .openDM(userId)
    .then((thread) => thread.id.split(':')[1])
    .catch((error: unknown) => {
      logger.warn(
        { err: errorMessage(error), userId },
        '[erase] could not resolve the DM channel; skipping thread data'
      );
    });

  let thinkingThreads = 0;
  let summarizedThreads = 0;
  let sandboxes = 0;
  let sandboxesLeft = 0;
  let dmNotebook = false;
  if (dmChannelId) {
    dmNotebook = await deleteNotebook(dmChannelId).catch((error: unknown) => {
      logger.error(
        { err: errorMessage(error), userId },
        '[erase] failed to delete the DM notebook'
      );
      return false;
    });
    thinkingThreads = await deleteThinkingForChannel(dmChannelId).catch(
      (error: unknown) => {
        logger.error(
          { err: errorMessage(error), userId },
          '[erase] failed to delete thread thinking'
        );
        return 0;
      }
    );
    // A compacted thread summary is the same class of derived text as the
    // reasoning cache — kyto's own paraphrase of what was said — so it goes on
    // the same terms and by the same channel-scoped rule.
    summarizedThreads = await deleteSummariesForChannel(dmChannelId).catch(
      (error: unknown) => {
        logger.error(
          { err: errorMessage(error), userId },
          '[erase] failed to delete thread summaries'
        );
        return 0;
      }
    );
    ({ failed: sandboxesLeft, killed: sandboxes } = await eraseDmSandboxes({
      dmChannelId,
      userId,
    }));
    // Every line logged during a turn in the DM, tool inputs and results
    // included, is captured for 7 days (lib/thread-logs).
    await deleteThreadLogsForChannel(dmChannelId).catch((error: unknown) => {
      logger.error(
        { err: errorMessage(error), userId },
        '[erase] failed to delete captured thread logs'
      );
    });
  }

  // Keyed by author, so every channel's copies go, not just the DM's: an
  // edited or deleted message is that person's own words.
  const messageRevisions = await deleteRevisionsForUser(userId).catch(
    (error: unknown) => {
      logger.error(
        { err: errorMessage(error), userId },
        '[erase] failed to delete kept message versions'
      );
      return 0;
    }
  );

  const submittedFeedback = await deleteSubmittedFeedbackForUser(userId).catch(
    (error: unknown) => {
      logger.error(
        { err: errorMessage(error), userId },
        '[erase] failed to delete submitted feedback'
      );
      return 0;
    }
  );

  const npsResponses = await deleteNpsResponsesForUser(userId).catch(
    (error: unknown) => {
      logger.error(
        { err: errorMessage(error), userId },
        '[erase] failed to delete survey responses'
      );
      return 0;
    }
  );

  // A wake carries kyto's note on their conversation and would run as them.
  const threadWakes = await deleteThreadWakesByUser(userId).catch(
    (error: unknown) => {
      logger.error(
        { err: errorMessage(error), userId },
        '[erase] failed to delete scheduled wakes'
      );
      return 0;
    }
  );

  const settings = includeSettings
    ? await eraseSettings(userId)
    : {
        channelInstructions: 0,
        chatgptAccount: false,
        customInstructions: false,
        mcpServers: 0,
        modelKeys: 0,
      };

  logger.info(
    {
      ...settings,
      dmNotebook,
      memoryCount,
      messageRevisions,
      npsResponses,
      sandboxes,
      submittedFeedback,
      summarizedThreads,
      thinkingThreads,
      threadWakes,
      userId,
    },
    '[erase] user erased their own data'
  );

  return {
    promotedMemories,
    removed: {
      ...settings,
      dmNotebook,
      memories: memoryCount,
      messageRevisions,
      npsResponses,
      sandboxesLeft,
      sandboxes,
      submittedFeedback,
      summarizedThreads,
      thinkingThreads,
      threadWakes,
    },
  };
}

/**
 * Kill the E2B sandboxes behind the user's DM threads, then forget their ids.
 * Order matters: dropping the rows first would orphan paused sandboxes that still
 * hold the user's files, with nothing left pointing at them to clean up.
 */
async function eraseDmSandboxes({
  dmChannelId,
  userId,
}: {
  dmChannelId: string;
  userId: string;
}): Promise<{ failed: number; killed: number }> {
  const rows = await listThreadSandboxesForChannel(dmChannelId).catch(
    (error: unknown) => {
      logger.error(
        { err: errorMessage(error), userId },
        '[erase] failed to list thread sandboxes'
      );
      return [];
    }
  );
  const run = async (row: (typeof rows)[number]): Promise<boolean> => {
    // Already gone (expired, reaped) is the common case and not a failure. Any
    // OTHER error leaves the row in place: dropping it would orphan a sandbox
    // that still holds the user's files.
    const gone = await killSandbox(row.sandboxId, env.E2B_API_KEY).then(
      () => true,
      (error: unknown) => {
        if (isMissingSandboxError(error)) {
          return true;
        }
        logger.error(
          { err: errorMessage(error), sandboxId: row.sandboxId, userId },
          '[erase] could not kill a sandbox; keeping its row'
        );
        return false;
      }
    );
    if (gone) {
      await clearThreadSandbox(row.threadId).catch(() => undefined);
    }
    return gone;
  };
  const gone = await mapConcurrent({ items: rows, limit: KILLS_AT_ONCE, run });
  const killed = gone.filter(Boolean).length;
  return { failed: gone.length - killed, killed };
}

async function eraseSettings(userId: string): Promise<{
  channelInstructions: number;
  chatgptAccount: boolean;
  customInstructions: boolean;
  mcpServers: number;
  modelKeys: number;
}> {
  const [servers, credentials] = await Promise.all([
    listMcpServers(userId).catch(() => []),
    listUserModelCredentials(userId).catch(() => []),
  ]);
  await clearUserCustomization(userId).catch(() => undefined);
  await Promise.all(
    servers.map(({ name }) =>
      removeMcpServer({ name, userId }).catch(() => undefined)
    )
  );
  // Thread grants they clicked on OTHER people's shared servers; their own
  // servers' grants went with the servers above.
  await deleteMcpThreadGrantsForUser(userId).catch(() => undefined);
  await Promise.all(
    credentials.map(({ provider }) =>
      deleteUserModelCredential({ provider, userId }).catch(() => undefined)
    )
  );
  await deleteChatgptAccount(userId).catch(() => undefined);
  // Their own Slack token (search-as-them, !secret): "everything" includes it.
  await deleteSlackGrant(userId).catch(() => undefined);
  // So are the as-you requests their scheduled jobs left waiting on them.
  await deleteUserAsUserRequests(userId).catch(() => undefined);
  // What they wrote for a channel goes too; the channel's creator can set it again.
  const channelInstructions = await deleteChannelInstructionsSetBy(
    userId
  ).catch(() => 0);
  return {
    channelInstructions,
    chatgptAccount: true,
    customInstructions: true,
    mcpServers: servers.length,
    modelKeys: credentials.length,
  };
}

/** A plain-language account of what just happened, for the App Home confirmation. */
export function summarize(result: EraseResult): string {
  const { removed } = result;
  const lines = [
    `• ${removed.memories} saved ${removed.memories === 1 ? 'memory' : 'memories'} deleted`,
    `• reasoning cache cleared for ${removed.thinkingThreads} of your DM ${removed.thinkingThreads === 1 ? 'thread' : 'threads'}`,
    `• compacted history deleted for ${removed.summarizedThreads} of your DM ${removed.summarizedThreads === 1 ? 'thread' : 'threads'}`,
    `• ${removed.sandboxes} sandbox ${removed.sandboxes === 1 ? 'workspace' : 'workspaces'} destroyed`,
  ];
  if (removed.sandboxesLeft > 0) {
    lines.push(
      `• ${removed.sandboxesLeft} sandbox ${removed.sandboxesLeft === 1 ? 'workspace' : 'workspaces'} could NOT be destroyed right now — run this again in a few minutes`
    );
  }
  if (removed.messageRevisions > 0) {
    lines.push(
      `• ${removed.messageRevisions} kept ${removed.messageRevisions === 1 ? 'copy' : 'copies'} of your edited or deleted messages deleted`
    );
  }
  if (removed.submittedFeedback > 0) {
    lines.push(
      `• ${removed.submittedFeedback} piece${removed.submittedFeedback === 1 ? '' : 's'} of feedback you gave kyto in conversation deleted`
    );
  }
  if (removed.npsResponses > 0) {
    lines.push(
      `• ${removed.npsResponses} survey ${removed.npsResponses === 1 ? 'answer' : 'answers'} (score and comment) deleted`
    );
  }
  if (removed.threadWakes > 0) {
    lines.push(
      `• ${removed.threadWakes} scheduled ${removed.threadWakes === 1 ? 'return' : 'returns'} of kyto to your threads cancelled`
    );
  }
  if (removed.dmNotebook) {
    lines.push("• kyto's notes from your DM with it deleted");
  }
  if (removed.customInstructions) {
    lines.push(
      `• custom instructions, instructions you set for ${removed.channelInstructions} ${removed.channelInstructions === 1 ? 'channel' : 'channels'}, ${removed.mcpServers} MCP ${removed.mcpServers === 1 ? 'server' : 'servers'}, ${removed.modelKeys} model ${removed.modelKeys === 1 ? 'key' : 'keys'} and any linked ChatGPT or Slack account removed`
    );
  }
  // Never let this read as a clean sweep when it isn't.
  lines.push(
    "• kyto's reasoning and compacted history in SHARED channels are keyed by thread, not by person, and derived from everyone who was in it — they aren't deleted here, and age out on their own within about 30 days. kyto's notebooks for shared channels and its workspace-wide one are likewise written from everyone there and aren't deleted here"
  );
  lines.push(
    "• the record of which kyto messages you asked for (who asked, never what was said) isn't deleted: it is what lets anyone see why kyto posted something and report it, and it ages out after a year"
  );
  if (result.promotedMemories.length > 0) {
    lines.push(
      `• ${result.promotedMemories.length} of your memories were promoted — to the whole workspace, or into a channel or channel group — and now belong to the bot owner, so only they can remove them: ${result.promotedMemories.map((title) => `\`${title}\``).join(', ')}`
    );
  }
  lines.push(
    "\nSlack still holds the messages themselves — kyto reads your thread as context every turn. In threads kyto is part of, it keeps what a message said before you edited or deleted it for 30 days (so an edit can't rewrite what it was asked); those copies were just deleted."
  );
  return lines.join('\n');
}
