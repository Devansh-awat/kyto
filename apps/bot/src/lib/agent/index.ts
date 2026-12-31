import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import type {
  ModelAttempt,
  ResolvedModelHolder,
  SandboxContext,
} from '@repo/ai';
import {
  byokEffortFormat,
  catalogAttempt,
  describeImages,
  GEMINI_PROVIDER,
  GLM_FLASH_MODEL,
  gatewayAttempt,
  HACKCLUB_PROVIDER,
  LEADERBOARD_FALLBACK,
  learnImageRefusal,
  MAX_STEPS,
  MERCURY_MODEL,
  modelSupportsVision,
  PRIMARY_ATTEMPT,
  PRIMARY_MODEL,
  pickReasoningEffort,
  streamAttempt,
  systemPrompt,
  UPGRADE_ATTEMPTS,
  VERCEL_PROVIDER,
} from '@repo/ai';
import type { PrefixUnit } from '@repo/ai/cache-probe';
import { comparePrefix } from '@repo/ai/cache-probe';
import type { SentContext } from '@repo/ai/sent-context';
import { stepsCacheWrites, stepsCostUsd } from '@repo/ai/usage-cost';
import type { InflightCheckpoint, InflightEffect } from '@repo/db/queries';
import { saveThreadPromptSize } from '@repo/db/queries';
import { LazySandbox } from '@repo/sandbox';
import { env } from '@/env';
import {
  hasBroadcastToken,
  neutralizeBroadcast,
  restoreAnnotatedMentions,
} from '@/harness/markdown';
import type { ThreadHandle } from '@/harness/thread';
import { decodeThreadId, isDM } from '@/harness/thread-id';
import type { Message, StreamChunk } from '@/harness/types';
import { addressedState, isAddressedToKyto } from '@/lib/agent/addressed';
import { createAttemptRouter } from '@/lib/agent/attempt-router';
import { noteReply } from '@/lib/agent/awaited-reply';
import { refuseBorrowedAccess } from '@/lib/agent/borrowed-access';
import type { GatheredResult } from '@/lib/agent/carryover';
import {
  carriedMessages,
  isPrivateObservation,
  renderContinuation,
  renderObservations,
  stableInput,
  unsentResults,
} from '@/lib/agent/carryover';
import { saveCompaction } from '@/lib/agent/compaction';
import { createCompactionReporter } from '@/lib/agent/compaction-card';
import { cutNote } from '@/lib/agent/cut-note';
import {
  createRepetitionGuard,
  stripRepeatedLines,
} from '@/lib/agent/degenerate';
import { alertOwnerOfFailure } from '@/lib/agent/failure-alert';
import {
  cachedDeadness,
  clearFallbackCache,
  coolingOwnKeys,
  isHardFailure,
  isRateLimited,
  markAlive,
  markOwnCooling,
  markOwnHealthy,
  markRungDead,
  markTierDead,
} from '@/lib/agent/fallback-cache';
import {
  checkpointTurn,
  describePriorEffects,
  parkForNextInstance,
  trackTurn,
} from '@/lib/agent/inflight';
import { createLinkGuard, withCheckedLinks } from '@/lib/agent/link-check';
import { nameField } from '@/lib/agent/mentions';
import {
  isSharedModel,
  MODEL_CHOICES,
  threadModelChoice,
} from '@/lib/agent/model-choice';
import { createProgress } from '@/lib/agent/progress';
import { buildPrompt, codingLine } from '@/lib/agent/prompt';
import {
  continueTruncatedReply,
  synthesizeFinalAnswer,
} from '@/lib/agent/recovery';
import { createReply } from '@/lib/agent/reply';
import { replyFooter } from '@/lib/agent/reply-footer';
import {
  attemptKey,
  condemnsHackclub,
  isPromptConstructionError,
} from '@/lib/agent/routing';
import { setTurnRunner } from '@/lib/agent/run-turn';
import { createSegmenter, isVisibleText } from '@/lib/agent/segmentation';
import { createSideChunks } from '@/lib/agent/side-chunks';
import { couldBeSkipText, isBareSkipText } from '@/lib/agent/skip-text';
import {
  abortReasonOf,
  interruptTurn,
  queuedInput,
  steerTurn,
  TurnAbort,
  takeSteering,
} from '@/lib/agent/steering';
import { rememberThinking } from '@/lib/agent/thinking';
import {
  clearTurn,
  getTurn,
  setTurn,
  USER_ACCOUNT_TURN_SUFFIX,
} from '@/lib/agent/turns';
import {
  forgetWorkingOn,
  showWorkingOn,
  startThinking,
} from '@/lib/agent/utils';
import { promptWithAttachments, seedAttachments } from '@/lib/ai/attachments';
import { hackclubOutage } from '@/lib/ai/hackclub-status';
import { requestHints } from '@/lib/ai/hints';
import type { StreamError, StreamTally } from '@/lib/ai/stream';
import { renderStream } from '@/lib/ai/stream';
import { createCardBudget } from '@/lib/ai/stream/cards';
import type { ReasoningCounts } from '@/lib/ai/stream/timing';
import {
  addReasoningCounts,
  describeReasoning,
  emptyReasoningCounts,
} from '@/lib/ai/stream/timing';
import type { EffortPicks } from '@/lib/ai/tool-preload';
import { pickPreloadTools } from '@/lib/ai/tool-preload';
import type { Escalation } from '@/lib/ai/tools/upgrade-model';
import {
  claimStickyUpgrade,
  rememberUpgrade,
} from '@/lib/ai/tools/upgrade-model';
import { buildTools } from '@/lib/ai/toolset';
import { runQueuedTurn } from '@/lib/ai/turn-queue';
import {
  CODING_UNAVAILABLE_NOTE,
  createCodingMonitor,
} from '@/lib/anti-coding';
import { recordByokOutcome, resolveUserRouting } from '@/lib/byok';
import { createCardExtractor, renderCard } from '@/lib/cards';
import { bot, slack } from '@/lib/chat';
import { recordChatgptOutcome } from '@/lib/chatgpt';
import {
  getCodeChannel,
  isNativeCodeChannel,
  sandboxKey,
} from '@/lib/code-channels';
import { agentErrorMessage } from '@/lib/errors';
import { AttemptTimeoutError } from '@/lib/errors/attempt-timeout';
import { BudgetExhaustedError } from '@/lib/errors/budget-exhausted';
import { DegenerateOutputError } from '@/lib/errors/degenerate-output';
import { SharedCapError } from '@/lib/errors/shared-cap';
import { StreamInterruptedError } from '@/lib/errors/stream-interrupted';
import { SwitchToCodingModelError } from '@/lib/errors/switch-to-coding-model';
import { parseFlags } from '@/lib/flags';
import { scheduleKevinton } from '@/lib/kevinton';
import logger, { threadLogContext } from '@/lib/logger';
import { moderateTurn } from '@/lib/moderation';
import type { ModerationItem } from '@/lib/moderation-flags';
import { openSandboxProxies } from '@/lib/sandbox/proxies';
import { acquireThreadSandbox, threadSandboxStore } from '@/lib/sandbox/store';
import { postSharedCapNotice, refuseCappedTurn } from '@/lib/shared-cap-notice';
import { ensureChannelIndex } from '@/lib/slack/channel-links';
import { setSessionStatus } from '@/lib/slack/code-channel-api';
import {
  DAILY_SHARED_CAP_USD,
  gatewayUnderCap,
  sharedSpendToday,
} from '@/lib/spend';
import { endTodoTurn, leftoverTodos, moveTodosDown } from '@/lib/todo-list';
import { saveTurnTiming } from '@/lib/turn-timings';
import {
  deepErrorText,
  describeMalformedPrompt,
  errorMessage,
  errorStatus,
  toLogError,
} from '@/lib/utils/error';
import { rawText, withoutLeadingMentions } from '@/lib/utils/message';
import { clamp } from '@/lib/utils/text';
import type { ActiveTurn, AgentErrorStage } from '@/types/agent';
import type { AttemptFailure } from '@/types/attempts';

// HackClub daily-spend-limit rejection (also "insufficient credits"). Matched
// against stream error parts to fail over off HackClub for the turn, i.e.
// HackClub's shared budget is exhausted. Matches both shapes it has returned:
// a 429 "Daily spending limit of $3 reached", and the upstream 403
// "Key limit exceeded (daily limit)". Both live in the response BODY, not the
// error message — see deepErrorText. NOT a bare "limit exceeded": an upstream
// "Rate limit exceeded" 429 is transient, and matching it wrote the whole tier
// off for 30 minutes for everyone (fallback-cache).
// What Jev reads around a mid-turn message: the thread's newest messages, from
// the in-memory copy (a miss reads Slack), but never holding the event long.
const ADDRESSED_CONTEXT_MESSAGES = 12;
const ADDRESSED_CONTEXT_WAIT_MS = 1500;
const SPEND_LIMIT_PATTERN = /spending limit|insufficient credits|daily limit/iu;
const QUOTA_EXHAUSTED = /exceeded your current quota|quota exceeded/iu;

// Tools whose result is a file posted in the thread: an attempt that ends on
// one with no text after it is asked for the words that go with it (#142).
const UPLOAD_TOOLS = new Set(['generateImage', 'mermaid', 'uploadFile']);

// How many times a reply that hit MAX_OUTPUT_TOKENS mid-sentence may be resumed
// before kyto stops and posts what it has. Three rounds is ~24k tokens of reply,
// far past anything worth reading in Slack; the cap exists because a model that
// keeps filling the budget exactly would otherwise continue forever.
const MAX_CONTINUATIONS = 3;

// How many times ONE attempt may be re-run in place after its stream was cut off
// before the model said anything (see truncatedStream). A dropped connection says
// nothing about the model, so it must not cost a fallback rung — but a provider
// that truncates every single time has to be routed away from eventually.
const MAX_TRUNCATION_RETRIES = 2;
// An interrupted, unanswered @mention carried into the follow-up turn: how
// many at most, and how much of each the prompt quotes (the full text is in
// the thread history above it).
const MAX_CARRIED_UNANSWERED = 3;
const SLOWEST_TOOLS_LOGGED = 5;
// `--show-reasoning` cards per message from the user account (Slack allows 50
// blocks; a thought is up to 2800 chars).
const MAX_THOUGHT_CARDS = 10;
const MAX_FIRST_TOKENS_LOGGED = 50;
const UNANSWERED_PREVIEW_LENGTH = 300;

// How long a single attempt may go with NO sign of progress before it's aborted
// (see the STALL watchdog below — it's re-armed on every streamed text delta,
// tool call, and tool result, so this is an IDLE budget, not a cap on total turn
// length). Without it, a stalled upstream SSE connection or a hung tool leaves
// the turn awaiting forever. On expiry we abort only THIS attempt's signal (not
// the shared turn controller), so the normal recovery path takes over: fall back
// to the next model if no reply text was streamed yet, or surface an error.
// 5 min covers a slow model step and most single long tool calls (a foreground
// subagent / codeMode is bounded only by this) while recovering from a real
// stall far quicker than the old 10-minute cap did.
const ATTEMPT_TIMEOUT_MS =
  Number(process.env.AGENT_ATTEMPT_TIMEOUT_MS) || 5 * 60 * 1000;

// How much of a provider error body to keep in a log line: enough to name the
// real upstream cause (rate limit, context length, budget) without pasting a
// whole request body into the journal.
const ERROR_LOG_MAX_LENGTH = 800;
// Refused requests kept on disk for diagnosis (see the refusal branch).
const MAX_KEPT_REFUSALS = 20;

// How much already-sent reply text a continuation attempt is shown. Only the
// TAIL matters (the model needs to know where the thought was cut off), and the
// user's message plus carryover results are already in the prompt.
const STREAMED_TEXT_MAX = 4000;

// A thread whose model filled its output cap with thinking starts its next
// turns at low effort: BYOK GLM did it on EVERY turn of one DM, each losing
// 2-3 minutes before the low-effort retry answered in one (#95). Keyed by
// thread and attempt; in memory, so a restart only costs one more cutoff.
const THINKING_CAPPED_TTL_MS = 30 * 60 * 1000;
// A model thinking for minutes before its first word left the Thinking card
// unchanged the whole time, which reads as stuck (#74): it is refreshed this
// often with how long and how much it has thought.
const THINKING_PROGRESS_MS = 30_000;
// How often a running attempt checks whether an update is due (lib/agent/progress).
const PROGRESS_TICK_MS = 15_000;
const thinkingCapped = new Map<string, number>();

// A recovery pass that hit the output cap with less text than this said nothing.
const NUDGE_SCRAP_CHARS = 80;

// Slack caps an ephemeral message's text well below a normal post, and an
// ephemeral cannot be length-split by createReply (that posts publicly). Cut on
// blank lines like the normal reply path does, falling back to a hard cut.
const EPHEMERAL_MAX = 2900;

// The thread as Jev last saw it, per thread, so the next turn's two Jev calls
// can start at the ping instead of after the ~0.5s Slack read (owner's call,
// 2026-10-10). Jev reads only the newest ~10k chars, so that is all that is
// kept; a `!secret` turn's thread is never stored. In memory on purpose: after
// a restart a thread is judged on its new message alone until it answers once.
const JEV_CONTEXT_CHARS = 10_000;
const MAX_JEV_CONTEXTS = 1000;
const jevContexts = new Map<string, string>();

/** Who chose an attempt's reasoning effort, logged with the turn. */
type EffortSource = 'default' | 'flag' | 'jev' | 'random' | 'retry';
// Each thread's previous turn's first request, as prefix units, so the next
// turn can log where its prompt stopped matching. Within a turn every step is
// checked (onCachePrefix); ACROSS turns nothing was, and haiku's first step
// read only the static system prefix, never the thread's history (2026-10-11).
const MAX_TURN_PREFIXES = 1000;
const turnPrefixes = new Map<
  string,
  { at: number; effort?: string; model: string; units: PrefixUnit[] }
>();

function splitForEphemeral(text: string): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > EPHEMERAL_MAX) {
    const window = rest.slice(0, EPHEMERAL_MAX);
    const paragraph = window.lastIndexOf('\n\n');
    const cut = paragraph > EPHEMERAL_MAX / 3 ? paragraph : EPHEMERAL_MAX;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).replace(/^\n+/u, '');
  }
  if (rest.trim()) {
    chunks.push(rest.trim());
  }
  return chunks;
}

function appendStreamedText(existing: string, text: string): string {
  const combined = existing + text;
  return combined.length > STREAMED_TEXT_MAX
    ? combined.slice(-STREAMED_TEXT_MAX)
    : combined;
}

// The owner's Gemini key is on the free tier: 250k input tokens a minute per
// model. Handed a failed attempt's whole last request (900k-1.8M chars after a
// 164-call luna turn), all three Gemini rungs 429'd within seconds and the turn
// died (#158). Over this, a Gemini fallback gets the bounded rebuild a restart
// uses (the newest tool results within CARRIED_TOTAL_MAX) instead.
const GEMINI_INPUT_TPM = 200_000;
// Rough, and on the safe side for code and JSON (context-trim uses the same).
const CHARS_PER_TOKEN = 3;

/** The request's size: its measured head plus an estimate of what followed. */
function sentTokens(sent: SentContext): number {
  const unmeasured = sent.messages.slice(
    sent.inputTokens === undefined ? 0 : sent.measuredLength
  );
  return (
    (sent.inputTokens ?? 0) +
    Math.ceil(JSON.stringify(unmeasured).length / CHARS_PER_TOKEN)
  );
}

export { stopAllTurns, stopTurn } from '@/lib/agent/turns';

setTurnRunner(runTurn);

function turnSlot({
  asUserAccount,
  threadId,
}: {
  asUserAccount: boolean;
  threadId: string;
}): string {
  return asUserAccount ? `${threadId}${USER_ACCOUNT_TURN_SUFFIX}` : threadId;
}

export async function runTurn(input: {
  /**
   * Answer as kyto's Slack USER account (lib/chat `userBot`): like a person —
   * no plan, no thinking, no footer, only the reply and the odd status line,
   * posted through that account's session. A skip posts nothing at all.
   */
  asUserAccount?: boolean;
  message: Message;
  /** Where a resumed turn had got to before the restart. */
  priorCheckpoint?: InflightCheckpoint;
  /** A resumed turn's outward actions from before the restart. */
  priorEffects?: InflightEffect[];
  /** Re-running a turn a restart cut short (lib/agent/inflight). */
  resumed?: boolean;
  /**
   * `!secret`: answer this one ephemerally, to the asker only, and leave no
   * trace kyto can later read back. See the SecretTurn notes in executeTurn.
   */
  secret?: boolean;
  thread: ThreadHandle;
  /**
   * Messages addressed to kyto whose turns were interrupted before any reply,
   * carried into the follow-up so they are answered, not lost.
   */
  unanswered?: Message[];
}): Promise<void> {
  // One slot per kyto: a thread pinging both the app and the user account
  // runs both turns, instead of the second interrupting the first and taking
  // over its answer.
  const slot = turnSlot({
    asUserAccount: input.asUserAccount === true,
    threadId: input.thread.id,
  });
  const turn = getTurn({ threadId: slot });
  // Started now it would only be killed: "Something went wrong", then two
  // minutes until the next instance noticed (#99).
  if (
    !(turn || input.secret) &&
    (await parkForNextInstance({
      asUserAccount: input.asUserAccount === true,
      message: input.message,
      threadId: input.thread.id,
    }))
  ) {
    return;
  }
  if (!turn) {
    return runQueuedTurn({
      threadId: slot,
      // Everything logged while the turn runs is captured for its thread
      // (lib/thread-logs) — except a `!secret` turn, which leaves no trace.
      run: (controller) =>
        input.secret
          ? executeTurn(input, controller)
          : threadLogContext.run(
              {
                threadId: input.thread.id,
                userId: input.message.author.userId,
              },
              () => executeTurn(input, controller)
            ),
    });
  }

  // A bot never interrupts a running turn. Orpheus's haiku pinged kyto 1.5s
  // into the owner's "wait for Kevin, then talk again" turn and cut it short,
  // so the waiting was lost to a bot's one-liner. What the bot said is still in
  // the thread, which the running turn reads again.
  if (input.message.author.isBot === true) {
    logger.info(
      { botId: input.message.author.userId, threadId: input.thread.id },
      '[bots] a bot message arrived during a running turn; not interrupting'
    );
    return;
  }
  // A line meant for someone else must not cut kyto's answer short (#27). A
  // ping, a DM and a subagent/background wake (synthetic: no Slack `ts`) are
  // for kyto by definition; a `!secret` text never goes to Jev.
  const selfId = input.asUserAccount ? slack.userAccountId : slack.botUserId;
  const askJev =
    !(
      input.message.isMention ||
      isDM(input.thread.id) ||
      input.secret ||
      typeof input.message.raw.ts !== 'string'
    ) && turn.message !== undefined;
  if (askJev) {
    const recent = await Promise.race([
      slack
        .fetchMessages(input.thread.id, {
          asUserAccount: input.asUserAccount === true,
          cached: true,
          limit: ADDRESSED_CONTEXT_MESSAGES,
        })
        .then(({ messages }) => messages)
        .catch(() => []),
      new Promise<Message[]>((resolve) =>
        setTimeout(() => resolve([]), ADDRESSED_CONTEXT_WAIT_MS).unref()
      ),
    ]);
    const queued = [
      ...(turn.message ? [turn.message] : []),
      ...turn.pendingMessages.map(({ message }) => message),
      input.message,
    ];
    const queuedIds = new Set(queued.map(({ id }) => id));
    const addressed = await isAddressedToKyto(
      addressedState({
        messages: [...recent.filter(({ id }) => !queuedIds.has(id)), ...queued],
        selfId,
      })
    );
    if (!addressed) {
      logger.info(
        { threadId: input.thread.id, userId: input.message.author.userId },
        '[agent] message not meant for kyto; not interrupting'
      );
      // Not interrupting is not ignoring: Jev said no to the owner's "why do
      // agent reminders wait 10 mins" mid-turn, and nothing ever ran for it.
      // Arriving seconds later it would have had its own turn (where kyto may
      // still skip), so it gets that turn once this one ends.
      if (getTurn({ threadId: slot }) === turn) {
        turn.deferred = input;
        return;
      }
      return runTurn(input);
    }
    // Jev took a moment: the turn may have ended, or a follow-up replaced it.
    if (getTurn({ threadId: slot }) !== turn) {
      return runTurn(input);
    }
  }
  if (!(input.secret || steerTurn({ activeTurn: turn, input }))) {
    interruptTurn({ activeTurn: turn, input });
  }
  // The ✅ is the app's; a person doesn't react to say they read you.
  if (input.asUserAccount) {
    return;
  }
  return slack
    .addReaction(input.thread.id, input.message.id, 'white_check_mark')
    .then(() => undefined)
    .catch(() => undefined);
}

async function executeTurn(
  {
    asUserAccount = false,
    message,
    priorCheckpoint,
    priorEffects = [],
    resumed = false,
    secret = false,
    thread,
    unanswered = [],
  }: {
    asUserAccount?: boolean;
    message: Message;
    priorCheckpoint?: InflightCheckpoint;
    /** A resumed turn's outward actions from before the restart. */
    priorEffects?: InflightEffect[];
    resumed?: boolean;
    secret?: boolean;
    thread: ThreadHandle;
    unanswered?: Message[];
  },
  controller: AbortController
): Promise<void> {
  const threadId = thread.id;
  // Only the owner may make kyto broadcast (@channel/@here/@everyone). For
  // everyone else those tokens are neutralized in the streamed reply and the
  // postMessage tool, so a non-owner can't get it to ping the whole channel.
  const isOwner =
    Boolean(env.OWNER_USER_ID) && message.author.userId === env.OWNER_USER_ID;
  const turnStart = Date.now();
  logger.info(
    {
      attachments: message.attachments.length,
      isOwner,
      // A `!secret` question must leave no trace, container logs included.
      text: secret ? undefined : message.text,
      threadId,
      // Slack's timestamp is when the message was sent, so this is delivery
      // plus every gate in front of the turn.
      sinceMessageMs: turnStart - Math.round(Number(message.id) * 1000),
      userId: message.author.userId,
    },
    '[agent] turn started'
  );
  // Neither feeds the prompt, so neither may sit between the ping and the model
  // request (a status call is a ~0.35s Slack round trip, a cold channel index
  // ~2s on the first turn after every deploy). renderTurn waits for both right
  // before the first request, so the status still lands before anything posts.
  // "kyto is thinking" is the app's assistant status — the user account shows
  // nothing until it speaks. A status that fails is cosmetic, not a dead turn.
  const thinkingShown = (
    asUserAccount ? Promise.resolve() : startThinking({ thread })
  ).catch((error: unknown) => {
    logger.warn(
      { err: errorMessage(error), threadId },
      '[agent] failed to show the thinking status'
    );
  });
  // Keeps the channel name→id index fresh (30-min TTL, shared in-flight
  // refresh) so `#some-channel` in the reply becomes a real link. It swallows
  // its own failures — a stale index just leaves a name as plain text.
  const channelIndexReady = ensureChannelIndex().catch(() => undefined);
  // Independent DB reads, at once rather than one round trip after another.
  // BYOK: a user who brought their own model keys runs on them instead of the
  // service models, and the shared chain is only reachable afterwards if they
  // opted in — a broken personal key must not silently spend the shared budget.
  // The thread's `--model` / `--reasoning` (lib/agent/model-choice). A slug
  // that isn't one of kyto's runs on its picker's own key, on their turns only.
  const pendingChoice = threadModelChoice(threadId);
  const [routing, hints, sandboxSessionId, codeChannel] = await Promise.all([
    pendingChoice.then((choice) =>
      resolveUserRouting({
        model:
          choice.model &&
          !isSharedModel(choice.model) &&
          choice.modelSetBy === message.author.userId
            ? choice.model
            : undefined,
        userId: message.author.userId,
      })
    ),
    requestHints({ message, thread }),
    // The channel, in a code channel: its threads share one workspace.
    sandboxKey(threadId),
    getCodeChannel(threadId)
      .catch(() => undefined)
      .then((row) => {
        if (!row) {
          return;
        }
        return row.native ? ('native' as const) : ('ordinary' as const);
      }),
  ]);
  const setupReadMs = Date.now() - turnStart;
  // Per-user daily shared-key cap. Checked after routing so a BYOK user (who
  // runs on their OWN key, `routing.own.length > 0`) is never blocked — only a
  // user about to spend the SHARED budget is. Owner exempt; `!secret` left
  // alone (its flow allows no ordinary post). The flag holds every later
  // request of this turn, its subagents included, to the same cap.
  const spendContext = threadLogContext.getStore();
  if (spendContext && !(isOwner || secret) && routing.own.length === 0) {
    const spent = await sharedSpendToday(message.author.userId);
    if (spent >= DAILY_SHARED_CAP_USD) {
      logger.info(
        { spent, threadId, userId: message.author.userId },
        '[spend] user hit the daily shared-key cap'
      );
      await refuseCappedTurn({ asUserAccount, message, thread });
      return;
    }
    spendContext.sharedCap = 'enforced';
  }
  // The turn leaves Hack Club at its next request (lib/anti-coding).
  let leavingHackclub = false;
  // Set once the turn's model walk exists; the coding check reads it.
  let attemptRouter: ReturnType<typeof createAttemptRouter> | undefined;
  // Judges the WORK, not just the message: the thread once the prompt is built,
  // then every code-capable tool call made on Hack Club (lib/anti-coding). A
  // catch is silent: the turn moves to a model that may code, and kyto does
  // the work itself.
  const canCode = async (): Promise<boolean> =>
    routing.own.some((own) => !attemptRouter?.hasFailed(own)) ||
    (gatewayAttempt !== undefined &&
      !attemptRouter?.hasFailed(gatewayAttempt) &&
      (await gatewayUnderCap()));
  const codingMonitor = createCodingMonitor({
    canCode,
    isOnHackclub: () => activeAttempt?.provider === HACKCLUB_PROVIDER,
    message,
    onCodingWork: () => {
      leavingHackclub = true;
    },
    thread,
  });
  const activeTurn: ActiveTurn = {
    controller,
    // Another person's unanswered message, answered by this turn, is as much
    // someone else's words as one that arrives while it runs.
    heard: [...unanswered],
    held: [],
    message: secret ? undefined : message,
    pendingMessages: [],
    steering: [],
    toolsInFlight: 0,
  };
  const slot = turnSlot({ asUserAccount, threadId });
  setTurn({ threadId: slot, turn: activeTurn });
  // Until the try below owns it, a setup failure must clear the slot itself —
  // left set, every later message in the thread "interrupts" a turn that is not
  // running and gets nothing but a ✅, until the next restart.
  const failSetup = (error: unknown): never => {
    clearTurn({ threadId: slot, turn: activeTurn });
    throw error;
  };
  // Per-turn proxy secrets, revoked at turn end: the read-only Slack proxy (so
  // a script can query Slack without the bot token) and the GitHub proxy, which
  // is where the real PAT lives — nothing in the sandbox holds a GitHub
  // credential, and every authenticated request is guarded as THIS user.
  const proxies = openSandboxProxies({
    isOwner: message.author.userId === env.OWNER_USER_ID,
    threadId,
    userId: message.author.userId,
  });

  // The lazy sandbox: creating this object is free — the real E2B sandbox
  // materializes only when a tool first touches it. It is PER-THREAD and
  // PERSISTENT: destroy() pauses it rather than killing it, and the next turn in
  // this thread reconnects to the same filesystem, so files kyto wrote earlier
  // are still there. The store is what makes it persistent (see sandbox/store).
  const sandboxSession = new LazySandbox({
    apiKey: env.E2B_API_KEY,
    // Puts `slack <method>` on PATH, so the plain `bash` tool can query Slack
    // read-only too — not just the slackScript tool — and points git at the
    // GitHub proxy.
    bootstrapCommand: proxies.bootstrapCommand,
    env: proxies.env,
    logger,
    sessionId: sandboxSessionId,
    store: threadSandboxStore,
  });
  const sandboxContext: SandboxContext = {
    session: sandboxSession,
    sessionWorkDir: sandboxSession.workDir,
  };
  let closeTools: (() => Promise<void>) | undefined;
  let activeAttempt: ModelAttempt | undefined;
  // Agentic steps the winning attempt ran, surfaced in the terminal turn log so
  // a turn that ended near the step ceiling is visible without a Slack transcript.
  let handledSteps: number | undefined;
  // Which reasoning effort the answering attempt ran at (issue #36 experiment).
  let handledEffort: string | undefined;
  // Who chose it: `jev` (lib/ai/tool-preload), `random` (Jev gave no answer),
  // `flag` (the thread's `--reasoning`) or `retry` (#73's low-effort re-run).
  let handledEffortBy: EffortSource | undefined;
  // Every attempt that failed this turn, so the terminal log line explains the
  // whole fallback walk (which models were tried, and why each one died).
  const attempts: AttemptFailure[] = [];
  // This turn's tool calls and results (renderTurn's gatheredResults), so an
  // interrupt can hand them to the follow-up instead of throwing them away.
  let turnResults: GatheredResult[] = [];
  // The thread, the prompt and the rules as this turn's model reads them.
  let givenText = '';
  // Every model was tried (or the budget ran out) and none answered: the one
  // ending whose plan may show Slack's "Something went wrong" (#242).
  let noModelLeft = false;
  let reply: ReturnType<typeof createReply> | undefined;
  let errorStage: AgentErrorStage = 'before_output';
  // The attempt that wrote the reply, for the footer under it: how long the turn
  // took, feedback buttons, and a note when a weaker model had to answer.
  // Unset on a skip or a turn that failed, which get no footer.
  let answeredBy: ModelAttempt | undefined;
  // The thread's `--model`, when it is one of kyto's own (lib/agent/model-choice).
  let chosenAttempt: ModelAttempt | undefined;
  // The turn ended on a deliberate skip, and the plan messages it streamed:
  // a skip that never said anything takes its plan back (below).
  let turnSkipped = false;
  const planMessages: string[] = [];
  // The model called a tool, whatever came of it: not a turn with no output.
  let outputSeen = false;
  // The person asked for the answer and nothing else (the `outputOnly` tool):
  // no plan, cards, thinking, or footer around it.
  let outputOnly = false;
  // Whether the footer went out on the turn's last streamed message.
  let footerAttached = false;
  // What the turn read and wrote, for the moderation check once it is over.
  const moderationTools: ModerationItem[] = [];
  let moderationReply = '';
  // Where the whole turn's time went, summed over its attempts, for the
  // turn's last log line — what kevinton reads to say why a turn was slow.
  const turnTiming: {
    /** Model streams: attempts plus any nudge or continuation call. */
    modelCalls: number;
    modelMs: number;
    outputCharsPerSecond?: number;
    outputTokensPerSecond?: number;
    /** Thinking, summed over every model call (lib/ai/stream/timing). */
    reasoning: ReasoningCounts;
    setupMs?: number;
    /** Slack's ts on the message to the turn starting: Socket Mode's delay. */
    ingressMs?: number;
    /** The setup's parts, run in parallel (see the `[agent] setup` line). */
    jevMs?: number;
    /** Jev's effort picks and its numbers (lib/ai/tool-preload). */
    jevEffort?: EffortPicks;
    /** Waited on Jev past the prompt build and the tools. */
    preloadWaitMs?: number;
    promptMs?: number;
    readsMs?: number;
    toolsWaitMs?: number;
    slowestTools: { ms: number; name: string }[];
    toolMs: number;
    /** Time to first token of EVERY model request in the turn, in order. */
    ttftMs: number[];
  } = {
    // Past a few minutes this is a resumed or woken turn, not Slack's delay.
    ingressMs: ((lag) => (lag >= 0 && lag < 300_000 ? lag : undefined))(
      turnStart - Number(message.id) * 1000
    ),
    modelCalls: 0,
    modelMs: 0,
    reasoning: emptyReasoningCounts(),
    slowestTools: [],
    toolMs: 0,
    ttftMs: [],
  };
  const recordTiming = ({ timing }: StreamTally): void => {
    if (!timing) {
      return;
    }
    turnTiming.modelCalls += 1;
    turnTiming.modelMs += timing.modelMs;
    turnTiming.toolMs += timing.toolMs;
    turnTiming.reasoning = addReasoningCounts(
      turnTiming.reasoning,
      timing.reasoning
    );
    turnTiming.ttftMs = [...turnTiming.ttftMs, ...timing.firstOutputMs].slice(
      -MAX_FIRST_TOKENS_LOGGED
    );
    turnTiming.outputTokensPerSecond =
      timing.outputTokensPerSecond ?? turnTiming.outputTokensPerSecond;
    turnTiming.outputCharsPerSecond =
      timing.outputCharsPerSecond ?? turnTiming.outputCharsPerSecond;
    turnTiming.slowestTools = [...turnTiming.slowestTools, ...timing.tools]
      .sort((a, b) => b.ms - a.ms)
      .slice(0, SLOWEST_TOOLS_LOGGED);
  };
  const timingLog = () => ({
    ...turnTiming,
    reasoning: describeReasoning(turnTiming.reasoning),
    totalMs: Date.now() - turnStart,
  });
  // The answering attempt's prompt-token split, logged on `turn complete`. Kept
  // separate from usageFooter: the footer is a user-facing opt-out, this is
  // operational (is the 1h cache actually being hit?) and always recorded.
  let turnUsage:
    | {
        cacheReadTokens?: number;
        cacheWriteTokens?: number;
        costUsd?: number;
        inputTokens?: number;
        outputTokens?: number;
        /** [input, cache read] per step: a step that reads far less than the
         * previous step's input is where the cache broke; one that reads it
         * all but is still mostly input just received a big tool result. */
        perStep?: [number, number, number][];
      }
    | undefined;

  const cleanup = async (): Promise<void> => {
    // A turn cut by a stop or an interrupt leaves what it launched running:
    // the detached jobs are kept on purpose (#166), but a headless browser the
    // model started is never wanted by the next turn, and a leftover Chromium
    // starved the sandbox until bootstrap timed out and `ls` took 107s (#288).
    const cutBy = abortReasonOf(controller.signal);
    if (
      (cutBy === 'interrupt' || cutBy === 'stop') &&
      sandboxSession.materialized
    ) {
      await sandboxSession
        .run({
          // `[c]hrom` matches chrome but not this shell's own command line,
          // which `pkill -f` would otherwise kill first.
          command:
            "pkill -KILL -f '[c]hrom(e|ium)|[h]eadless_shell|[p]laywright' 2>/dev/null; true",
        })
        .catch(() => undefined);
    }
    proxies.revoke();
    await closeTools?.().catch(() => undefined);
    await sandboxSession.destroy().catch(() => undefined);
  };

  // How many plan cards fit in the plan message currently open. A turn is
  // rendered across SEVERAL messages (a segment split here, a 4.5-minute
  // rotation inside harness.stream), and a card id only exists in the message it
  // was appended to — so the budget is reset at each boundary rather than lasting
  // the whole attempt. See lib/ai/stream/cards.ts for what that used to look
  // like: every message after the first showed only "N more tool calls".
  //
  // Declared HERE, above the try, not next to the helpers below: the helpers are
  // hoisted function declarations but a `const` is not, so a copy sitting after
  // the try/finally is still in its temporal dead zone while the turn runs and
  // every attempt dies with "Cannot access 'cards' before initialization".
  const cards = createCardBudget();

  // Hold this thread's sandbox for the whole turn, so a bash reminder firing on
  // the scheduler can't pause the sandbox out from under a running command.
  const releaseSandbox = await acquireThreadSandbox(threadId).catch(
    (error: unknown) => {
      proxies.revoke();
      return failSetup(error);
    }
  );
  // Recorded so a restart can pick this turn back up — here, right before the
  // try, so the finally below is guaranteed to end it. Not a `!secret` turn: its
  // question is already deleted, and resuming it would mean remembering it.
  const endTracking = secret
    ? (_: { cutByShutdown: boolean }) => Promise.resolve()
    : trackTurn({ asUserAccount, message, priorEffects, resumed, threadId });

  try {
    // Slack's native streaming API renders the thinking/task-card UI. Every
    // message threads (a top-level message roots its own thread), so a valid
    // threadTs always exists. The turn is driven as a SEQUENCE of streamed
    // messages (see streamSegmented): [plan], text [plan], text [plan], …
    if (secret) {
      // A secret turn takes the SAME model loop and throws away its public
      // half: no plan message, no streamed reply, no footer. Everything the
      // model writes is collected and handed to one ephemeral message.
      await collectSecret({ message, thread });
    } else if (asUserAccount) {
      await speakAsUserAccount({ message, thread });
      await reply?.flush({ thread });
    } else {
      // A turn that ends with NO output at all leaves only a "Thinking
      // completed" plan behind (#34): a skip, a turn stopped, interrupted or
      // failed before it spoke. Output is reply text or a tool call other than
      // `skip`: once kyto has said or done anything, the plan is the record of
      // it and stays (owner's call, 2026-10-08). EVERY ending is checked: gated
      // to skips and aborts, a failed or fallen-back turn kept its bare card.
      try {
        await streamSegmented({ message, thread });
        await reply?.flush({ thread });
      } finally {
        if (!(reply?.hasPosted() || outputSeen) && planMessages.length > 0) {
          const { channel } = decodeThreadId(thread.id);
          for (const ts of planMessages) {
            // biome-ignore lint/performance/noAwaitInLoops: one at a time, within Slack's rate limits.
            await slack.webClient.chat
              .delete({ channel, ts })
              .catch((error: unknown) => {
                logger.warn(
                  { err: error, threadId: thread.id, ts },
                  '[agent] could not remove a silent turn’s plan'
                );
              });
          }
        }
      }
    }
    // Normally these rode on the last streamed message (see turnFooter); a
    // turn whose last message had nothing in it posts them on their own.
    if (!(secret || asUserAccount || footerAttached)) {
      const blocks = await turnFooter();
      if (blocks) {
        await thread
          .post({ blocks, fallbackText: 'feedback' })
          .catch(() => undefined);
      }
    }
    if (!secret) {
      noteReply({
        asUserAccount,
        reply: moderationReply,
        threadId,
        userId: message.author.userId,
      });
    }
    // Not awaited: the reply is already out, and a flag only pings the owner.
    moderateTurn({
      asUserAccount,
      authorUserId: message.author.userId,
      items: [
        { source: 'message', text: message.text },
        {
          source: 'custom instructions',
          text: hints.customization?.prompt ?? '',
        },
        { source: 'reply', text: moderationReply },
        ...moderationTools,
      ],
      messageTs: message.id,
      secret,
      thread,
    });
    await cleanup();
    logger.info(
      {
        attempt: attemptLog(activeAttempt),
        // `cacheReadTokens` high and `inputTokens` low across a thread's turns
        // means the 1h breakpoints are landing; a read of 0 on a repeat turn in
        // the same thread means caching is broken (usually a volatile block that
        // moved above the history — see the prompt-order note in CLAUDE.md).
        // Absent entirely = the provider reported no cache detail.
        cache: cacheLog(turnUsage),
        costUsd: turnUsage?.costUsd,
        perStep: turnUsage?.perStep,
        durationMs: Date.now() - turnStart,
        failedAttempts: failedAttemptsLog(attempts),
        outputTokens: turnUsage?.outputTokens,
        reasoningBy: handledEffortBy,
        reasoningEffort: handledEffort,
        reasoningRandom: handledEffortBy === 'random',
        steps: handledSteps,
        threadId,
        timing: timingLog(),
      },
      '[agent] turn complete'
    );
    if (!secret) {
      await saveTurnTiming({
        messageTs: message.id,
        outcome: 'complete',
        threadId,
        timing: {
          ...timingLog(),
          answeredBy: answeredBy?.model,
          costUsd: turnUsage?.costUsd,
          reasoningBy: handledEffortBy,
          reasoningEffort: handledEffort,
          // Kept for !timings; !effort reads model_spend (lib/spend).
          reasoningRandom: handledEffortBy === 'random',
        },
      });
    }
  } catch (error) {
    const reason = abortReasonOf(controller.signal);
    if (reason) {
      logger.info(
        {
          reason,
          // The stop itself is logged outside this turn, so its thread's log
          // never said who or what ended it (#66).
          source:
            controller.signal.reason instanceof TurnAbort
              ? controller.signal.reason.source
              : undefined,
          threadId,
          timing: timingLog(),
        },
        '[agent] turn interrupted'
      );
      if (!secret) {
        await saveTurnTiming({
          messageTs: message.id,
          outcome: 'interrupted',
          threadId,
          timing: timingLog(),
        });
      }
      // What it had already written still goes out, as on a failure.
      await reply?.flush({ thread }).catch(() => undefined);
      await cleanup();
    } else {
      logger.error(
        {
          attempt: attemptLog(activeAttempt),
          durationMs: Date.now() - turnStart,
          err: errorMessage(error),
          errorDetail: clamp(deepErrorText(error), ERROR_LOG_MAX_LENGTH),
          failedAttempts: failedAttemptsLog(attempts),
          stage: errorStage,
          status: errorStatus(error),
          threadId,
          timing: timingLog(),
        },
        '[agent] turn failed'
      );
      if (!secret) {
        await saveTurnTiming({
          messageTs: message.id,
          outcome: 'failed',
          threadId,
          timing: timingLog(),
        });
      }
      await reply?.flush({ thread });
      await cleanup();
      // A `!secret` failure goes to the asker alone: a public "something broke"
      // under a deleted question announces the exchange it was meant to hide.
      if (secret) {
        await thread
          .postEphemeral(
            message.author,
            "_i couldn't answer that privately, every model i tried failed. try again in a bit_"
          )
          .catch(() => undefined);
        return;
      }
      // Theirs alone too, and the same words a turn refused at its start gets.
      if (error instanceof SharedCapError) {
        await postSharedCapNotice({ asUserAccount, message, thread });
        return;
      }
      await thread
        .post(
          asUserAccount
            ? {
                fromUserAccount: true,
                markdown:
                  "_i couldn't answer this, every model i tried failed. try again in a bit?_",
              }
            : agentErrorMessage({ error, stage: errorStage })
        )
        .catch((postError: unknown) => {
          logger.warn(
            { err: postError, threadId },
            '[agent] could not post the turn failure'
          );
        });
      if (!asUserAccount) {
        await alertOwnerOfFailure({
          error,
          modelsFailed: noModelLeft,
          threadId,
        });
      }
    }
  } finally {
    // A status update still waiting out the rate limit must not land after
    // the turn, where nothing would clear it.
    forgetWorkingOn({ thread });
    // cleanup() (which pauses the sandbox) has already run on both paths above.
    releaseSandbox();
    // Slack's "Working…" in a native code channel (set by startThinking) stays
    // until it is told the turn is over.
    const at = decodeThreadId(threadId);
    if (!(asUserAccount || at.threadTs) && isNativeCodeChannel(at.channel)) {
      // A throw here skipped endTracking below, and its 30s heartbeat interval
      // then wrote to the DB for the life of the process.
      await setSessionStatus({ channel: at.channel, status: 'active' }).catch(
        (error: unknown) => {
          logger.warn(
            { err: error, threadId },
            '[agent] session status failed'
          );
        }
      );
    }
    if (!asUserAccount) {
      await endTodoTurn({
        shutdown: abortReasonOf(controller.signal) === 'shutdown',
        threadId,
      }).catch(() => undefined);
    }
    await endTracking({
      cutByShutdown: abortReasonOf(controller.signal) === 'shutdown',
    });
    // Not for a `!secret` turn, which must leave nothing behind to review.
    if (!secret) {
      scheduleKevinton(threadId).catch(() => undefined);
    }
    // The next turn's prompt reads the cached thread, and Slack may not send
    // the events of this turn's own streamed reply in full: re-read it now,
    // while nobody is waiting on it.
    if (!asUserAccount) {
      slack.refreshCachedThread(threadId).catch(() => undefined);
    }
    clearTurn({ threadId: slot, turn: activeTurn });
    // A follow-up that never met a tool result (the turn was already writing
    // its answer) gets a turn of its own, like an interrupt's. Not after a stop.
    const reason = abortReasonOf(controller.signal);
    const unseen = activeTurn.steering.splice(0);
    if (reason === undefined || reason === 'interrupt') {
      activeTurn.pendingMessages.push(...unseen);
      activeTurn.pendingMessages.sort(
        (a, b) => Number(a.message.id) - Number(b.message.id)
      );
    }
    // Wakes, and other people's messages with files: one turn each, after
    // whatever runs below (runTurn queues them behind it).
    const held =
      reason === undefined || reason === 'interrupt'
        ? activeTurn.held.splice(0)
        : [];
    // An interrupt's follow-up reads the whole thread, the deferred message
    // included, so it only runs on its own after a turn that ended by itself.
    const deferred =
      reason === undefined &&
      unseen.length === 0 &&
      activeTurn.pendingMessages.length === 0
        ? activeTurn.deferred
        : undefined;
    if (deferred) {
      runTurn(deferred).catch((error: unknown) => {
        logger.error(
          { err: error, threadId },
          '[agent] failed to run a deferred message'
        );
      });
    }
    // Only an interrupt replays queued messages; a rapid burst is merged into a
    // single follow-up so steering does not drop intermediate corrections.
    const queued =
      reason === 'interrupt' || (reason === undefined && unseen.length > 0)
        ? queuedInput(activeTurn)
        : undefined;
    if (queued) {
      const { input: resume, others } = queued;
      // The follow-up answers the message that interrupted this turn. One that
      // was addressed to kyto and got nothing — not a word, not a skip — is
      // only history to it, and in a busy thread an @mention was dropped for
      // good that way (issue #27). Name it, so the follow-up answers both.
      // An unpinged reply counts once kyto was already working on it (a tool
      // ran): the owner's "PR it into Devansh-awat/kyto" was cut off mid-run by
      // another person's message, and the follow-up never knew it existed.
      // Once tools ran, a line of text was only a status line ("on it").
      const worked = turnTiming.slowestTools.length > 0;
      const addressed =
        !(secret || answeredBy) &&
        (worked ||
          (!moderationReply.trim() && (message.isMention || isDM(threadId))));
      const carried = [
        ...(answeredBy ? [] : unanswered),
        ...(addressed ? [message] : []),
        ...others,
      ]
        .filter(({ id }) => id !== resume.message.id)
        .slice(-MAX_CARRIED_UNANSWERED);
      // #286/#287: an interrupt used to throw the cut turn's work away, and its
      // follow-up redid all of it (a 12-minute review run again, the same repo
      // list fetched three times). Its tool calls and results now go to the
      // follow-up as REAL calls, the way a fallback or a restart carries them.
      // Another person's follow-up never gets what read the asker's private
      // data, and a `!secret` turn carries nothing either way.
      const sameAuthor = resume.message.author.userId === message.author.userId;
      const handOver =
        reason === 'interrupt' && !secret
          ? turnResults.filter(
              (result) => sameAuthor || !isPrivateObservation(result)
            )
          : [];
      runTurn({
        ...resume,
        unanswered: carried,
        ...(handOver.length > 0
          ? {
              priorCheckpoint: {
                at: new Date().toISOString(),
                results: handOver,
                text: '',
              },
            }
          : {}),
      }).catch((error: unknown) => {
        logger.error(
          { err: error, threadId },
          '[agent] failed to run interrupted follow-up turn'
        );
      });
    }
    for (const input of held) {
      runTurn(input).catch((error: unknown) => {
        logger.error(
          { err: error, threadId },
          '[agent] failed to run a held message'
        );
      });
    }
  }

  async function* renderTurn({
    message: turnMessage,
    thread: turnThread,
  }: {
    message: Message;
    thread: ThreadHandle;
  }): AsyncGenerator<string | StreamChunk> {
    // Set per attempt (the watchdog is armed inside the loop below), but the
    // toolset is built ONCE up front — so the tools get a stable indirection
    // that always reaches the currently running attempt's watchdog.
    let extendDeadline: ((extraMs: number) => () => void) | undefined;
    // The model's own "this is beyond me" signal. `upgradeModel` fills `pending`
    // and its call ENDS the attempt (a stop condition, like skip), so the weaker
    // model never carries on after asking to be replaced.
    const escalation: Escalation = {};
    // Built once: the toolset does not depend on the chosen model. Its keys let
    // renderStream hide hallucinated calls to non-existent tools; activeTools
    // drives deferred-tool visibility via prepareStep. Started BEFORE the
    // prompt and the Jev checks, which it needs neither of: connecting a
    // person's MCP servers on a cold listing cache was ~2s of dead time in
    // front of the first model call.
    // `--no-redact` is read off THIS message, never the thread's saved
    // settings, so it lasts one turn.
    const turnFlags = parseFlags(withoutLeadingMentions(rawText(turnMessage)));
    // Shows a harness-written line in the running attempt's stream; unset while
    // nothing is streaming.
    let showLine: ((line: string) => void) | undefined;
    const progress = createProgress({
      asked: () =>
        [
          turnMessage,
          ...activeTurn.heard.filter(
            ({ author }) => author.userId === turnMessage.author.userId
          ),
        ].map(({ text }) => text),
      post: (line) => {
        showLine?.(line);
        return showLine !== undefined;
      },
    });
    const pendingTools = buildTools({
      asUserAccount,
      bot,
      escalation,
      extendAttemptDeadline: (extraMs) =>
        extendDeadline?.(extraMs) ??
        (() => {
          // No attempt is running, so there is no hold to release.
        }),
      getSandboxContext: () => sandboxContext,
      guardCodeTool: codingMonitor.guardTool,
      message: turnMessage,
      onOutputOnly: () => {
        outputOnly = true;
      },
      refuseBorrowed: (call) =>
        refuseBorrowedAccess({ ...call, turn: activeTurn }),
      secret,
      ...(secret ? {} : { takeReminder: progress.takeReminder }),
      messageWaiting: () => activeTurn.steering.length > 0,
      takeSteering: () => takeSteering(activeTurn),
      thread: turnThread,
      trackToolCall: (name) => {
        activeTurn.toolsInFlight += 1;
        const answered =
          name === 'askQuestion' ? progress.waitForPerson() : undefined;
        return () => {
          activeTurn.toolsInFlight -= 1;
          answered?.();
        };
      },
      unredactedEmail:
        turnFlags?.ok === true && turnFlags.flags.noRedact === true,
    });
    // A turn that dies before awaiting the tools must still close them, and a
    // failed build must not surface as an unhandled rejection meanwhile.
    pendingTools.catch(() => undefined);
    closeTools = async () => (await pendingTools).close();
    // Two Jev calls at once, started BEFORE the prompt: is this coding work
    // (then the turn starts on a model that may code), and which deferred tools will it
    // need (lib/ai/tool-preload). They judge the thread as of kyto's last answer
    // plus the new message, so they cost no wait behind the Slack read. What
    // they can miss is a coding ask that only shows in messages posted since
    // kyto last answered; every code tool call is still judged on the full
    // thread (guardTool, after setConversation below).
    const jevStart = Date.now();
    const earlierThread = jevContexts.get(threadId) ?? '';
    codingMonitor.setConversation(earlierThread);
    const codingVerdict = codingMonitor.checkTurn();
    const promptStart = Date.now();
    const {
      compactedTail,
      coveredCount,
      history,
      jevConversation,
      lastRequestTokens,
      tail,
    } = await buildPrompt(turnMessage, {
      codeChannel,
      asUserAccount,
      channelInstructions: hints.channelInstructions,
      customizationPrompt: hints.customization?.prompt,
      memoriesOff: hints.memoryMode === 'off',
      thread: turnThread,
    });
    // The per-turn tail; the replayed thread stays in `history` so it can go
    // out as its own cacheable messages (see buildPrompt).
    let messageText = tail;
    // An unfinished to-do list the last turn here left (lib/todo-list).
    const leftover = asUserAccount ? undefined : leftoverTodos(threadId);
    if (leftover) {
      messageText = `${messageText}\n\n<todo_list>Your unfinished to-do list from your last turn in this thread (still shown in the thread):\n${leftover
        .map((item) => `- [${item.status}] ${item.text}`)
        .join(
          '\n'
        )}\nIf this message is about that work, carry on and call todo with the updated list; if not, leave it.</todo_list>`;
    }
    // The same message, again, after a restart cut the first try short. What
    // was already posted is in the thread above; what was already DONE (a post,
    // a file, a reminder) may not be obvious from it.
    if (unanswered.length > 0) {
      const lines = unanswered.map(
        ({ author, text }) =>
          `- ${nameField({ name: author.fullName ?? author.userName })}: ${clamp(text, UNANSWERED_PREVIEW_LENGTH)}`
      );
      messageText = `${messageText}\n\n<unanswered_earlier>These earlier messages in the thread were addressed to you and have no reply yet:\n${lines.join('\n')}\nDo and answer them in this reply too, unless the thread has already settled them or the person who wrote one called it off.</unanswered_earlier>`;
    }
    if (!resumed && priorCheckpoint?.results.length) {
      messageText = `${messageText}\n\n<interrupted_work>A newer message interrupted your previous turn in this thread before it finished. That turn's tool calls and their full results come right after this message, as real calls: they are done and still valid, and any files they made are still in the sandbox. Reuse them, don't run them again. Answer the newer message AND finish the interrupted work, unless the person who asked for it has called it off.</interrupted_work>`;
    }
    if (resumed) {
      const found = priorCheckpoint?.results.length
        ? 'your tool calls and their full results from before the restart come right after this message, as real calls'
        : 'what your tools found before the restart is in your earlier reasoning';
      messageText = `${messageText}\n\n<resumed_after_restart>kyto restarted while answering this message and is picking it back up. Anything you already posted is in the thread above, and ${found}: continue from there instead of starting over. Don't mention the restart.\n${describePriorEffects(priorEffects)}</resumed_after_restart>`;
    }
    // Tool groups and the reasoning effort, judged on the FULL
    // thread (owner's ask 2026-10-17), so it starts once the thread is read —
    // from the event-fed cache, normally — and is awaited only once the tools
    // are built.
    const pendingPreload: ReturnType<typeof pickPreloadTools> = secret
      ? Promise.resolve({ tools: [] })
      : pickPreloadTools({ conversation: jevConversation, effort: true });
    const conversation = [...history, messageText].join('\n\n');
    givenText = [conversation, ...[systemPrompt({ hints })].flat()].join('\n');
    const promptMs = Date.now() - promptStart;
    codingMonitor.setConversation(conversation);
    if (!secret) {
      jevContexts.delete(threadId);
      // kyto's own reply is left out: what makes a turn coding work is what
      // people ask, and the reply only exists once every attempt has ended.
      jevContexts.set(
        threadId,
        [...history, turnMessage.text].join('\n\n').slice(-JEV_CONTEXT_CHARS)
      );
      // Map order is insertion order, and a touched thread was just re-inserted,
      // so the first key is the one idle longest.
      const idlest = jevContexts.keys().next().value;
      if (jevContexts.size > MAX_JEV_CONTEXTS && idlest !== undefined) {
        jevContexts.delete(idlest);
      }
    }
    // A flagged turn starts on a model that may code (the router reads
    // `codingWork`); only when none is left does the prompt say so.
    if ((await codingVerdict) && !(await canCode())) {
      messageText = `${messageText}\n\n<coding_work>${CODING_UNAVAILABLE_NOTE}</coding_work>`;
    }
    // Seed attached files into the sandbox up front (materializes it only when
    // the message actually carries files — chat-only turns stay sandbox-free).
    const attachments =
      turnMessage.attachments.length > 0
        ? await seedAttachments({ message: turnMessage, sandboxContext })
        : [];
    // Images the user attached, shown to the model's vision on the user turn
    // (not just handed over as file paths). Bounded/filtered in seedAttachments.
    const attachmentImages = attachments
      .filter((entry) => entry.imageBytes !== undefined)
      .map((entry) => ({
        bytes: entry.imageBytes as Uint8Array,
        mediaType: entry.mimeType ?? 'image/png',
        path: entry.name,
      }));
    // A text-only primary 404s on image input. Rather than burn a doomed
    // attempt on every screenshot and fall back, have Gemini DESCRIBE the
    // attached images and feed that text to the primary (the owner's ask, from
    // when the primary was deepseek). The raw bytes are still on disk in the sandbox for a
    // tool to read. Only kicks in for a text-only primary with a Gemini key
    // configured; a successful description replaces the raw images so nothing
    // 404s, and a failed one silently falls back to sending the raw images.
    let visionDescription: string | null = null;
    let modelImages = attachmentImages;
    // The model the router will actually lead with, not always the primary: an
    // own-first key's model, or a pinned one (#371).
    const leadingModel = (
      (routing.ownFirst ? routing.own[0] : undefined) ??
      chosenAttempt ??
      PRIMARY_ATTEMPT
    ).model;
    if (attachmentImages.length > 0 && !modelSupportsVision(leadingModel)) {
      visionDescription = await describeImages({
        images: attachmentImages,
        signal: controller.signal,
      });
      if (visionDescription) {
        modelImages = [];
      }
    }
    // Distinguish a turn that did real work from a truly empty completion. Only
    // a completion that produced NEITHER reply text, NOR a deliberate skip, NOR
    // tool activity that ended on a clean `stop` is treated as unhandled and
    // falls through to another model (see the handled check below).
    let producedText = false;
    let skipped = false;
    // The model that answered with NOTHING (no text, no tool, no skip), if
    // one did. luna does this on pings meant for another bot, where the next
    // model's skip shows the silence was right; when the next model ANSWERS
    // instead, the empty reply was a real miss, and that is logged (#81).
    let emptyFrom: string | undefined;
    // Everything the user has already been shown this turn. A fallback attempt
    // that CONTINUES an interrupted turn is told about it so it picks up instead
    // of repeating itself (renderContinuation).
    // A resumed turn starts from its checkpoint: what it had already said and
    // found carries into the first attempt exactly as a fallback's does.
    let streamedText = priorCheckpoint?.text ?? '';
    // Tool results gathered so far this turn, deduped by tool+input. If a later
    // step truncates and the turn falls back to another model, these are
    // replayed into the fallback prompt so the new model answers from them
    // instead of re-running the same tools.
    const gatheredResults: GatheredResult[] = [
      ...(priorCheckpoint?.results ?? []),
    ];
    turnResults = gatheredResults;
    const gatheredKeys = new Set<string>(
      gatheredResults.map(
        (result) => `${result.toolName}:${stableInput(result.input)}`
      )
    );
    // The last request's size as the provider counted it (input + output), so
    // a fallback carrying those results compacts its first request if needed.
    // It starts as the thread's LAST request on its previous turn: a turn that
    // ended past the limit without a step left to compact in (it answered in
    // one) gets its compaction at step 0 of this one.
    let lastMeasuredSize: number | undefined = lastRequestTokens;
    // Where the turn's work starts after its last saved compaction: the
    // summary covers everything before, so only the rest is stored for later
    // turns (thinking.ts). Reasoning is per attempt, so its index is too.
    let resultsAfterCompaction = 0;
    let savingCompaction: Promise<void> | undefined;
    // The last request an attempt actually sent: a fallback is handed exactly
    // that (owner's call 2026-10-27), not a rebuild from `gatheredResults`,
    // which resurrected everything the failed model's own compaction had
    // already summarized away. A restart has no such request in memory and
    // still resumes from the checkpoint's results.
    let lastSentContext: SentContext | undefined;
    // How many of `gatheredResults` that request already had in it.
    let resultsSent = 0;
    // How many times the CURRENT attempt has been re-run in place because its
    // stream was cut off mid-flight (see truncatedStream below). A dropped
    // connection says nothing about the model, so it must not cost a fallback
    // rung — but a provider that truncates every time has to be routed away from
    // eventually, hence the cap.
    let truncationRetries = 0;
    // The attempt being re-run at low effort because its thinking filled the
    // output cap before any text (see the `length` retry below). Once per turn.
    let lowEffortAttempt: ModelAttempt | undefined;
    let lowEffortRetried = false;
    let ownKeyNoticeSent = false;
    // An earlier turn in this thread escalated, so this one starts there too
    // (see claimStickyUpgrade for the two bounds). `used` is set with it: the
    // turn is already on the strongest rung kyto has, and letting it ask for
    // another upgrade would only burn a second slot to arrive where it is.
    // `--model` / `--reasoning` (lib/agent/model-choice). A picked model wins
    // over a sticky upgrade: the person chose it, the upgrade was the model's
    // own call on an earlier turn.
    const choice = await pendingChoice;
    chosenAttempt =
      choice.model && isSharedModel(choice.model)
        ? MODEL_CHOICES[choice.model]
        : undefined;
    const stickyUpgrade =
      !chosenAttempt && claimStickyUpgrade(threadId)
        ? UPGRADE_ATTEMPTS.find((candidate) => candidate)
        : undefined;
    if (stickyUpgrade) {
      escalation.used = true;
    }
    // Why the NEXT attempt is starting, for its Thinking card. An escalation the
    // model asked for is not kyto recovering from a broken provider, and reading
    // "fallback" for one made a deliberate upgrade look like a failure.
    let nextAttemptLabel: 'fallback' | 'upgraded' | undefined = stickyUpgrade
      ? 'upgraded'
      : undefined;
    const toolsStart = Date.now();
    const built = await pendingTools;
    if (built.mcpStatus) {
      messageText = `${messageText}\n\n${built.mcpStatus}`;
    }
    const toolsWaitMs = Date.now() - toolsStart;
    const preloadStart = Date.now();
    const preload = await pendingPreload;
    // What the turn waited on Jev past the prompt build and the tools.
    const preloadWaitMs = Date.now() - preloadStart;
    // From the Jev calls' start, so it overlaps promptMs.
    const jevMs = Date.now() - jevStart;
    built.preload(preload.tools);
    Object.assign(turnTiming, {
      jevEffort: preload.effort,
      jevMs,
      preloadWaitMs,
      promptMs,
      readsMs: setupReadMs,
      toolsWaitMs,
    });
    // Nothing has posted yet, so the status is still first on screen.
    const statusStart = Date.now();
    await Promise.all([thinkingShown, channelIndexReady]);
    logger.info(
      {
        jevMs,
        preloadWaitMs,
        promptMs,
        readsMs: setupReadMs,
        statusWaitMs: Date.now() - statusStart,
        threadId,
        toolsWaitMs,
      },
      '[agent] setup phases'
    );
    // Always at hand in a native code channel: its tabs and context bar are
    // much of the point of working there, so not left to Jev noticing.
    if (isNativeCodeChannel(decodeThreadId(threadId).channel)) {
      built.preload([
        'listCodeChannelViews',
        'readCodeChannelCanvas',
        'removeCodeChannelView',
        'renameCodeChannel',
        'archiveCodeChannel',
        'setCodeChannelHtmlTab',
        'setCodeChannelDiffTab',
        'setCodeChannelCanvasTab',
        'setCodeChannelBlockKitTab',
        'setCodeChannelPullRequestTab',
        'setCodeChannelContextBar',
        'setCodeChannelCommands',
      ]);
    }
    const knownTools = new Set(Object.keys(built.tools));

    // Which model runs next and what failed so far (lib/agent/attempt-router).
    // It starts past whatever earlier turns found dead (lib/agent/fallback-
    // cache): a spent Hack Club cap or a vanished model fails every turn the
    // same way, and re-discovering it cost each message a doomed request.
    const cached = cachedDeadness();
    const lead = stickyUpgrade ?? chosenAttempt;
    const router = createAttemptRouter({
      cached,
      codingWork: () => codingMonitor.codingWork,
      coolingOwn: coolingOwnKeys({ userId: message.author.userId }),
      fallback: LEADERBOARD_FALLBACK,
      gateway: gatewayAttempt,
      hackclubProvider: HACKCLUB_PROVIDER,
      ownFallback: catalogAttempt(GLM_FLASH_MODEL),
      primary: PRIMARY_ATTEMPT,
      lead: lead === PRIMARY_ATTEMPT ? undefined : lead,
      routing,
    });
    attemptRouter = router;
    let attempt = router.next();
    // The cache must never be what leaves a turn with nothing to try: if every
    // rung is remembered dead, forget it all and walk from the top as before.
    if (!attempt && (cached.rungs.length > 0 || cached.providers.length > 0)) {
      clearFallbackCache();
      router.resetCachedDeadness();
      attempt = router.next();
    }
    logger.info(
      {
        cachedDead:
          cached.rungs.length > 0 || cached.providers.length > 0
            ? cached
            : undefined,
        model: attempt?.model,
        provider: attempt?.provider,
        threadId,
      },
      '[agent] routed turn'
    );
    // The prompt for the NEXT attempt: the user's message, plus (on a fallback)
    // the tool results already gathered, plus (when the turn was cut off after
    // it had started talking) what the user has already been shown.
    const attemptPrompt = ({
      afterCompaction = false,
      isFallback,
      model,
      mayCode,
    }: {
      /** Without what a compaction's summary covers (see compactedTail). */
      afterCompaction?: boolean;
      isFallback: boolean;
      model: string;
      mayCode: boolean;
    }): string => {
      // Asked "what model are you?", kyto answered from its training instead.
      const blocks = [
        // Everything after the tail was appended to it.
        afterCompaction
          ? `${compactedTail}${messageText.slice(tail.length)}`
          : messageText,
        `This reply is being written by the model \`${model}\`; asked which model you are, that's the answer.`,
        codingLine({ mayCode, unchecked: codingMonitor.unchecked }),
      ];
      if (visionDescription) {
        blocks.push(
          `The user attached image(s). A vision model looked at them and described them for you (you cannot see the raw pixels this turn):\n<attached_image_description>\n${visionDescription}\n</attached_image_description>`
        );
      }
      if (isFallback && gatheredResults.length > 0) {
        blocks.push(
          attempts.length > 0
            ? 'An earlier model started this turn and was cut off. This conversation is exactly what it was working from: its tool calls and results (or a summary of them) are here. Carry on from where it stopped, and do not re-run what it already ran.'
            : 'You started this turn before kyto restarted. Your tool calls and their results come right after this message: carry on from them, and do not re-run them.'
        );
      }
      if (isFallback && streamedText.trim().length > 0) {
        blocks.push(renderContinuation(streamedText));
      }
      return promptWithAttachments({
        attachments,
        text: blocks.join('\n\n'),
      });
    };

    // One model's go at the turn: its own flags, timers and callbacks, so
    // nothing of a dead attempt is shared with the one after it.
    const runAttempt = async function* (
      currentAttempt: ModelAttempt
    ): AsyncGenerator<
      string | StreamChunk,
      { handled: true } | { handled: false; next: ModelAttempt }
    > {
      // Card id per attempt. `truncationRetries` is part of it because a retried
      // attempt does not push onto `attempts` — without it the retry would try to
      // re-open a card it had already completed.
      const modelTaskId = `model-${attempts.length}-${truncationRetries}${currentAttempt === lowEffortAttempt ? '-low' : ''}`;
      const attemptLabel = nextAttemptLabel;
      nextAttemptLabel = undefined;
      // The same model on another key (Hack Club's run failed, the gateway
      // picks it up) is not a fallback to the person: same model, same answer
      // quality, so the card says nothing about it (owner's call 2026-12-15).
      const previousAttempt = attempts.at(-1)?.attempt;
      const isRetry =
        previousAttempt !== undefined &&
        previousAttempt.model !== currentAttempt.model;
      const modelTaskTitle = labelledThinking({
        isRetry,
        label: attemptLabel,
        // Only looked up once something failed: the first attempt never waits.
        outage: isRetry ? await hackclubOutage() : undefined,
      });
      // Filled by streamAttempt's fetch with the resolved slug. The guard
      // completes the model task EXACTLY once (post-stream success or catch).
      const holder: ResolvedModelHolder = {};
      let modelTaskDone = false;
      const completeModelTask = (
        /** A new model line, e.g. why the attempt failed. */
        details?: string
      ): StreamChunk | undefined => {
        if (modelTaskDone) {
          return;
        }
        modelTaskDone = true;
        cards.finish(modelTaskId);
        // The model name is already shown as the in_progress `details` (below);
        // Slack keeps that line, so DON'T also send it as `output` here or the
        // card renders the model twice. Just mark the task complete.
        return {
          ...(details ? { details } : {}),
          id: modelTaskId,
          status: 'complete',
          title: modelTaskTitle,
          type: 'task_update',
        };
      };
      // Per-attempt STALL watchdog: it fires only after ATTEMPT_TIMEOUT_MS of no
      // progress, aborting just THIS attempt so the catch below can recover
      // instead of the turn hanging forever. It is re-armed on every sign of
      // progress — a streamed text delta, a tool call, a tool result (see the
      // armWatchdog calls in the stream callbacks) — so a long-but-working turn
      // (e.g. a benchmark making a tool call every ~20s for 15 min) is NOT killed;
      // only a genuine stall is. (It used to be a fixed cap from attempt start,
      // which killed progressing long tasks and surfaced as "kyto hit an error
      // after it had already started responding".) Deliberately NOT reset by
      // reasoning tokens alone: a model that only "thinks" for the whole window
      // without acting is stuck and should trip. Kept separate from `controller`
      // so a timeout is NOT mistaken for a user interrupt; the combined signal
      // also reaches tool execution. The `wait` tool pushes the deadline out for
      // the length of a deliberate pause (up to 45 minutes) on top of this.
      const attemptAbort = new AbortController();
      let attemptTimer: ReturnType<typeof setTimeout> | undefined;
      // An extension is a HOLD the re-arms below cannot shorten. It used to be
      // a one-off re-arm, so a parallel tool's result put the watchdog back to
      // 5 minutes while an 18-minute coding-agent run was still going — the turn
      // was aborted under it and ended silently.
      const deadlineHolds = new Set<{ until: number }>();
      const armWatchdog = (ms: number) => {
        clearTimeout(attemptTimer);
        let delay = ms;
        for (const hold of deadlineHolds) {
          delay = Math.max(delay, hold.until - Date.now());
        }
        attemptTimer = setTimeout(() => {
          attemptAbort.abort(new AttemptTimeoutError(delay));
        }, delay);
      };
      armWatchdog(ATTEMPT_TIMEOUT_MS);
      // Grant the full idle budget on TOP of the pause, so the model still has
      // its normal working window once the wait is over. The returned release
      // lets a tool that finishes early drop its hold.
      extendDeadline = (extraMs) => {
        const hold = { until: Date.now() + ATTEMPT_TIMEOUT_MS + extraMs };
        deadlineHolds.add(hold);
        armWatchdog(ATTEMPT_TIMEOUT_MS);
        return () => {
          deadlineHolds.delete(hold);
        };
      };
      // Per-ATTEMPT outcome (the turn-level flags above persist across attempts).
      // A continuation attempt inherits `producedText` from the interrupted one,
      // so "did THIS model answer?" has to be tracked separately or the fallback
      // would count its predecessor's text as its own and return silently.
      let attemptText = false;
      let attemptToolActivity = false;
      // Whether the attempt's latest output was reply text rather than a tool
      // call: an output cap that falls after a narration line ("I'll rebuild the
      // canvas…") ate the tool call, not the reply.
      let lastOutputWasText = false;
      // The attempt's last act was posting a file (a chart, an image) with no
      // text after it: #142's chart went out with nothing saying what it
      // showed or how far its numbers reach.
      let endedOnUpload = false;
      let attemptFinishReason: string | undefined;
      let attemptStreamError: StreamError | undefined;
      // The model wrote a tool call into its reply text instead of calling it.
      let attemptLeakedMarkup = false;
      let attemptUnfinishedCalls = 0;
      // Trips if THIS model stops answering and starts looping (see degenerate.ts).
      const repetition = createRepetitionGuard();
      let degenerated = false;
      // This attempt's reasoning. Per-attempt, so a model that failed or spiralled
      // takes its thinking down with it — only the attempt that ANSWERS gets to
      // leave its train of thought behind for the next turn (see thinking.ts).
      const attemptThinking: string[] = [];
      let thinkingAfterCompaction = 0;
      // Exactly what THIS attempt wrote as reply text, so a reply that turns out
      // to be nothing but a bare `skip` can be recognised and dropped once the
      // stream ends (see isBareSkipText). Kept whole rather than capped: it is
      // only read when it is short enough to be a bare token.
      let attemptRawText = '';
      // A turn resumed from a checkpoint continues like a fallback does.
      const isFallback =
        attempts.length > 0 || Boolean(priorCheckpoint?.results.length);
      // Hack Club's terms forbid coding-agent work on its shared key; every
      // other model codes directly (lib/anti-coding).
      const mayCode = currentAttempt.provider !== HACKCLUB_PROVIDER;
      const attemptTools = built.activeTools;
      // The card's model line; the catch adds why the attempt ended to it.
      let modelDetails = currentAttempt.model;
      // The model calls get a plain signal of their own, wired to the turn's and
      // disconnected when the attempt ends. The AI SDK hangs two listeners per step
      // on the signal it is given and never removes them, and in Bun a signal
      // made by AbortSignal.any stays alive, listeners and all, for as long as
      // one of its sources can still fire. So once anything kept the turn's
      // controller reachable, every attempt's whole run (toolset, messages,
      // steps) stayed in memory: 3.4M Functions and a 1.1 GB heap after one
      // busy morning on 2026-11-18.
      let progressTimer: ReturnType<typeof setInterval> | undefined;
      let ended = false;
      const turnSignal = AbortSignal.any([
        controller.signal,
        attemptAbort.signal,
      ]);
      const sdkAbort = new AbortController();
      const forwardAbort = () => sdkAbort.abort(turnSignal.reason);
      if (turnSignal.aborted) {
        forwardAbort();
      } else {
        turnSignal.addEventListener('abort', forwardAbort, { once: true });
      }
      try {
        activeAttempt = currentAttempt;
        reply ??= createReply({
          allowBroadcast: isOwner,
          fromUserAccount: asUserAccount,
          threadId,
        });
        turnTiming.setupMs ??= Date.now() - turnStart;
        logger.info(
          {
            attempt: attemptLog(currentAttempt),
            continuing: isFallback && streamedText.length > 0,
            index: attempts.length,
            // Time spent before the model was asked anything: prompt, preload,
            // anti-coding, toolset (MCP listings) — and, from the 2nd attempt,
            // every earlier attempt too.
            sinceTurnStartMs: Date.now() - turnStart,
            threadId,
          },
          '[agent] attempt started'
        );
        // Surface the model in the thinking section: `in_progress` while this
        // attempt runs (showing the model it's about to run), completed exactly
        // once with the slug it actually resolved to. Yielded once in_progress
        // and once complete, so `details` never stacks.
        // The effort is decided here rather than inside the request so the
        // card can say which one this attempt runs on — and whether it was the
        // random draw (the effort experiment) or the thread's `--reasoning`.
        let effort: { by: EffortSource; effort: string } | undefined;
        const cappedKey = `${threadId}|${attemptKey(currentAttempt)}`;
        const cappedUntil = thinkingCapped.get(cappedKey) ?? 0;
        if (cappedUntil <= Date.now()) {
          thinkingCapped.delete(cappedKey);
        }
        if (currentAttempt === lowEffortAttempt) {
          effort = { by: 'retry', effort: 'low' };
        } else if (cappedUntil > Date.now() && !choice.effort) {
          effort = { by: 'retry', effort: 'low' };
          // Already as low as the retry would go.
          lowEffortRetried = true;
        } else if (
          currentAttempt.byokProvider !== undefined &&
          !currentAttempt.reasoningEffort
        ) {
          // A key whose owner picked no effort gets what Jev picks for the
          // turn (owner's call 2026-11-11, #73) instead of a flat medium. A
          // `--reasoning` flag wins; the request tuner only sends it to
          // endpoints that take one.
          const byokEffort = choice.effort ?? preload.effort?.effort;
          if (byokEffort) {
            effort = {
              by: choice.effort ? 'flag' : 'jev',
              effort: byokEffort,
            };
          }
        } else if (
          currentAttempt.provider === HACKCLUB_PROVIDER ||
          // The gateway runs the SAME model, so it takes the same pick. Left
          // out, every gateway turn (each coding turn, every turn while Hack
          // Club is down) ignored Jev and `--reasoning`, ran the request
          // default, and its card named no effort at all.
          currentAttempt.provider === VERCEL_PROVIDER
        ) {
          // `high` once ran at medium on haiku: its thinking filled the 8000
          // output tokens. A `high` attempt now gets a bigger cap
          // (HIGH_EFFORT_MAX_OUTPUT_TOKENS), so the choice stands.
          // Jev's pick (owner's call 2026-10-17); the draw only when Jev
          // gave none, and every other model's medium.
          const jevEffort =
            currentAttempt.model === PRIMARY_MODEL ||
            currentAttempt.model === MERCURY_MODEL
              ? preload.effort?.effort
              : undefined;
          if (choice.effort) {
            effort = { by: 'flag', effort: choice.effort };
          } else if (jevEffort) {
            effort = { by: 'jev', effort: jevEffort };
          } else {
            const drawn = pickReasoningEffort({ attempt: currentAttempt });
            effort = {
              by: drawn.random ? 'random' : 'default',
              effort: drawn.effort,
            };
          }
        }
        // The card and the logs name an effort only when this attempt's request
        // actually carries one: an older OpenAI model, an Anthropic key or any
        // key whose API takes none sends nothing (owner's call 2026-11-11).
        if (
          effort &&
          currentAttempt.byokProvider !== undefined &&
          !byokEffortFormat(currentAttempt)
        ) {
          effort = undefined;
        }
        // Who picked the effort (Jev, the draw) stays in the logs, off the card
        // (owner's call 2026-10-20).
        modelDetails = effort
          ? `${currentAttempt.model} · ${effort.effort} reasoning`
          : currentAttempt.model;
        cards.track({ id: modelTaskId, title: modelTaskTitle });
        yield {
          details: modelDetails,
          id: modelTaskId,
          status: 'in_progress',
          title: modelTaskTitle,
          type: 'task_update',
        };
        const attemptStart = Date.now();
        const thinkingProgress = createSideChunks<string | StreamChunk>();
        // Never on a `!secret` turn: its request must reach no other model.
        if (!secret) {
          showLine = (line) =>
            thinkingProgress.push({ text: line, type: 'markdown_text' });
          progressTimer = setInterval(() => {
            progress.tick().catch((error: unknown) => {
              logger.warn({ err: error, threadId }, '[progress] update failed');
            });
          }, PROGRESS_TICK_MS);
        }
        let thoughtChars = 0;
        let progressAt = attemptStart;
        const compaction = createCompactionReporter({
          budget: cards,
          context: { attempt: attemptLog(currentAttempt), threadId },
        });
        // What the earlier attempt already did: its last request as sent,
        // else (a restart) its tool calls rebuilt from the checkpoint.
        let carried: Partial<Parameters<typeof streamAttempt>[0]> = {};
        if (
          isFallback &&
          lastSentContext &&
          !(
            currentAttempt.provider === GEMINI_PROVIDER &&
            sentTokens(lastSentContext) > GEMINI_INPUT_TPM
          )
        ) {
          // Calls that finished in the step that was then cut off: they were
          // never sent, and used to be run again (#339).
          const unsent = carriedMessages({
            idPrefix: `carried-${attempts.length}`,
            results: unsentResults({
              results: gatheredResults,
              sent: lastSentContext.messages,
              since: resultsSent,
            }),
            toolNames: new Set(Object.keys(built.tools)),
          });
          carried = {
            resumeFrom: {
              ...lastSentContext,
              messages: [...lastSentContext.messages, ...unsent],
            },
          };
        } else if (isFallback) {
          carried = {
            continueFrom: carriedMessages({
              results: gatheredResults,
              toolNames: new Set(Object.keys(built.tools)),
            }),
            priorInputTokens: lastMeasuredSize,
          };
        } else if (lastRequestTokens) {
          // A fresh start: the prompt is about where the thread's last
          // request ended, so past the limit it compacts at step 0.
          carried = { priorInputTokens: lastRequestTokens };
        }
        const result = streamAttempt({
          abortSignal: sdkAbort.signal,
          activeTools: attemptTools,
          attempt: currentAttempt,
          holder,
          // Errors the SDK swallows into the stream would otherwise be dumped
          // raw to stderr by its default console.error handler, unattributed.
          getFreshImages: built.drainImages,
          history,
          images: modelImages,
          reasoningEffort: effort?.effort,
          retryAfterCap: effort?.by === 'retry',
          // An image the SDK's schema would reject is dropped rather than
          // allowed to invalidate the whole prompt. Log it: silently ignoring
          // someone's screenshot is confusing enough to be worth a line.
          onCompaction: (event) => {
            compaction.onCompaction(event);
            // The summary covers the thread and all the work so far: it is
            // the thread's from now on (compaction.ts). Never a `!secret`
            // turn's, which must leave nothing kyto can read back.
            if (event.phase === 'done' && event.summary && !secret) {
              if (!ended) {
                resultsAfterCompaction = gatheredResults.length;
                thinkingAfterCompaction = attemptThinking.length;
              }
              const previous = savingCompaction ?? Promise.resolve();
              const { summary } = event;
              savingCompaction = previous.then(() =>
                saveCompaction({
                  coveredCount,
                  summary,
                  threadId,
                  throughMessageId: message.id,
                })
              );
            }
          },
          onDroppedImages: (dropped) => {
            logger.warn(
              {
                attempt: attemptLog(currentAttempt),
                images: dropped.map((image) => ({
                  bytes: typeof image?.bytes,
                  mediaType: image?.mediaType,
                  path: image?.path,
                })),
                threadId,
              },
              '[agent] dropped unusable image(s) from the prompt'
            );
          },
          onError: (error) => {
            logger.error(
              {
                attempt: attemptLog(currentAttempt),
                err: errorMessage(error),
                status: errorStatus(error),
                threadId,
              },
              '[agent] provider error inside attempt stream'
            );
          },
          // Prompt caching is a prefix match, so a step whose prompt is not a
          // pure APPEND of the previous step's re-bills everything after the
          // divergence at full price. Nothing else surfaces that — the turn
          // succeeds either way and only the invoice differs — so log where it
          // broke, and what share of the request could still be cached.
          onFirstRequest: (units) => {
            const previous = turnPrefixes.get(threadId);
            turnPrefixes.delete(threadId);
            turnPrefixes.set(threadId, {
              at: Date.now(),
              effort: effort?.effort,
              model: currentAttempt.model,
              units,
            });
            const idlest = turnPrefixes.keys().next().value;
            if (turnPrefixes.size > MAX_TURN_PREFIXES && idlest !== undefined) {
              turnPrefixes.delete(idlest);
            }
            if (!previous) {
              return;
            }
            const divergence = comparePrefix(previous.units, units);
            if (!divergence) {
              return;
            }
            logger.info(
              {
                divergedAt: divergence.label,
                effortChanged: previous.effort !== effort?.effort,
                // The previous first request ended in its per-turn tail, so a
                // healthy turn diverges exactly there and no earlier.
                healthy: divergence.index >= previous.units.length - 1,
                index: divergence.index,
                minutesSince: Math.round((Date.now() - previous.at) / 60_000),
                modelChanged: previous.model !== currentAttempt.model,
                previousUnits: previous.units.length,
                stableChars: divergence.stableChars,
                threadId,
                totalChars: divergence.totalChars,
              },
              '[agent] cross-turn prefix'
            );
          },
          onCachePrefix: (divergence) => {
            if (divergence.appendOnly) {
              return;
            }
            logger.warn(
              {
                attempt: attemptLog(currentAttempt),
                cacheable: `${Math.round(
                  (divergence.stableChars /
                    Math.max(divergence.totalChars, 1)) *
                    100
                )}%`,
                divergedAt: divergence.label,
                index: divergence.index,
                stableChars: divergence.stableChars,
                threadId,
                totalChars: divergence.totalChars,
              },
              '[agent] prompt prefix changed mid-turn; cache lost from here'
            );
          },
          // A replayed gateway failure is invisible otherwise — the turn just
          // takes longer. Logged so a proxy sliding from flaky to dead is
          // readable in the journal before it starts costing fallbacks.
          onGatewayRetry: ({ delayMs, rateLimited, retry, status }) => {
            // On the card too, or a 15s retry reads as kyto hanging.
            thinkingProgress.push({
              details: `${modelDetails} · ${rateLimited ? 'rate limited' : `gateway error ${status}`}, retrying (${retry})`,
              id: modelTaskId,
              status: 'in_progress',
              title: modelTaskTitle,
              type: 'task_update',
            });
            logger.warn(
              {
                attempt: attemptLog(currentAttempt),
                delayMs,
                rateLimited,
                retry,
                status,
                threadId,
              },
              '[agent] gateway failure, retrying the same request'
            );
          },
          compactedPrompt: attemptPrompt({
            afterCompaction: true,
            isFallback,
            model: currentAttempt.model,
            mayCode,
          }),
          prompt: attemptPrompt({
            isFallback,
            model: currentAttempt.model,
            mayCode,
          }),
          onSentContext: (context) => {
            // An attempt cut off while its history was being compacted gets
            // here late: the next model's own record must not be replaced, or
            // results nobody was sent count as sent.
            if (ended || sdkAbort.signal.aborted) {
              return;
            }
            lastSentContext = context;
            resultsSent = gatheredResults.length;
            if (
              leavingHackclub &&
              currentAttempt.provider === HACKCLUB_PROVIDER
            ) {
              leavingHackclub = false;
              attemptAbort.abort(new SwitchToCodingModelError());
            }
          },
          ...carried,
          system: systemPrompt({ hints }),
          toolOrder: built.toolOrder,
          tools: built.tools,
        });
        for await (const chunk of thinkingProgress.merge(
          compaction.merge(
            renderStream({
              budget: cards,
              context: {
                ...attemptLog(currentAttempt),
                threadId,
              },
              // Reply text is yielded as strings (the message body) so streamSegmented
              // can split the plan on text→tool boundaries; onTextDelta only tracks
              // flags now — the actual posting happens in streamSegmented.
              emitText: true,
              secret,
              knownTools,
              onSkip: () => {
                // A skip is a deliberate, successful "no reply".
                skipped = true;
              },
              onTally: (tally) => {
                recordTiming(tally);
                attemptLeakedMarkup = tally.leakedToolMarkup;
                attemptUnfinishedCalls = tally.unfinishedToolCalls;
              },
              onTextDelta: (text) => {
                producedText = true;
                attemptText = true;
                errorStage = 'after_text';
                attemptRawText += text;
                lastOutputWasText = true;
                endedOnUpload = false;
                moderationReply += text;
                streamedText = appendStreamedText(streamedText, text);
                // Progress: reset the stall watchdog (see armWatchdog).
                armWatchdog(ATTEMPT_TIMEOUT_MS);
              },
              onReasoning: (text) => {
                attemptThinking.push(text);
                thoughtChars += text.length;
                const now = Date.now();
                if (
                  attemptText ||
                  attemptToolActivity ||
                  now - progressAt < THINKING_PROGRESS_MS
                ) {
                  return;
                }
                progressAt = now;
                thinkingProgress.push({
                  details: `${modelDetails} · still thinking, ${Math.round((now - attemptStart) / 1000)}s and ${(thoughtChars / 1000).toFixed(1)}k characters so far`,
                  id: modelTaskId,
                  status: 'in_progress',
                  title: modelTaskTitle,
                  type: 'task_update',
                });
              },
              onToolActivity: (toolName) => {
                attemptToolActivity = true;
                // A skip says nothing: its Thinking card is still deleted.
                if (toolName !== 'skip') {
                  outputSeen = true;
                }
                lastOutputWasText = false;
                armWatchdog(ATTEMPT_TIMEOUT_MS);
              },
              onToolInputStart: () => {
                lastOutputWasText = false;
              },
              onToolResult: (info) => {
                armWatchdog(ATTEMPT_TIMEOUT_MS);
                lastOutputWasText = false;
                endedOnUpload = UPLOAD_TOOLS.has(info.toolName);
                codingMonitor.recordResult(info);
                const key = `${info.toolName}:${stableInput(info.input)}`;
                if (gatheredKeys.has(key)) {
                  return;
                }
                gatheredKeys.add(key);
                gatheredResults.push(info);
                if (!secret) {
                  checkpointTurn({
                    results: gatheredResults,
                    text: streamedText,
                    threadId,
                  });
                }
                moderationTools.push({
                  source: 'tool result',
                  text:
                    typeof info.output === 'string'
                      ? info.output
                      : (JSON.stringify(info.output) ?? ''),
                });
              },
              onFinish: (reason) => {
                attemptFinishReason = reason;
              },
              onStepUsage: ({ inputTokens, outputTokens }) => {
                if (inputTokens !== undefined) {
                  lastMeasuredSize = inputTokens + (outputTokens ?? 0);
                }
              },
              onError: (info) => {
                attemptStreamError ??= info;
                // A HackClub daily-spend-limit 429 dooms every HackClub rung.
                if (
                  currentAttempt.provider === HACKCLUB_PROVIDER &&
                  SPEND_LIMIT_PATTERN.test(info.message)
                ) {
                  router.markSpendLimit(info.message);
                }
              },
              stream: result.fullStream,
            })
          )
        )) {
          if (typeof chunk === 'string') {
            // The model has stopped answering and started looping. Cut it off
            // here, BEFORE this chunk is yielded on to streamSegmented — that is
            // what keeps the loop out of the thread — and abort the attempt so
            // the turn is handed to a different model instead of shipping
            // "@devansh" three hundred times to a public channel.
            if (repetition.push(chunk)) {
              degenerated = true;
              attemptAbort.abort(
                new DegenerateOutputError(currentAttempt.model)
              );
              break;
            }
            // First VISIBLE reply text of this attempt: complete its Thinking
            // card NOW, in the current plan block, before streamSegmented splits
            // off a new block for any tools that run after the text. Otherwise
            // the model card would try to complete in a later block where its id
            // doesn't exist and the plan would show a perpetually spinning
            // Thinking. Whitespace-only fragments don't count (see isVisibleText).
            if (isVisibleText(chunk)) {
              progress.spoke();
              const done = completeModelTask();
              if (done) {
                yield done;
              }
            }
          } else {
            if (errorStage === 'before_output') {
              errorStage = 'after_progress';
            }
            if (
              chunk.type === 'task_update' &&
              chunk.status === 'in_progress' &&
              !chunk.title.startsWith('Thinking')
            ) {
              progress.step(chunk.title);
            }
          }
          yield chunk;
        }
        // The stream it would be shown in is over.
        showLine = undefined;

        // The attempt ran right up to the agentic-step ceiling with a tool call
        // still pending — the job was cut off mid-work, not finished. This is one
        // of the "kyto stopped in the middle" shapes, so name it explicitly in
        // the journal instead of leaving a bare `tool-calls` finish reason that
        // reads like a normal step boundary. (Raise AGENT_MAX_STEPS if genuine
        // work keeps hitting it.)
        if (
          (holder.calls ?? 0) >= MAX_STEPS &&
          attemptFinishReason === 'tool-calls'
        ) {
          logger.warn(
            {
              attempt: attemptLog(currentAttempt),
              maxSteps: MAX_STEPS,
              steps: holder.calls,
              threadId,
            },
            '[agent] attempt hit the step ceiling with work still pending'
          );
        }

        if (degenerated) {
          // Drop whatever the loop already pushed into the reply buffer but that
          // Slack has not seen yet, and scrub it out of the text a continuation
          // attempt is shown — the next model must not read the loop as context.
          reply?.drop();
          streamedText = stripRepeatedLines(streamedText);
          throw new DegenerateOutputError(currentAttempt.model);
        }

        // The model wrote the word `skip` instead of calling the tool, and that
        // word is the entire reply. Honour what it meant: drop the buffered text
        // before Slack ever sees it (nothing is posted until flush, so the bare
        // token is still in the buffer here) and record a deliberate skip, which
        // keeps the turn "handled" AND suppresses the usage footer that used to
        // follow the stray `skip` message.
        if (
          attemptText &&
          isBareSkipText(attemptRawText, { usedTools: attemptToolActivity }) &&
          reply?.dropTail(attemptRawText)
        ) {
          streamedText = streamedText.slice(
            0,
            Math.max(0, streamedText.length - attemptRawText.length)
          );
          attemptText = false;
          producedText = streamedText.trim().length > 0;
          errorStage = producedText ? errorStage : 'after_progress';
          skipped = true;
          logger.info(
            { attempt: attemptLog(currentAttempt), threadId },
            '[agent] model wrote a bare "skip" instead of calling the tool; treating it as a skip'
          );
        }

        {
          const done = completeModelTask();
          if (done) {
            yield done;
          }
        }

        // The provider died PART WAY THROUGH this attempt. The SDK does not
        // throw for that: a step whose request fails (429, 5xx, dropped
        // connection) after its internal retries becomes an `error` part and the
        // stream just ends. If the model was still mid-task — it never finished
        // on a clean `stop` — then whatever it had already said is a half-finished
        // thought, and the old code called the turn "handled" and went quiet:
        // exactly the "kyto stopped in the middle" report. Raise it so the
        // fallback chain CONTINUES the turn on the next model.
        // The watchdog's abort does not throw either: the stream just ends. A
        // turn that had already said "On it" then counted as handled and went
        // silent mid-task. Raise the timeout so it continues on the next model.
        // Same for the anti-coding switch: its abort ended the stream quietly
        // too, so a turn flagged mid-task ended on its "let me probe…" line
        // instead of moving to the model that may code (#369).
        if (
          attemptAbort.signal.reason instanceof AttemptTimeoutError ||
          attemptAbort.signal.reason instanceof SwitchToCodingModelError
        ) {
          throw attemptAbort.signal.reason;
        }

        // Nor does the TURN's abort (`!stop`, a message interrupting it, a
        // redeploy's SIGTERM). Whatever status line had streamed then made the
        // attempt "handled": the turn logged complete, with a footer, while a
        // `wait` it had called was still pending (issues #25, #31).
        if (controller.signal.aborted) {
          throw controller.signal.reason;
        }

        // The model wrote its tool call as TEXT (GLM's `<tool_call>…<arg_key>`,
        // a garbled `<跂/bash>`): the stream filter kept the markup out of the
        // reply, but the call never ran, and the narration before it counted as
        // a reply, so the turn ended mid-task with the edit unmade and the
        // person typing "continue" (#363, four times in one thread). The next
        // model carries on from what was last sent, results included.
        if (attemptLeakedMarkup && !skipped) {
          logger.warn(
            { attempt: attemptLog(currentAttempt), threadId },
            '[agent] model wrote a tool call as text; continuing on the next model'
          );
          throw new StreamInterruptedError(
            `Model ${currentAttempt.model} wrote a tool call as text instead of calling it, so the call never ran`
          );
        }

        // Tool calls still running when the stream ended: the provider cut the
        // step, so their work never happened, yet any narration streamed
        // before them made the attempt "handled" and the turn ended with six
        // edits unmade (#361). The next model carries on from what was sent.
        if (attemptUnfinishedCalls > 0 && !skipped) {
          logger.warn(
            {
              attempt: attemptLog(currentAttempt),
              threadId,
              unfinished: attemptUnfinishedCalls,
            },
            '[agent] stream ended with tool calls still running; continuing on the next model'
          );
          throw new StreamInterruptedError(
            `Model ${currentAttempt.model}'s stream ended while ${attemptUnfinishedCalls} tool call(s) were still running, so their work never landed`
          );
        }

        if (attemptStreamError && attemptFinishReason !== 'stop') {
          throw new StreamInterruptedError(
            `Model ${currentAttempt.model} died mid-task (${attemptStreamError.status ?? 'stream error'}): ${attemptStreamError.message}`,
            { cause: attemptStreamError.error }
          );
        }

        // The provider CLOSED the SSE connection without ever sending a
        // `finish_reason`, and without an error part either. The SDK's
        // openai-compatible mapper leaves its default in place for that, so the
        // attempt reports `other` — a finish reason no healthy completion ever
        // produces (a real one is stop/length/tool_calls/content_filter).
        // Measured on Zen: a long reply or a long reasoning block gets cut at
        // ~100-220KB of stream with no trailing chunk and no `[DONE]`, ~35-45s
        // in, on maybe a third of long turns. Nothing was wrong with the model —
        // the transport dropped — so this must NOT cost a fallback rung: that is
        // what sent live turns from a free unlimited primary onto the Gemini key,
        // which then 429'd on its own quota.
        const truncatedStream =
          attemptFinishReason === 'other' && !attemptStreamError;

        // The model asked to be replaced by a stronger one. Route the turn onto
        // the escalation rung rather than letting the "ran tools, wrote nothing"
        // path treat it as a failure to recover from — the attempt did exactly
        // what it was supposed to. Recorded in `attempts` so the next one is
        // treated as a fallback: that is what replays the gathered tool results
        // (renderCarryover) and anything already streamed (renderContinuation),
        // so the stronger model picks up the work instead of restarting it.
        if (escalation.pending && !escalation.used) {
          const { reason } = escalation.pending;
          escalation.pending = undefined;
          escalation.used = true;
          const target = UPGRADE_ATTEMPTS.find(
            (candidate) => !router.hasFailed(candidate)
          );
          if (target) {
            const done = completeModelTask();
            if (done) {
              yield done;
            }
            nextAttemptLabel = 'upgraded';
            // Carry the escalation into the thread's LATER turns too: the reason
            // the model asked for a better one is the task, and the task usually
            // survives the next message.
            rememberUpgrade(threadId);
            logger.info(
              {
                attempt: attemptLog(currentAttempt),
                reason,
                threadId,
                to: target.model,
              },
              '[agent] upgrading the turn to a stronger model'
            );
            attempts.push({
              attempt: currentAttempt,
              error: new Error(`Escalated to a stronger model: ${reason}`),
            });
            router.markFailed(currentAttempt);
            return { handled: false, next: target };
          }
          logger.warn(
            { reason, threadId },
            '[agent] upgrade requested but no escalation rung is available'
          );
        }

        // A model that ran tools and then ended WITHOUT writing a reply leaves
        // the user staring at tool cards and nothing else — the other half of the
        // "stops in the middle" bug. Treating it as handled means silence;
        // treating it as a failure re-runs the whole turn on another model and
        // could repeat a side effect. So ask THIS model, once, to continue and
        // finish the job — with its tools still available so it can complete
        // whatever work it had left instead of only describing half-done
        // results. The prompt explicitly tells it not to repeat a side effect
        // that already happened.
        //
        // This fires on ANY finish reason, not just a clean `stop`. The turns
        // that actually went silent ended on `length` (the reply was cut off
        // mid-tool-call by MAX_OUTPUT_TOKENS) or `tool-calls` (the MAX_STEPS cap
        // hit with a call still pending) — exactly the cases the old
        // `sawCleanStop` guard excluded, so they fell through to a fallback
        // cascade that re-ran the work and often died with no reply at all.
        // The cap fell while the model was writing a tool call (or thinking),
        // after it had already narrated what it was about to do. The prose-only
        // continuation below tells it "you already did the work", which was
        // false: it either claimed work it never did or wrote "I'll do it next
        // turn" and stopped (the exam canvases, 2026-10-11). This one keeps the
        // tools and says what really happened.
        const cutInWork =
          attemptText &&
          !skipped &&
          attemptFinishReason === 'length' &&
          !lastOutputWasText;
        const silentUpload = attemptText && !skipped && endedOnUpload;
        // Reply text written after the attempt's own stream.
        const noteText = (text: string): void => {
          producedText = true;
          errorStage = 'after_text';
          streamedText = appendStreamedText(streamedText, text);
          moderationReply += text;
          armWatchdog(ATTEMPT_TIMEOUT_MS);
        };
        let nudgeText = '';
        let nudgeFinish: string | undefined;
        if (
          (!(attemptText || skipped) && attemptToolActivity) ||
          cutInWork ||
          silentUpload
        ) {
          yield* synthesizeFinalAnswer({
            afterUpload: silentUpload,
            cutOff: cutInWork,
            // Without it a skip in the nudge (the reply was already posted
            // with postMessage) still failed the attempt, and the next model
            // ran only to skip again (#81).
            onSkip: () => {
              skipped = true;
            },
            onTally: recordTiming,
            // The nudge works under THIS attempt's stall watchdog: without
            // re-arming it, a nudge busy with tools was killed 5 minutes after
            // the attempt's own last step (#194).
            onProgress: () => armWatchdog(ATTEMPT_TIMEOUT_MS),
            activeTools: attemptTools,
            attempt: currentAttempt,
            knownTools,
            onFinish: (reason) => {
              nudgeFinish = reason;
            },
            onText: (text) => {
              nudgeText += text;
              attemptText = true;
              noteText(text);
            },
            results: gatheredResults,
            secret,
            signal: sdkAbort.signal,
            history,
            system: systemPrompt({ hints }),
            task: `${messageText}\n\n${codingLine({ mayCode, unchecked: codingMonitor.unchecked })}`,
            toolOrder: built.toolOrder,
            tools: built.tools,
          });
          // Cut off mid-work and the nudge wrote nothing either (it stalled
          // 300s, or filled the cap thinking again): the narration from before
          // made the attempt count as handled and the turn ended on "let me
          // build it…" — one user asked "conclusion?" / "output?" four
          // times in one day. The next model carries on from what was shown.
          // A few characters before the cap fell again are not a reply either
          // (#386: 4 of them ended the turn as answered).
          const nudgeChars = nudgeText.trim().length;
          const scrap =
            nudgeFinish === 'length' && nudgeChars < NUDGE_SCRAP_CHARS;
          if (
            (!skipped && (scrap || (cutInWork && nudgeChars === 0))) ||
            attemptAbort.signal.reason instanceof AttemptTimeoutError
          ) {
            throw new StreamInterruptedError(
              `Model ${currentAttempt.model} was cut off mid-work and its continuation wrote ${nudgeChars} characters`
            );
          }
        }

        // The model DID write a reply, but it stops before the thought does —
        // either the output cap fell mid-sentence (`length`), or the stream was
        // cut off with no finish reason at all (truncatedStream). Both leave the
        // user reading a dangling colon while the attempt counts as handled, and
        // both are fixed the same way: ask the SAME model to carry on from what
        // the user was already shown, with its tools and results — the cut text
        // may be a status line for work that hasn't started.
        //
        // Note the `length` case here is NOT the one the nudge above handles:
        // there the cap ate a tool call and no reply existed, here it ate the
        // reply itself.
        if (
          attemptText &&
          ((attemptFinishReason === 'length' && !cutInWork) || truncatedStream)
        ) {
          for (let round = 0; round < MAX_CONTINUATIONS; round += 1) {
            let continuationFinish: string | undefined;
            let continuationWrote = false;
            yield* continueTruncatedReply({
              onTally: recordTiming,
              onProgress: () => armWatchdog(ATTEMPT_TIMEOUT_MS),
              activeTools: attemptTools,
              attempt: currentAttempt,
              knownTools,
              onFinish: (reason) => {
                continuationFinish = reason;
              },
              onText: (text) => {
                continuationWrote = true;
                noteText(text);
              },
              results: gatheredResults,
              secret,
              signal: sdkAbort.signal,
              streamedText,
              history,
              system: systemPrompt({ hints }),
              task: `${messageText}\n\n${codingLine({ mayCode, unchecked: codingMonitor.unchecked })}`,
              toolOrder: built.toolOrder,
              tools: built.tools,
            });
            // A continuation that died (the stall watchdog, a dropped stream:
            // no finish reason at all) is NOT a finished reply. It used to fall
            // through to "handled" on the cut-off text from before, and the turn
            // ended on half a sentence and a to-do card while the person had to
            // type "continue" (#194). Hand it to the next model instead, which
            // carries on from what was shown with the results gathered so far.
            if (
              attemptAbort.signal.reason instanceof AttemptTimeoutError ||
              (continuationFinish === undefined && !continuationWrote)
            ) {
              throw new StreamInterruptedError(
                `Model ${currentAttempt.model} stopped mid-reply and its continuation died before finishing`
              );
            }
            // Whatever it just wrote fit, and arrived whole — the reply is
            // complete. `other` means this continuation was itself cut off, so
            // it gets another round exactly like a `length` one does.
            if (
              continuationFinish !== 'length' &&
              continuationFinish !== 'other'
            ) {
              break;
            }
          }
        }

        // Reply text from THIS attempt, or a deliberate skip, counts as handled.
        // (Not the turn-level `producedText`: a continuation attempt inherits it
        // from the interrupted attempt, and would otherwise report success while
        // contributing nothing.) Anything else — including tool activity whose
        // synthesis nudge above came back empty — falls back to another model,
        // which replays the gathered tool results via renderCarryover rather than
        // re-running them.
        const handled = attemptText || skipped;
        // …except when the stream was CUT OFF before the model got to say
        // anything at all. That is the transport dropping, not the model failing:
        // measured 11 times in 48h on the Zen primary, every one with textChars 0
        // and toolCalls 0, each one spending a fallback rung (and landing on
        // Gemini, which then 429'd on its own quota) for a request the model would
        // have answered on a retry. Re-run THIS attempt in place instead — safe
        // precisely because nothing ran: no text was shown and no tool fired, so
        // there is no side effect to repeat and nothing for the user to read
        // twice. An attempt that DID run tools keeps the old path (its synthesis
        // nudge above already had a go, and re-running the whole attempt could
        // fire a side effect a second time).
        if (
          !(handled || attemptToolActivity) &&
          // No finish part AT ALL is the same drop one step earlier: Hack
          // Club's GLM answered ~25ms empty streams like that, and each one
          // spent a fallback rung (issue #27).
          (truncatedStream ||
            (attemptFinishReason === undefined && !attemptStreamError)) &&
          truncationRetries < MAX_TRUNCATION_RETRIES
        ) {
          truncationRetries += 1;
          logger.warn(
            {
              attempt: attemptLog(currentAttempt),
              retry: truncationRetries,
              threadId,
            },
            '[agent] stream was cut off before the model said anything; retrying the same model'
          );
          return { handled: false, next: currentAttempt };
        }
        // The output cap fell while the model was still THINKING: no text, no
        // tool call, just a reasoning block. BYOK GLM did this on plain
        // questions, ~2 min a time, and each one then cost a fallback rung
        // (issue #73). The model is fine, its effort was too high for the cap,
        // so run it once more at low effort before giving up on it.
        // Not for a person's own key: kyto's GLM takes over from it at once,
        // which beats a second two-minute run on the key that just failed.
        if (
          !(handled || attemptToolActivity || lowEffortRetried) &&
          attemptFinishReason === 'length' &&
          !routing.own.some((own) => own.provider === currentAttempt.provider)
        ) {
          lowEffortRetried = true;
          lowEffortAttempt = currentAttempt;
          thinkingCapped.set(
            `${threadId}|${attemptKey(currentAttempt)}`,
            Date.now() + THINKING_CAPPED_TTL_MS
          );
          logger.warn(
            {
              attempt: attemptLog(currentAttempt),
              durationMs: Date.now() - attemptStart,
              reasoningEffort: effort?.effort,
              threadId,
            },
            '[agent] thinking filled the output cap before any reply; retrying the same model at low effort'
          );
          return { handled: false, next: currentAttempt };
        }
        if (!handled) {
          if (!attemptToolActivity) {
            emptyFrom = currentAttempt.model;
          }
          // A refusal reaches the SDK as an empty `content-filter` stop; the
          // reason (which safety category) only survives on the holder.
          if (holder.refusal) {
            // Kept on the pod's disk (newest 20, gone on restart, never a
            // `!secret` turn): the refusal hits only the full live request —
            // its parts alone pass — so finding the trigger means replaying
            // this exact body with pieces removed.
            if (holder.refusedRequest && !secret) {
              const dir = '/tmp/kyto-refusals';
              await mkdir(dir, { recursive: true });
              await writeFile(
                `${dir}/${Date.now()}.json`,
                JSON.stringify({
                  body: holder.refusedRequest,
                  model: currentAttempt.model,
                  refusal: holder.refusal,
                  threadId,
                })
              );
              const kept = (await readdir(dir)).sort().reverse();
              await Promise.all(
                kept
                  .slice(MAX_KEPT_REFUSALS)
                  .map((old) => rm(`${dir}/${old}`, { force: true }))
              );
            }
            throw new Error(
              `Model ${currentAttempt.model} was refused by its provider's safety filter: ${holder.refusal}`
            );
          }
          // A provider error is the reason when there was one: a free-tier 429
          // read as "truncated synthesis step" and sent the reader the wrong
          // way (#302).
          if (attemptStreamError) {
            throw new Error(
              `Model ${currentAttempt.model} ended without a reply after a provider error (${attemptStreamError.status ?? 'stream error'}): ${attemptStreamError.message}`
            );
          }
          throw new Error(
            attemptToolActivity
              ? `Model ${currentAttempt.model} ran tools but ended without a reply (truncated synthesis step).`
              : `Model ${currentAttempt.model} returned an empty response.`
          );
        }
        handledSteps = holder.calls;
        handledEffort = holder.reasoningEffort;
        handledEffortBy = effort?.by;
        logger.info(
          {
            attempt: attemptLog(currentAttempt),
            reasoningBy: effort?.by,
            reasoningEffort: holder.reasoningEffort,
            reasoningRandom: effort?.by === 'random',
            durationMs: Date.now() - attemptStart,
            outcome: skipped ? 'skip' : 'text',
            steps: holder.calls,
            threadId,
          },
          '[agent] attempt handled the turn'
        );
        if (emptyFrom && !skipped) {
          logger.warn(
            {
              answeredBy: currentAttempt.model,
              emptyModel: emptyFrom,
              threadId,
            },
            '[agent] a model returned nothing, but the next one answered: the empty reply was a real miss'
          );
        }
        turnSkipped = skipped;
        // Leave this turn's train of thought behind for the next one. Only the
        // attempt that actually answered gets to: a failed attempt's reasoning
        // died with it, and feeding a spiral back in would only seed another.
        // Persisted (best-effort) so it survives a restart.
        // …except on a `!secret` turn, which must leave nothing kyto can read
        // back. `thread_thinking` is injected into the NEXT turn's prompt, so
        // persisting it here would let anyone in the thread ask "what did you
        // just say?" and get the private answer.
        if (!secret) {
          // A summary still being saved empties the store when it lands, so
          // it has to land first.
          await savingCompaction;
          await rememberThinking({
            blocks: attemptThinking.slice(thinkingAfterCompaction),
            messageTs: message.id,
            observations: renderObservations(
              gatheredResults.slice(resultsAfterCompaction)
            ),
            threadId,
          });
        }
        if (routing.own.includes(currentAttempt)) {
          markOwnHealthy({
            key: attemptKey(currentAttempt),
            userId: message.author.userId,
          });
        } else {
          markAlive({
            key: attemptKey(currentAttempt),
            provider: currentAttempt.provider,
          });
        }
        // A user's own key/account that just answered a whole turn is
        // demonstrably valid (each recorder no-ops unless the attempt is theirs).
        await recordByokOutcome({
          attempt: currentAttempt,
          userId: turnMessage.author.userId,
        });
        await recordChatgptOutcome({
          attempt: currentAttempt,
          userId: turnMessage.author.userId,
        });
        // Capture usage for the footer (best-effort; never fails the turn), and
        // the cache split for the journal — prompt caching is the thing keeping
        // HackClub's $3/day affordable, and until this was recorded there was no
        // way to tell a working cache from a silently broken one except the bill.
        {
          const [usage, steps] = await Promise.all([
            Promise.resolve(result.usage).catch(() => undefined),
            Promise.resolve(result.steps).catch(() => []),
          ]);
          // What the proxy actually charged — the token split alone hides that
          // an uncached token on gpt-6-luna is a cache WRITE at 1.25x, 12.5x a
          // cached read.
          const costUsd = stepsCostUsd(steps);
          const writes = stepsCacheWrites(steps);
          turnUsage = {
            cacheReadTokens: usage?.inputTokenDetails?.cacheReadTokens,
            cacheWriteTokens:
              usage?.inputTokenDetails?.cacheWriteTokens ||
              writes.reduce((sum, tokens) => sum + tokens, 0),
            costUsd,
            inputTokens: usage?.inputTokens,
            // [input, cache read, cache write] per step.
            perStep: steps.map((step, index) => [
              step.usage.inputTokens ?? 0,
              step.usage.inputTokenDetails.cacheReadTokens ?? 0,
              writes[index] ?? 0,
            ]),
            outputTokens: usage?.outputTokens ?? usage?.totalTokens,
          };
          // The turn's last request as the provider counted it: the next
          // turn starts about there, and compacts at step 0 past the limit.
          if (!secret && lastMeasuredSize) {
            await saveThreadPromptSize({
              inputTokens: lastMeasuredSize,
              threadId,
            }).catch((error: unknown) => {
              logger.warn(
                { ...toLogError(error), threadId },
                '[agent] could not store the request size'
              );
            });
          }
        }
        if (attemptText) {
          answeredBy = currentAttempt;
        }
        return { handled: true };
      } catch (error) {
        {
          // Say on the card why this model ended, unless the turn itself was
          // stopped; the next card is titled "Thinking · fallback".
          const status = errorStatus(error);
          let why = status === undefined ? 'failed' : `error ${status}`;
          if (status === 429) {
            why = 'rate limited';
          }
          // A Hack Club run whose next stop is the same model on the gateway
          // hands over silently (see isRetry above). If the walk goes to a
          // different model instead, that card is titled "Thinking · fallback".
          const sameModelNext =
            currentAttempt.provider === HACKCLUB_PROVIDER &&
            gatewayAttempt !== undefined &&
            gatewayAttempt.model === currentAttempt.model &&
            !router.hasFailed(gatewayAttempt);
          const done = completeModelTask(
            controller.signal.aborted || sameModelNext
              ? undefined
              : `${modelDetails} · ${why}, falling back`
          );
          if (done) {
            yield done;
          }
        }
        attempts.push({ attempt: currentAttempt, error });
        // Not the model's failure: no rung is marked dead, and none is tried.
        // Falling back would carry a capped turn on to the free Gemini floor,
        // which the same turn is refused outright at its start.
        if (
          spendContext?.sharedCap === 'reached' &&
          !controller.signal.aborted
        ) {
          throw new SharedCapError(DAILY_SHARED_CAP_USD, { cause: error });
        }
        router.markFailed(currentAttempt);
        // The prompt kyto BUILT is malformed — the SDK refused it before any
        // request went out, so every remaining rung would fail identically and
        // instantly. Stop the walk here rather than spending the shared daily
        // cap proving a bug in our own prompt assembly three more times.
        if (isPromptConstructionError(error)) {
          logger.error(
            {
              attempt: attemptLog(currentAttempt),
              err: errorMessage(error),
              errorDetail: clamp(deepErrorText(error), ERROR_LOG_MAX_LENGTH),
              // Which message is malformed (roles + content SHAPE, no text) —
              // this is the line that says WHY assembly failed.
              promptShape: describeMalformedPrompt(error),
              threadId,
            },
            '[agent] prompt construction failed; this is a kyto bug, not a model failure — not falling back'
          );
          throw error;
        }
        // Mark the user's key/account invalid only if the PROVIDER rejected it
        // (401/402/403) — a rate limit or an outage says nothing about it. Each
        // recorder no-ops unless the failed attempt is theirs.
        await recordByokOutcome({
          attempt: currentAttempt,
          error,
          userId: turnMessage.author.userId,
        });
        await recordChatgptOutcome({
          attempt: currentAttempt,
          error,
          userId: turnMessage.author.userId,
        });
        // Also catch a spend limit that surfaced as a THROWN error (not a stream
        // error part) — same effect as onError: write off the tier rather than
        // walking the rest of it one doomed rung at a time.
        if (currentAttempt.provider === HACKCLUB_PROVIDER) {
          if (SPEND_LIMIT_PATTERN.test(thrownErrorText(error))) {
            router.markSpendLimit(thrownErrorText(error));
          } else if (
            condemnsHackclub({
              status: errorStatus(error),
              text: thrownErrorText(error),
            })
          ) {
            // A non-budget HackClub failure that the PROXY reported (it has an
            // HTTP status) and that isn't a per-request gateway drop. Enough of
            // these means the proxy is down, not just this one model, so bail
            // off HackClub entirely. A model-level fault kyto raised itself
            // (empty response, degenerate loop) has no status, and a 504 is a
            // lost request rather than a dead tier — neither may condemn it.
            // See HACKCLUB_OUTAGE_THRESHOLD in lib/agent/attempt-router.
            router.markHackclubFailure();
          }
        }
        // A person's own model an upstream is rate-limiting cools down, longer
        // each time in a row, so their next turns lead with kyto's chain (#370).
        if (
          routing.own.includes(currentAttempt) &&
          isRateLimited({
            errorText: thrownErrorText(error),
            status: errorStatus(error),
          })
        ) {
          markOwnCooling({
            key: attemptKey(currentAttempt),
            reason: errorMessage(error).slice(0, 200),
            userId: message.author.userId,
          });
        }
        // Remember a failure that will repeat on the next turn too. Only kyto's
        // own rungs: a person's key is theirs to fix, and recordByokOutcome
        // already tracks it.
        if (!routing.own.includes(currentAttempt)) {
          if (
            router.budgetExhausted &&
            currentAttempt.provider === HACKCLUB_PROVIDER
          ) {
            markTierDead({
              provider: HACKCLUB_PROVIDER,
              reason: (router.spendLimitMessage ?? 'spend limit').slice(0, 200),
            });
          } else if (
            isHardFailure({
              // A 429 that says the QUOTA is spent (Gemini's free tier) is
              // out until it resets, not busy: a BYOK user's turn walked into
              // the same dead flash-lite again on the next message.
              spendLimit: QUOTA_EXHAUSTED.test(thrownErrorText(error)),
              status: errorStatus(error),
            })
          ) {
            markRungDead({
              key: attemptKey(currentAttempt),
              reason: errorMessage(error).slice(0, 200),
            });
          }
        }
        const retryAttempt = router.next();
        // A turn that already streamed reply text normally must NOT fall back —
        // the next model would restate the answer and the user would read it
        // twice. Three exceptions: a provider that died mid-task (kyto was cut
        // off mid-sentence, so silence is the worse outcome), a model that
        // degenerated into a loop (what it "said" is not an answer at all), and
        // a model that STALLED (the watchdog tripped — it is just as cut off as
        // a provider that died, only quieter about it). In all three, the next
        // model is told what was already sent (renderContinuation, scrubbed of
        // the loop) and picks the work back up instead of starting over.
        //
        // The stall case is why an 11-minute turn ended on "kyto hit an error
        // after it had already started responding": four rungs in, deepseek-v4-pro
        // went idle, the watchdog aborted it, and because text had streamed
        // earlier in the turn this guard threw instead of handing over — with
        // fifteen healthy models still left in the queue.
        // A person's own key failing, in ANY shape, hands over to kyto's
        // models instead of ending the turn: every past BYOK fix covered one
        // more shape and the next new one ended turns again.
        const ownAttemptFailed = routing.own.some(
          (own) => own.provider === currentAttempt.provider
        );
        const canContinue =
          ownAttemptFailed ||
          error instanceof StreamInterruptedError ||
          error instanceof DegenerateOutputError ||
          error instanceof AttemptTimeoutError ||
          error instanceof SwitchToCodingModelError ||
          attemptAbort.signal.reason instanceof SwitchToCodingModelError;
        if (controller.signal.aborted || (producedText && !canContinue)) {
          // A deploy cutting the turn: the next instance resumes it, and
          // without this it started from nothing — two minutes of builds and
          // checks redone, and the resumed turn re-posted the same jar (#99).
          // The resumed turn's prompt replays thread_thinking.
          if (abortReasonOf(controller.signal) === 'shutdown' && !secret) {
            await checkpointTurn({
              force: true,
              results: gatheredResults,
              text: streamedText,
              threadId,
            });
            await savingCompaction;
            await rememberThinking({
              blocks: [
                ...attemptThinking.slice(thinkingAfterCompaction),
                'kyto restarted before this turn finished. Its tool calls and results are carried into the resumed turn; sandbox files from them are still there.',
              ],
              messageTs: message.id,
              threadId,
            });
          }
          throw error;
        }
        if (
          errorStatus(error) === 404 &&
          learnImageRefusal({
            errorText: deepErrorText(error),
            model: currentAttempt.model,
          })
        ) {
          logger.info(
            { model: currentAttempt.model, threadId },
            '[agent] model refuses image input; describing images for it from now on'
          );
        }
        if (!retryAttempt) {
          noModelLeft = true;
          if (router.budgetExhausted) {
            throw new BudgetExhaustedError(router.spendLimitMessage, {
              cause: error,
            });
          }
          throw error;
        }
        logger.warn(
          {
            attempt: attemptLog(currentAttempt),
            continuing: canContinue && producedText,
            err: errorMessage(error),
            errorDetail: clamp(deepErrorText(error), ERROR_LOG_MAX_LENGTH),
            nextAttempt: attemptLog(retryAttempt),
            status: errorStatus(error),
            threadId,
          },
          '[agent] attempt failed, falling back'
        );
        if (
          ownAttemptFailed &&
          !ownKeyNoticeSent &&
          !routing.own.some((own) => own.provider === retryAttempt.provider)
        ) {
          ownKeyNoticeSent = true;
          const status = errorStatus(error);
          await turnThread
            .postEphemeral(
              turnMessage.author,
              `_your own model key failed on this one${status ? ` (${status})` : ''}, so i'm answering on my models. app home → models shows what the provider said_`
            )
            .catch(() => undefined);
        }
        return { handled: false, next: retryAttempt };
      } finally {
        ended = true;
        clearTimeout(attemptTimer);
        clearInterval(progressTimer);
        showLine = undefined;
        turnSignal.removeEventListener('abort', forwardAbort);
      }
    };

    while (attempt) {
      const outcome:
        | { handled: true }
        | { handled: false; next: ModelAttempt } = yield* runAttempt(attempt);
      if (outcome.handled) {
        return;
      }
      attempt = outcome.next;
    }
  }

  /** The turn's stream, links nothing had returned checked (link-check.ts). */
  function checkedTurn(options: {
    message: Message;
    thread: ThreadHandle;
  }): AsyncGenerator<string | StreamChunk> {
    return withCheckedLinks({
      guard: createLinkGuard({
        known: () => givenText,
        results: () => turnResults,
        threadId,
      }),
      source: renderTurn(options),
    });
  }

  /**
   * Drive the turn with NO public output: drop every plan/task chunk, keep the
   * reply text, and deliver it once as an ephemeral message only the asker can
   * see.
   *
   * Slack ephemerals cannot stream and cannot carry a plan card, so a secret
   * turn is silent until it finishes — which is also the point, since a
   * streaming plan in the channel would announce that a private exchange is
   * happening.
   */
  async function collectSecret({
    message: turnMessage,
    thread: turnThread,
  }: {
    message: Message;
    thread: ThreadHandle;
  }): Promise<void> {
    let answer = '';
    // A card would be public; a secret answer is text only, fence dropped.
    const cardText = createCardExtractor();
    for await (const part of renderTurn({
      message: turnMessage,
      thread: turnThread,
    })) {
      if (typeof part === 'string') {
        answer += cardText.push(part);
      }
    }
    answer += cardText.flush();
    const text = restoreAnnotatedMentions(answer).trim();
    if (!text) {
      return;
    }
    // Posted through the web client rather than ThreadHandle for one reason:
    // when the deleted question was itself the thread ROOT, `thread_ts` now
    // points at a message that no longer exists and Slack rejects the
    // ephemeral. Thread it only when the root is some other message.
    const { channel, threadTs } = decodeThreadId(turnThread.id);
    const inThread = Boolean(threadTs && threadTs !== turnMessage.id);
    // Deliberately NO DM fallback: a DM to kyto is a thread kyto can read back
    // next turn, which is exactly what a secret answer must not become. If Slack
    // refuses the ephemeral the answer is lost, and that is the safer failure.
    for (const chunk of splitForEphemeral(text)) {
      // biome-ignore lint/performance/noAwaitInLoops: posted in order.
      await slack.webClient.chat
        .postEphemeral({
          channel,
          text: chunk,
          ...(inThread && threadTs ? { thread_ts: threadTs } : {}),
          user: turnMessage.author.userId,
        })
        .catch((error: unknown) => {
          logger.warn(
            { err: error, threadId },
            '[agent] secret reply could not be delivered'
          );
        });
    }
  }

  /**
   * Drive the turn as kyto's user account: reply text goes out as that
   * account's own messages, and every plan/task chunk is dropped. Text the
   * model writes BEFORE more tool calls is flushed right then, so a long task
   * reads as a status line or two and then the answer — the way a person
   * working on something would say it.
   */
  async function speakAsUserAccount({
    message: turnMessage,
    thread: turnThread,
  }: {
    message: Message;
    thread: ThreadHandle;
  }): Promise<void> {
    // Held back from the mid-turn flush while it could still be a bare
    // `skip`, which the attempt drops from the buffer once it ends — posted,
    // it would be the one thing a skip must never show.
    let sinceFlush = '';
    // "kyto is typing…": at once for a ping or a DM, which get an answer. A
    // thread reply it was not pinged for may end in a skip, and a skip must
    // show nothing — so there it waits for the model to actually write.
    let stopTyping: (() => void) | undefined;
    const startTyping = () => {
      stopTyping ??= slack.startUserAccountTyping(turnThread.id);
    };
    if (turnMessage.isMention || isDM(turnThread.id)) {
      startTyping();
    }
    // `--show-reasoning` (owner's ask 2026-10-13): the app's "Thinking" cards
    // are streamed plan UI only the app can open, so the account posts each
    // finished thought as a task_card block — Slack takes those from a user
    // token (checked 2026-10-13) — just before the text it led to. The bot
    // token posts them only if the account's post is refused.
    const showReasoning = (await pendingChoice).showReasoning === true;
    const thoughts: unknown[] = [];
    const postThoughts = async (): Promise<void> => {
      while (thoughts.length > 0) {
        const blocks = thoughts.splice(0, MAX_THOUGHT_CARDS);
        // biome-ignore lint/performance/noAwaitInLoops: posted in order.
        await turnThread
          .post({ blocks, fallbackText: 'reasoning', fromUserAccount: true })
          .catch(async (error: unknown) => {
            logger.warn(
              { err: error, threadId },
              '[agent] account could not post reasoning; using the app'
            );
            await turnThread.post({ blocks, fallbackText: 'reasoning' });
          })
          .catch((error: unknown) =>
            logger.warn(
              { err: error, threadId },
              '[agent] could not post reasoning'
            )
          );
      }
    };
    const accountCards = createCardExtractor();
    try {
      for await (const part of checkedTurn({
        message: turnMessage,
        thread: turnThread,
      })) {
        if (typeof part === 'string') {
          // The account speaks as a person: no card, the fence is dropped.
          const visible = accountCards.push(part);
          reply?.append(visible);
          sinceFlush += visible;
          // Not while it could still turn out to be a written skip.
          if (!couldBeSkipText(sinceFlush)) {
            startTyping();
          }
          continue;
        }
        if (
          showReasoning &&
          part.type === 'task_update' &&
          part.title === 'Thinking' &&
          part.status === 'complete' &&
          part.output
        ) {
          thoughts.push({
            output: {
              elements: [
                {
                  elements: [{ text: part.output, type: 'text' }],
                  type: 'rich_text_section',
                },
              ],
              type: 'rich_text',
            },
            status: 'complete',
            task_id: part.id,
            title: 'Thinking',
            type: 'task_card',
          });
        }
        if (sinceFlush.trim() && !couldBeSkipText(sinceFlush)) {
          await postThoughts();
          await reply?.flush({ thread: turnThread });
          sinceFlush = '';
        }
        // A harness-written progress line (lib/agent/progress).
        if (part.type === 'markdown_text') {
          startTyping();
          await turnThread
            .post({ fromUserAccount: true, markdown: part.text })
            .catch((error: unknown) =>
              logger.warn(
                { err: error, threadId },
                '[agent] account could not post a progress line'
              )
            );
        }
      }
      reply?.append(accountCards.flush());
      // A skip that said nothing shows nothing, its thinking included.
      if (!turnSkipped || reply?.hasPosted()) {
        await postThoughts();
      }
    } finally {
      // Before the final flush: a pulse landing after the answer would show
      // kyto typing again under its own last message.
      stopTyping?.();
    }
  }

  /**
   * The blocks under the turn's answer: whose instructions shaped it, then the
   * footer (time, feedback, a weaker model's note). Nothing on a skip that said
   * nothing, a failed turn, or with neither to show.
   */
  async function turnFooter(): Promise<unknown[] | undefined> {
    if (turnSkipped && !reply?.hasPosted()) {
      return;
    }
    const blocks: unknown[] = [];
    if (hints.customization?.prompt && !isDM(threadId) && !outputOnly) {
      blocks.push({
        elements: [
          {
            text: "_kyto's responses are shaped by this user's instructions_",
            type: 'mrkdwn',
          },
        ],
        type: 'context',
      });
    }
    if (answeredBy) {
      const footer = await replyFooter({
        answeredBy,
        durationMs: Date.now() - turnStart,
        isChosen: answeredBy === chosenAttempt,
        isOwnAttempt: routing.own.includes(answeredBy),
        leadError: attempts[0]?.error,
        // What was meant to lead, so a fallback note names the picked/drawn
        // model instead of the hardcoded primary (#130).
        ...(chosenAttempt ? { leadAttempt: chosenAttempt } : {}),
        // Only a weaker model's note survives `outputOnly`: it is about the
        // answer's quality, not decoration.
        showFooter:
          hints.customization?.showUsageFooter !== false && !outputOnly,
      });
      blocks.push(...(footer?.blocks ?? []));
    }
    return blocks.length > 0 ? blocks : undefined;
  }

  // Drive the turn as a SEQUENCE of streamed messages. Reply text streams INTO
  // a message, and the cards after it collapse under it in the same message;
  // visible text after those cards opens the next one. So a turn reads
  // [Thinking], then `update [cards]`, then `answer` with the footer on it —
  // one message per thing said, cut only at Slack's length limit otherwise.
  async function streamSegmented({
    message: turnMessage,
    thread: turnThread,
  }: {
    message: Message;
    thread: ThreadHandle;
  }): Promise<void> {
    const source = checkedTurn({
      message: turnMessage,
      thread: turnThread,
    })[Symbol.asyncIterator]();
    // The model stream is the only source of this turn's cards: a subagent
    // streams its OWN plan message (see tools/subagent.ts), so nothing races
    // against this iterator.
    const nextRendered = (): Promise<IteratorResult<string | StreamChunk>> =>
      source.next();
    // The rule for where each item goes lives in lib/agent/segmentation, where
    // it has tests: text opens a message, the cards after it join it.
    const segmenter = createSegmenter();
    // ```spec fences come out of the reply text here and go up as cards.
    const cardText = createCardExtractor();
    let cardsStreamed = 0;
    let pending = await nextRendered();
    const streamMessage = async (): Promise<void> => {
      segmenter.newMessage();
      // Whether this message carries reply text. Under `outputOnly` the ones
      // that don't (the thinking and tool cards from before the tool was
      // called) are taken back once the answer is out.
      let segmentHasText = false;
      // What a broadcast ping in the owner's reply has to be posted as, since
      // only a posted `mrkdwn` section resolves one (see harness/thread.ts).
      let broadcast = '';
      const segmentParts = async function* (): AsyncGenerator<
        string | StreamChunk
      > {
        while (!pending.done) {
          const { value } = pending;
          if (
            typeof value !== 'string' &&
            value.type === 'task_update' &&
            value.status === 'in_progress'
          ) {
            showWorkingOn({ thread: turnThread, title: value.title });
          }
          // Under `outputOnly` no card is shown, so none may count as one.
          const action =
            outputOnly && typeof value !== 'string'
              ? 'drop'
              : segmenter.next(value);
          if (action === 'split') {
            // Visible text after this message's cards: it opens the next
            // message. Settle up first, or a card mid-flight stays spinning in
            // a message nothing can update again.
            yield* closeMessage();
            return;
          }
          if (action === 'drop') {
            // biome-ignore lint/performance/noAwaitInLoops: a stream is read in order.
            pending = await nextRendered();
            continue;
          }
          if (typeof value === 'string') {
            const specsBefore = cardText.specs.length;
            reply?.append(cardText.push(value));
            // A fence just closed: everything before it goes out now, so the
            // card lands where the model put it, not under the whole reply.
            const cardReady = cardText.specs.length > specsBefore;
            const text =
              reply?.release(
                cardReady ? { beforeCard: true, force: true } : { force: false }
              ) ?? '';
            pending = await nextRendered();
            if (hasBroadcastToken(text)) {
              broadcast = text;
              yield* closeMessage();
              return;
            }
            if (text) {
              segmentHasText = true;
              yield text;
            }
            yield* streamCards();
            if (reply?.streamedFull()) {
              yield* closeMessage();
              return;
            }
            continue;
          }
          // Text written before this card goes above it.
          const text = reply?.release({ beforeCard: true, force: true }) ?? '';
          if (hasBroadcastToken(text)) {
            broadcast = text;
            yield* closeMessage();
            return;
          }
          if (text) {
            segmentHasText = true;
            yield text;
          }
          yield value;
          pending = await nextRendered();
        }
        // The stream ended inside this message; renderStream has already
        // yielded its own closers. A bare `skip` was dropped from the buffer
        // before the stream ended, so what is left here is real reply text.
        reply?.append(cardText.flush());
        const rest = reply?.release({ force: true }) ?? '';
        if (hasBroadcastToken(rest)) {
          broadcast = rest;
        } else if (rest) {
          segmentHasText = true;
          yield rest;
        }
        // A fence the model never closed still holds a card.
        if (!broadcast) {
          yield* streamCards();
        }
        const close = reply?.endMessage();
        if (close) {
          yield close;
        }
      };
      // What this message's text reads like so far, for the note on a cut reply.
      let written = '';
      const segment = async function* (): AsyncGenerator<string | StreamChunk> {
        try {
          for await (const part of segmentParts()) {
            written = typeof part === 'string' ? written + part : '';
            yield part;
          }
        } catch (error) {
          // Cut mid-reply (a stop, an interrupt, a restart): what is still held
          // back goes into this message, marked. Posted by itself afterwards,
          // it was a stray half sentence under the answer (#231).
          if (controller.signal.aborted && !outputOnly) {
            const rest = neutralizeBroadcast(
              reply?.release({ force: true }) ?? ''
            );
            const text = written + rest;
            const tail = couldBeSkipText(text) ? '' : rest + cutNote(text);
            if (tail) {
              yield tail;
            }
          }
          throw error;
        }
      };
      const segmentMessages = await slack.stream(threadId, segment(), {
        // Only the turn's LAST message gets the footer, and only when that
        // message has content; otherwise it is posted on its own afterwards.
        finalBlocks: async () => {
          if (!pending.done || broadcast) {
            return;
          }
          const footer = await turnFooter();
          footerAttached = footer !== undefined;
          return footer;
        },
        // A rotation cuts a new plan message just like a split does, but from
        // inside the harness, where the budget is not visible.
        // The segmenter must learn of the cut too, or a later update for a
        // card the old message closed lands in the new one as a stray row.
        onRotate: () => {
          segmenter.newMessage();
          return cards.endMessage();
        },
        // Each new message of the reply is the thread's newest: a live to-do
        // list moves under it.
        onNewMessage: () => moveTodosDown(threadId),
        onPosted: (ts) => planMessages.push(ts),
        showFailure: () => noModelLeft && !controller.signal.aborted,
        recipientTeamId: slack.teamId ?? '',
        recipientUserId: turnMessage.author.userId,
        taskDisplayMode: 'plan',
      });
      if (outputOnly && !segmentHasText && !broadcast) {
        for (const ts of segmentMessages) {
          // biome-ignore lint/performance/noAwaitInLoops: one at a time, within Slack's rate limits.
          await slack.webClient.chat
            .delete({ channel: decodeThreadId(threadId).channel, ts })
            .catch((error: unknown) => {
              logger.warn(
                { err: error, threadId, ts },
                '[agent] could not remove a card-only message'
              );
            });
        }
      }
      if (broadcast) {
        await turnThread
          .post({ allowBroadcast: isOwner, markdown: broadcast })
          .catch((error: unknown) => {
            logger.warn(
              { err: error, threadId },
              '[agent] broadcast reply post failed'
            );
          });
      }
    };
    while (!pending.done) {
      // biome-ignore lint/performance/noAwaitInLoops: each message holds what the one before left over.
      await streamMessage();
    }
    // Only a card a broadcast reply cut off is left: that reply is posted, not
    // streamed, so its card follows it.
    for (const spec of cardText.specs.slice(cardsStreamed)) {
      const card = renderCard(spec);
      if ('error' in card) {
        logger.warn(
          { reason: card.error, spec: spec.slice(0, SPEC_LOG_CHARS), threadId },
          '[agent] a spec fence was not a valid card'
        );
        // biome-ignore lint/performance/noAwaitInLoops: posted in order.
        await turnThread
          .post({ markdown: CARD_FAILED_NOTE })
          .catch(() => undefined);
        continue;
      }
      await turnThread
        .post({ blocks: card.blocks, markdown: card.fallback })
        .catch((error: unknown) => {
          logger.warn({ err: error, threadId }, '[agent] card post failed');
        });
    }

    // Each finished ```spec fence as Block Kit in the stream, at its place in
    // the reply. The plain-text fallback is what a stream that can't take
    // blocks shows instead.
    function* streamCards(): Generator<StreamChunk> {
      while (cardsStreamed < cardText.specs.length) {
        const spec = cardText.specs[cardsStreamed] ?? '';
        cardsStreamed += 1;
        const card = renderCard(spec);
        if ('error' in card) {
          logger.warn(
            {
              reason: card.error,
              spec: spec.slice(0, SPEC_LOG_CHARS),
              threadId,
            },
            '[agent] a spec fence was not a valid card'
          );
          // Dropped silently, the reply read as if the card was there and the
          // person asked what happened to it (#372).
          yield {
            blocks: [
              {
                elements: [{ text: CARD_FAILED_NOTE, type: 'mrkdwn' }],
                type: 'context',
              },
            ],
            fallback: CARD_FAILED_NOTE,
            type: 'blocks',
          };
          continue;
        }
        yield { blocks: card.blocks, fallback: card.fallback, type: 'blocks' };
      }
    }

    function* closeMessage(): Generator<StreamChunk | string> {
      const close = reply?.endMessage();
      if (close) {
        yield close;
      }
      yield* cards.endMessage();
    }
  }
}

// The whole spec, so a dropped card can be explained afterwards (#372: the
// first 500 chars were all valid, the fault was past them).
const SPEC_LOG_CHARS = 8000;
const CARD_FAILED_NOTE = '_(a card here could not be rendered)_';

// Fold an error's message + provider responseBody/data into one string so the
// spend-limit pattern can match text (e.g. "Daily spending limit of $3 reached")
// that lives in responseBody rather than the error message.
const thrownErrorText = deepErrorText;

/**
 * The prompt-token split for one turn, as a log field — or undefined when the
 * provider reported no cache detail at all, so a missing `cache` in the journal
 * reads as "the provider said nothing", not "nothing was cached".
 */
function cacheLog(
  usage:
    | {
        cacheReadTokens?: number;
        cacheWriteTokens?: number;
        inputTokens?: number;
      }
    | undefined
) {
  if (
    usage?.cacheReadTokens === undefined &&
    usage?.cacheWriteTokens === undefined
  ) {
    return;
  }
  return {
    input: usage.inputTokens,
    read: usage.cacheReadTokens ?? 0,
    write: usage.cacheWriteTokens ?? 0,
  };
}

function attemptLog(attempt: ModelAttempt | undefined) {
  return attempt
    ? { model: attempt.model, provider: attempt.provider }
    : undefined;
}

/**
 * The Thinking card's title for one attempt.
 *
 * `· upgraded` and `· fallback` are different events and must not read the
 * same: one is the model asking to be replaced by a better one (or a thread that
 * already did), the other is kyto recovering from a rung that broke. Calling an
 * escalation "fallback" made a deliberate step UP look like something going
 * wrong, which is what the owner saw.
 */
function labelledThinking({
  isRetry,
  label,
  outage,
}: {
  isRetry: boolean;
  label: 'fallback' | 'upgraded' | undefined;
  /** Hack Club AI's own reason it is down, said up front on a fallback. */
  outage: string | undefined;
}): string {
  if (label === 'upgraded') {
    return 'Thinking · upgraded';
  }
  if (!isRetry) {
    return 'Thinking';
  }
  return outage ? `Thinking · fallback: ${outage}` : 'Thinking · fallback';
}

// The whole fallback walk on one line: which models were tried, and the real
// upstream reason each one died. This is what turns "kyto went quiet" into a
// diagnosable event without reading the Slack thread.
function failedAttemptsLog(attempts: AttemptFailure[]) {
  return attempts.map((failed) => ({
    err: errorMessage(failed.error),
    model: failed.attempt.model,
    provider: failed.attempt.provider,
    status: errorStatus(failed.error),
  }));
}
