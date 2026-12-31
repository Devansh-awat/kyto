import nodePath from 'node:path/posix';
import type { ImageInput, SandboxContext } from '@repo/ai';
import { SKIP_TOOL_NAME, subagentAttempt, UPGRADE_TOOL_NAME } from '@repo/ai';
import {
  listGroupIdsForChannel,
  listMcpServers,
  listSharedMcpServers,
} from '@repo/db/queries';
import type { Tool, ToolSet } from 'ai';
import { tool } from 'ai';
import { z } from 'zod';
import { env } from '@/env';
import type { KytoBot } from '@/harness/bot';
import type { ThreadHandle } from '@/harness/thread';
import { channelIdFromThreadId } from '@/harness/thread-id';
import type { Message } from '@/harness/types';
import { repeatedEffect, startEffect } from '@/lib/agent/inflight';
import { noteToolNames } from '@/lib/agent/leaked-tool-name';
import { threadModelChoice } from '@/lib/agent/model-choice';
import type { McpPermissionRequest } from '@/lib/ai/mcp';
import { buildMcpTools } from '@/lib/ai/mcp';
import { withBuiltinMcpServers } from '@/lib/ai/mcp-builtin';
import { withMcpOauth } from '@/lib/ai/mcp-oauth';
import { resolveTurnMcpServers } from '@/lib/ai/mcp-scope';
import { emojiUploadConfigured } from '@/lib/emoji-upload';
import { hostingEnabled } from '@/lib/hosting/orchard';
import { KEVINTON_USER_ID } from '@/lib/kevinton/identity';
import logger from '@/lib/logger';
import {
  requestMcpPermission,
  reviewUnattendedMcpCall,
} from '@/lib/mcp-permissions/request';
import { redactSecrets, redactSecretsDeep } from '@/lib/redact';
import { exposesShell, SHELL_TUNNEL_REFUSAL } from '@/lib/sandbox/shell-tunnel';
import { listSkills } from '@/lib/skills';
import { slackBrowserAvailable } from '@/lib/slack-browser';
import { slackOauthConfigured } from '@/lib/slack-oauth';
import { errorMessage } from '@/lib/utils/error';
import {
  hydrateLoadedTools,
  recallLoadedTools,
  rememberLoadedTools,
  threadToolOrder,
} from './loaded-tools';
import { analyzeDataTool } from './tools/analyze-data';
import { askQuestionTool } from './tools/ask-question';
import { auditGithubReposTool } from './tools/audit-github-repos';
import { backgroundProcessTools } from './tools/background';
import { browserTools } from './tools/browser';
import type { CanvasTurn } from './tools/canvas';
import {
  canvasDeleteTool,
  canvasEditTool,
  canvasListTool,
  canvasReadTool,
  canvasWriteTool,
} from './tools/canvas';
import {
  createChannelTool,
  inviteToChannelTool,
  joinChannelTool,
  setChannelTopicTool,
} from './tools/channels';
import { nowTool } from './tools/clock';
import { codeChannelTools } from './tools/code-channel';
import { codeModeTool } from './tools/code-mode';
import { copyFromThreadTool } from './tools/copy-from-thread';
import {
  deploySiteTool,
  listSitesTool,
  removeSiteTool,
  siteStatsTool,
} from './tools/deploy-site';
import {
  checkInboxTool,
  readEmailTool,
  replyEmailTool,
  sendEmailTool,
} from './tools/email';
import { embedTool, removeEmbedTool } from './tools/embed';
import {
  lookupEmojiTool,
  removeEmojiTool,
  submitEmojiTool,
} from './tools/emoji';
import { deleteFileTool, fileStatTool } from './tools/files';
import { findImagesTool } from './tools/find-images';
import { findUsersTool } from './tools/find-users';
import { focusModeTool } from './tools/focus';
import { generateImageTool } from './tools/generate-image';
import {
  findChannelsTool,
  getChannelInfoTool,
  getChannelsInfoTool,
} from './tools/get-channel-info';
import { getFileTool } from './tools/get-file';
import { getProxiesTool } from './tools/get-proxies';
import { getUserTool } from './tools/get-user';
import { getUsergroupTool } from './tools/get-usergroup';
import { ghTool, githubAccessTools } from './tools/gh';
import { hostingTools } from './tools/hosting';
import { joinThreadTool } from './tools/join-thread';
import { leaveThreadTool } from './tools/leave-thread';
import { listThreadsTool } from './tools/list-threads';
import { matchEmojiTool } from './tools/match-emoji';
import {
  attachMemoryFilesTool,
  deleteMemoryTool,
  detachMemoryFilesTool,
  editMemoryTool,
  fetchMemoryTool,
  restoreMemoryFilesTool,
  restoreMemoryTool,
  saveMemoryTool,
} from './tools/memory';
import { mermaidTool } from './tools/mermaid';
import { closeNpsSurveyTool, npsResultsTool, npsSurveyTool } from './tools/nps';
import { outputOnlyTool } from './tools/output-only';
import {
  bookmarkLinkTool,
  pinMessageTool,
  unpinMessageTool,
} from './tools/pins';
import { pollTool } from './tools/poll';
import { postMessageTool } from './tools/post-message';
import { reactTool, unreactTool } from './tools/react';
import { readConversationHistoryTool } from './tools/read-conversation-history';
import { readUserActivityTool } from './tools/read-user-activity';
import {
  cancelReminderTool,
  editReminderTool,
  listRemindersTool,
  pauseReminderTool,
  resumeReminderTool,
  revokeReminderPostPermissionTool,
  scheduleEventReminderTool,
  scheduleRecurringReminderTool,
} from './tools/reminders';
import { runJsTool } from './tools/run-js';
import { bashTool } from './tools/sandbox';
import { scheduleReminderTool } from './tools/schedule-reminder';
import { searchSlackTool } from './tools/search-slack';
import { searchWebTool } from './tools/search-web';
import {
  deleteAsUserTool,
  editAsUserTool,
  sendAsUserTool,
} from './tools/send-as-user';
import {
  listSkillsTool,
  loadSkillTool,
  manageSkillsTools,
} from './tools/skills';
import { skipTool } from './tools/skip';
import { slackBrowserTool } from './tools/slack-browser';
import { slackDocsTool } from './tools/slack-docs';
import { slackScriptTool } from './tools/slack-script';
import { runSubagentTool } from './tools/subagent';
import { submitFeedbackTool } from './tools/submit-feedback';
import { summarizeThreadTool } from './tools/summarize-thread';
import { textToSpeechTool } from './tools/text-to-speech';
import { todoTool } from './tools/todo';
import type { Escalation } from './tools/upgrade-model';
import { upgradeModelTool } from './tools/upgrade-model';
import { uploadFileTool } from './tools/upload-file';
import { fetchUrlsTool, fetchUrlTool, getPermalinkTool } from './tools/url';
import { viewImageTool } from './tools/view-image';
import { waitTool } from './tools/wait';
import { cancelWakeTool, listWakesTool, wakeTool } from './tools/wake';
import { withdrawApprovalTool } from './tools/withdraw-approval';
import {
  createFileReads,
  editFileTool,
  globTool,
  grepTool,
  readFileTool,
  shellQuote,
  writeFileTool,
} from './tools/workspace-files';

export interface BuiltTools {
  /** Live view of the tool names currently exposed to the model. */
  activeTools: () => string[];
  /** Close per-turn resources (MCP connections). */
  close: () => Promise<void>;
  /**
   * Drain images the model asked to view (via viewImage) since the last call.
   * The agent loop injects them as a user message so the model actually sees
   * them on its next step.
   */
  drainImages: () => ImageInput[];
  /**
   * The speaker's own and shared MCP servers and how each fared this turn, as
   * a prompt block ('' when there are none). Without it a server that failed
   * to list was simply absent, and kyto told people it could not see servers
   * they had just added (#60).
   */
  mcpStatus: string;
  /**
   * Load deferred tools before the first step, as if `loadTools` had been
   * called (lib/ai/tool-preload). Unknown or already-active names are ignored.
   */
  preload: (names: string[]) => void;
  /** The thread's tool serialization order, kept across turns for the cache. */
  toolOrder: { names: string[] };
  tools: ToolSet;
}

// Every tool that can build, run or ship code — the ones the anti-coding check
// judges before they run. Everything else (search, browse, email, Slack) is
// general agent work and never waits on it. `deploySite` is not: hosting runs
// no model on the shared key, and a steer to code work (which cannot deploy)
// would only block it. The five shells are all here:
// `slackScript` is free-form bash despite its name. Scheduling is here because a
// `bash`/`agent` reminder is code that runs on a timer.
// What a merged family's name stood for, for threads that remembered it
// (thread_loaded_tools) before the families were split (#184).
const RETIRED_FAMILIES: Record<string, string[]> = {
  canvas: [
    'canvasDelete',
    'canvasEdit',
    'canvasList',
    'canvasRead',
    'canvasWrite',
  ],
  codeChannel: [
    'archiveCodeChannel',
    'createCodeChannel',
    'disableCodeChannel',
    'enableCodeChannel',
    'listCodeChannelViews',
    'listCodeChannels',
    'readCodeChannelCanvas',
    'removeCodeChannelView',
    'renameCodeChannel',
    'setCodeChannelBlockKitTab',
    'setCodeChannelCanvasTab',
    'setCodeChannelCommands',
    'setCodeChannelContextBar',
    'setCodeChannelDiffTab',
    'setCodeChannelHtmlTab',
    'setCodeChannelPullRequestTab',
  ],
  email: ['checkInbox', 'readEmail', 'replyEmail', 'sendEmail'],
  embed: ['embed', 'removeEmbed'],
  githubAccess: [
    'listGithubRepoClaims',
    'releaseGithubRepo',
    'setGithubRepoEditors',
  ],
  manageSkills: [
    'installSkill',
    'removeSkill',
    'restoreSkill',
    'showSkill',
    'writeSkill',
  ],
  memory: [
    'attachMemoryFiles',
    'deleteMemory',
    'detachMemoryFiles',
    'editMemory',
    'fetchMemory',
    'restoreMemory',
    'restoreMemoryFiles',
    'saveMemory',
  ],
  pins: ['pinMessage', 'unpinMessage'],
  process: ['getProcessOutput', 'killProcess', 'runBackgroundProcess'],
  reminders: [
    'cancelReminder',
    'editReminder',
    'listReminders',
    'pauseReminder',
    'resumeReminder',
    'scheduleEventReminder',
    'scheduleRecurringReminder',
    'scheduleReminder',
  ],
  sites: ['deploySite', 'listSites', 'removeSite', 'siteStats'],
  subagent: ['checkSubagent', 'runSubagent'],
  wake: ['cancelWake', 'listWakes', 'wake'],
};

// Tools that each make one or more Slack Web API calls. A turn looping over
// them (every channel's history, one user at a time) spends the app's rate
// limit, which every other turn and kyto's own replies share. The sandbox's
// `slack` command has its own budget in lib/slack-proxy.
const SLACK_READ_TOOLS = new Set([
  'findImages',
  'findUsers',
  'getChannelInfo',
  'getChannelsInfo',
  'getPermalink',
  'getUser',
  'getUsergroup',
  'listThreads',
  'readConversationHistory',
  'readUserActivity',
  'searchSlack',
  'summarizeThread',
]);
const SLACK_TOOL_BUDGET = 120;
// Research turns ran away: 100+ calls on a one-fact question, 13 minutes of
// searching for what the first hit already stated. At these counts the next
// result carries a "stop if you have it" note. A main turn has NO call ceiling
// (owner's call 2026-12-18): the 100-call one cut real build turns off and its
// emptied tool list made the model invent "the sandbox stopped responding"
// (#365). Subagents keep theirs.
const TOOL_CALL_CHECKPOINTS = [25, 60];
// Two searches sharing this much of their words are the same search reworded.
const NEAR_DUPLICATE_SIMILARITY = 0.75;
const SEARCH_TOOLS = new Set(['searchSlack', 'searchWeb']);
const SEARCH_INPUT = z.object({ query: z.string() });
// An identical Slack lookup within this long is answered from the turn's own
// copy (#119: one research turn ran the same search, same cursor, over and
// over — 125 calls, 12 minutes). Anything outward, or a `wait`, clears the
// copies: after those a re-read is how kyto sees what changed.
const SLACK_READ_REUSE_MS = 5 * 60 * 1000;
// Web search gets the same reuse (owner's call, 2026-10-26): the same query
// again within the window is that result again, marked as a repeat. Not across
// turns: a new message often means "look again, it changed". fetchUrl too
// (#180: the same pages fetched twice in one turn).
const REUSED_READ_TOOLS = new Set([
  ...SLACK_READ_TOOLS,
  'fetchUrl',
  'fetchUrls',
  'searchWeb',
]);

// Every tool that runs a command of the model's, and which input holds it.
const SHELL_INPUT: Record<string, string> = {
  bash: 'command',
  codeMode: 'code',
  runBackgroundProcess: 'command',
  slackScript: 'script',
};

function shellText({
  field,
  input,
}: {
  field: string;
  input: unknown;
}): string {
  const parsed = z.record(z.string(), z.unknown()).safeParse(input);
  const text = parsed.success ? parsed.data[field] : undefined;
  return typeof text === 'string' ? text : '';
}

const CODE_TOOLS = new Set([
  'bash',
  'codeMode',
  'editFile',
  'editReminder',
  'gh',
  'runBackgroundProcess',
  'runSubagent',
  'scheduleRecurringReminder',
  'slackScript',
  'writeFile',
]);

// Tools that post or otherwise act visibly in Slack — withheld on `!secret`.
// Tools whose call DOES something outside the turn that a resumed turn must
// not do twice (lib/agent/inflight `startEffect`). Reads, the sandbox and
// reactions are left out: redoing those is harmless.
const UPLOAD_WAIT_MS = 20_000;
const UPLOAD_POLL_MS = 1000;
// The sandbox sends an upload to Slack itself (curl to the presigned upload
// URL); the bytes never pass through kyto. Read into kyto's heap instead, one
// 385 MB pack OOM-killed the 2 GiB pod four times running on 2026-10-27. Slack
// itself takes files up to 1 GB.
const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024;
const BYTES_PER_MB = 1024 * 1024;
// Under Slack's 1 GB per file, with room for its own accounting.
const SPLIT_PART_BYTES = 950 * BYTES_PER_MB;
const MAX_FILES_PER_POST = 10;
// Slack's upload endpoint answers "OK - <bytes received>".
const UPLOAD_RECEIVED = /^OK - (?<bytes>\d+)$/u;

const EFFECT_TOOLS = new Set([
  // Not outward, but a restart mid-wait must not start the wait over (#77);
  // describePriorEffects tells the resumed turn how much of it is left.
  'wait',
  'bookmarkLink',
  'canvasDelete',
  'canvasEdit',
  'canvasWrite',
  'cancelReminder',
  'closeNpsSurvey',
  'archiveCodeChannel',
  'createCodeChannel',
  'disableCodeChannel',
  'enableCodeChannel',
  'removeCodeChannelView',
  'renameCodeChannel',
  'setCodeChannelBlockKitTab',
  'setCodeChannelCanvasTab',
  'setCodeChannelCommands',
  'setCodeChannelContextBar',
  'setCodeChannelDiffTab',
  'setCodeChannelHtmlTab',
  'setCodeChannelPullRequestTab',
  'createChannel',
  'deleteAsUser',
  'deploySite',
  'editAsUser',
  'editReminder',
  'hostApp',
  'inviteToChannel',
  'joinChannel',
  // Each posts into the thread: re-run after a restart, a user got the
  // same jar twice (#99).
  'embed',
  'generateImage',
  'inviteToChannel',
  'mermaid',
  'pauseReminder',
  'npsSurvey',
  'pinMessage',
  'poll',
  'postMessage',
  'removeEmbed',
  'removeHostedApp',
  'removeSite',
  'replyEmail',
  'resumeReminder',
  'revokeReminderPostPermission',
  'scheduleEventReminder',
  'scheduleRecurringReminder',
  'scheduleReminder',
  'sendAsUser',
  'sendEmail',
  'setChannelTopic',
  'setHostedAppPeople',
  'startHostedApp',
  'stopHostedApp',
  'submitEmoji',
  'textToSpeech',
  'unpinMessage',
  'uploadFile',
  'wake',
  'withdrawApproval',
]);

function isFailedResult(result: unknown): boolean {
  return (
    typeof result === 'object' &&
    result !== null &&
    (('success' in result && result.success === false) ||
      ('error' in result && Boolean(result.error)))
  );
}

const PUBLIC_POSTING_TOOLS = [
  'askQuestion',
  'bookmarkLink',
  'canvasDelete',
  'canvasEdit',
  'canvasWrite',
  'checkSubagent',
  'closeNpsSurvey',
  'archiveCodeChannel',
  'createCodeChannel',
  'disableCodeChannel',
  'enableCodeChannel',
  'removeCodeChannelView',
  'renameCodeChannel',
  'setCodeChannelBlockKitTab',
  'setCodeChannelCanvasTab',
  'setCodeChannelCommands',
  'setCodeChannelContextBar',
  'setCodeChannelDiffTab',
  'setCodeChannelHtmlTab',
  'setCodeChannelPullRequestTab',
  'createChannel',
  'deleteAsUser',
  'editAsUser',
  'embed',
  'focusMode',
  'generateImage',
  'hostApp',
  'joinChannel',
  'joinThread',
  'leaveThread',
  'mermaid',
  'npsSurvey',
  'pinMessage',
  'poll',
  'postMessage',
  'react',
  'removeEmbed',
  'runSubagent',
  'sendAsUser',
  'setChannelTopic',
  'submitEmoji',
  'textToSpeech',
  'todo',
  'unpinMessage',
  'unreact',
  'uploadFile',
  'withdrawApproval',
];

/**
 * Build the turn's toolset. Core tools are always visible; uncommon tools
 * (browser, email, rare Slack ops) and the user's MCP tools are DEFERRED —
 * registered but hidden from the model until it calls `loadTools`, so their
 * schemas don't ride along in every prompt. `activeTools` feeds streamText's
 * prepareStep, which is what actually gates visibility per step.
 */
export async function buildTools({
  asUserAccount = false,
  bot,
  escalation,
  extendAttemptDeadline,
  getSandboxContext,
  guardCodeTool,
  message,
  onOutputOnly,
  refuseBorrowed,
  thread,
  maxToolCalls,
  mcpIntent,
  secret = false,
  takeReminder,
  reminderJob,
  messageWaiting,
  takeSteering,
  trackToolCall,
  unattended = false,
  unredactedEmail = false,
}: {
  bot: KytoBot;
  /**
   * The turn's escalation slot. The `upgradeModel` tool writes into it and the
   * agent loop reads it after the attempt ends. Absent for callers with no
   * fallback ladder of their own (the subagent, reminders), which is what
   * leaves the tool unregistered for them.
   */
  escalation?: Escalation;
  /**
   * Push the running attempt's watchdog out, so a long deliberate pause (`wait`,
   * a confirm click, an `ask`) is never mistaken for a stall. Returns the
   * release, for when the pause ends early. Absent for callers with no watchdog
   * of their own (the subagent, reminders).
   */
  extendAttemptDeadline?: (extraMs: number) => () => void;
  getSandboxContext: () => SandboxContext;
  /**
   * The anti-coding check (lib/anti-coding), run BEFORE each code-capable tool
   * call. A string is a refusal handed to the model instead of running the tool.
   * Absent (reminders) = no check.
   */
  guardCodeTool?: (call: {
    input: unknown;
    toolName: string;
  }) => Promise<string | null>;
  message: Message;
  /** The `outputOnly` tool was called: the turn shows the answer and nothing else. */
  onOutputOnly?: () => void;
  thread: ThreadHandle;
  /** A `!secret` turn: nothing may be posted publicly on its behalf. */
  secret?: boolean;
  /**
   * What the MCP reviewer checks an unattended call against when there is no
   * conversation to read: an agent reminder's instructions (creator-only).
   */
  mcpIntent?: string;
  /**
   * Tool calls this run may make; past it each call is refused with "write
   * up what you have". A subagent's cap: nobody watches it to stop a loop.
   */
  maxToolCalls?: number;
  /**
   * Refuses a call that would use the asker's access for somebody else whose
   * message was folded into the turn (lib/agent/borrowed-access). Main turn only.
   */
  refuseBorrowed?: (call: {
    input: unknown;
    toolName: string;
  }) => Promise<string | undefined>;
  /**
   * Messages sent mid-turn, rendered for the next tool result
   * (lib/agent/steering). Only the main turn passes it, so a subagent's tool
   * call never swallows one.
   */
  takeSteering?: () => string | undefined;
  /** Whether `takeSteering` has something: a waiting tool ends for it (#391). */
  messageWaiting?: () => boolean;
  /**
   * Marks a tool call running until the returned function is called: a
   * follow-up waiting in `steering` rides on its result instead of
   * interrupting the turn mid-call (steering.ts, #287). Main turn only.
   */
  trackToolCall?: (name: string) => () => void;
  /**
   * A note from the harness itself for the next tool result (the main turn's
   * "they haven't heard from you" nudge), or undefined.
   */
  takeReminder?: () => string | undefined;
  /**
   * A reminder job is running this turn; `channelId` is where the reminder
   * posts (null = the creator's DM). postMessage needs it to tell a post to
   * the job's own channel from one that would wait on a click nobody makes.
   */
  reminderJob?: {
    channelId: string | null;
    /** The job's own row, so sendAsUser &co can save a request against it. */
    id: string;
    asUserApproval: 'always' | 'ask' | 'next';
  };
  /** Answering as kyto's user account: a subagent's report wakes it, too. */
  asUserAccount?: boolean;
  /**
   * Nobody is watching this run (a reminder firing, a subagent inside another
   * turn). An MCP tool whose rule is `ask` then goes to the reviewer alone
   * instead of a button (no watchdog to hold open while a person who may be
   * asleep decides): what it approves runs, the rest is refused.
   */
  unattended?: boolean;
  /**
   * The owner put `--no-redact` on THIS turn's message: kyto's inbox is read
   * without stripping login links and codes. Passed only by the main turn —
   * a subagent gets the parent's message, so this is never derived from it.
   */
  unredactedEmail?: boolean;
}): Promise<BuiltTools> {
  const authorUserId = message.author.userId;
  const isOwner =
    Boolean(env.OWNER_USER_ID) && authorUserId === env.OWNER_USER_ID;
  // Acting AS the asker, from their own Slack account: anyone who can connect
  // one (the tool hands back a connect link until they do), plus the owner's env
  // token from before grants existed.
  const canActAsSelf =
    slackOauthConfigured() || (Boolean(env.SLACK_USER_TOKEN) && isOwner);
  // One per run, shared by the three as-you tools: a 'next run only' approval
  // covers every action of THIS run, though it is spent on the first.
  const asUserRun = reminderJob
    ? { approval: reminderJob.asUserApproval, reminderId: reminderJob.id }
    : undefined;
  const agentMailKey = env.AGENTMAIL_API_KEY;
  const redactEmail = !(unredactedEmail && isOwner);

  // Where this turn is happening, and which channel groups that channel is in.
  // Both the memory tools and the MCP toolset are scoped by it: a memory the
  // owner promoted into this channel is readable here, and a server somebody
  // shared with this channel (or with a group it belongs to) is callable here.
  // Resolved ONCE — two tool families needing the same lookup is not a reason to
  // make the same query twice a turn.
  const channelId = channelIdFromThreadId(thread.id);
  const [channelGroupIds, { memory: memoryMode }] = await Promise.all([
    listGroupIdsForChannel(channelId).catch((error: unknown) => {
      logger.warn({ channelId, err: error }, '[channel-groups] lookup failed');
      return [] as string[];
    }),
    // The thread's `--NO-MEMORY` (lib/flags), read here so a subagent or a
    // reminder in the thread drops the memory tools too.
    threadModelChoice(thread.id),
  ]);
  const memoriesOff = memoryMode === 'off';
  const memoryActor = { authorUserId, channelGroupIds, channelId, isOwner };

  // Images the model loaded with viewImage this turn, waiting to be injected
  // into the conversation as a user message on the next step (drainImages).
  const pendingImages: ImageInput[] = [];

  // Background-process trio shares one in-turn handle map; built before `core`
  // so the bash tool can share it and auto-background a command that runs long.
  // It gets the same `github` principal as the other shells: a detached command
  // outlives the turn, so its GitHub write has to be authorized at START time.
  const background = backgroundProcessTools({
    extendAttemptDeadline,
    getSandboxContext,
    messageWaiting,
    github: { isOwner, threadId: thread.id, userId: authorUserId },
    // Nobody to wake for an unattended run, and a `!secret` turn's wake would
    // answer in public what was asked in private.
    ...(unattended || secret
      ? {}
      : { wake: { asUserAccount, message, thread } }),
  });

  // What this turn has read, for the read-before-write rule (tools/sandbox).
  const fileReads = createFileReads();
  const canvasTurn: CanvasTurn = {
    askerUserId: authorUserId,
    opened: new Map(),
    seen: new Map(),
    threadId: thread.id,
  };
  // The app isn't in a conversation answered as kyto's user account, and every
  // file it tried to post there was channel_not_found (#408).
  const sender = asUserAccount ? { fromUserAccount: true } : {};

  // A sandbox file, stat-checked, whose bytes go to a Slack upload URL from
  // the SANDBOX (never through kyto's heap). Shared by uploadFile (as kyto)
  // and sendAsUser (the asker's own token gets the URL, #187).
  const stageSandboxFile = async ({
    filename,
    path,
  }: {
    filename?: string;
    path: string;
  }): Promise<{
    filename: string;
    send: (uploadUrl: string) => Promise<void>;
    size: number;
  }> => {
    const sandboxContext = getSandboxContext();
    const { session, sessionWorkDir } = sandboxContext;
    const sandboxPath = nodePath.normalize(
      path.startsWith('/') ? path : nodePath.join(sessionWorkDir, path)
    );
    if (
      sandboxPath !== sessionWorkDir &&
      !sandboxPath.startsWith(`${sessionWorkDir}/`)
    ) {
      throw new Error('Only files in the workspace can be sent to Slack.');
    }
    const resolvedFilename =
      filename ?? nodePath.basename(sandboxPath) ?? 'artifact';
    // Tool calls in one step run together, so an upload sent alongside
    // the bash that builds its file read it before it existed (six
    // misses in one user's threads). Give a sibling a moment to write it.
    let size = await session.fileSize({ path: sandboxPath });
    const deadline = Date.now() + UPLOAD_WAIT_MS;
    while (size === null && Date.now() < deadline) {
      // biome-ignore lint/performance/noAwaitInLoops: a poll: look, then wait.
      await Bun.sleep(UPLOAD_POLL_MS);
      size = await session.fileSize({ path: sandboxPath });
    }
    if (size === null) {
      throw new Error(`Could not find file: ${path}`);
    }
    if (size > MAX_UPLOAD_BYTES) {
      const mb = Math.round(size / (1024 * 1024));
      const limitMb = Math.round(MAX_UPLOAD_BYTES / (1024 * 1024));
      throw new Error(
        `That file is ${mb} MB, over Slack's ${limitMb} MB upload limit, so I can't send it to Slack. Split it into smaller parts, or host it somewhere and share a link.`
      );
    }
    return {
      filename: resolvedFilename,
      send: async (uploadUrl) => {
        // -T streams the file (--data-binary reads it whole into a
        // 1 GB sandbox); -X POST is the method Slack wants.
        const { exitCode, stderr, stdout } = await session.run({
          command: `curl -sS -T ${shellQuote(sandboxPath)} -X POST -H 'Content-Type: application/octet-stream' -w '\\n%{http_code}' ${shellQuote(uploadUrl)}`,
        });
        const [received = '', status = ''] = stdout.trim().split('\n');
        if (exitCode !== 0 || status !== '200') {
          throw new Error(
            `Sending ${resolvedFilename} to Slack failed (curl exit ${exitCode}, HTTP ${status || 'none'}): ${(stderr || received).trim().slice(0, 300)}`
          );
        }
        // Slack accepts a body shorter than promised, and an
        // unfinished upload expires by itself; a published truncated
        // file does not, so check before it is completed.
        const bytes = UPLOAD_RECEIVED.exec(received.trim())?.[1];
        if (bytes !== String(size)) {
          throw new Error(
            `${resolvedFilename} didn't arrive whole (Slack got ${bytes ?? 'an unknown number of'} of ${size} bytes; did it change while uploading?). Nothing was posted; try again.`
          );
        }
      },
      size,
    };
  };

  const githubAccess = githubAccessTools({ isOwner, userId: authorUserId });

  const core: ToolSet = {
    bash: bashTool({
      background,
      extendAttemptDeadline,
      getSandboxContext,
      github: { isOwner, threadId: thread.id, userId: authorUserId },
    }),
    // Always visible (owner's call 2026-12-23, #377): bash hands out a job id by
    // itself once a command passes a minute, and adding these to the tools at
    // that moment threw the whole cached conversation away.
    getProcessOutput: background.getProcessOutput,
    killProcess: background.killProcess,
    codeMode: codeModeTool({
      getSandboxContext,
      github: { isOwner, threadId: thread.id, userId: authorUserId },
    }),
    readFile: readFileTool({ getSandboxContext, reads: fileReads }),
    writeFile: writeFileTool({ getSandboxContext, reads: fileReads }),
    editFile: editFileTool({ getSandboxContext, reads: fileReads }),
    grep: grepTool({ getSandboxContext }),
    glob: globTool({ getSandboxContext }),
    wait: waitTool({
      extendAttemptDeadline,
      getSandboxContext,
      messageWaiting,
    }),
    // Core (owner's call 2026-12-23, #413): hidden, it was forgotten, and "I'll
    // do it when the quota resets" ended the turn with nothing scheduled.
    // Nobody to wake for an unattended run (a subagent, a reminder job), and a
    // `!secret` turn's wake would answer in public what was asked in private.
    ...(unattended || secret
      ? {}
      : {
          wake: wakeTool({
            asUserAccount,
            authorUserId,
            messageId: message.id,
            thread,
          }),
        }),
    react: reactTool({ bot }),
    unreact: unreactTool({ bot }),
    findUsers: findUsersTool(),
    getUser: getUserTool({ getSandboxContext }),
    postMessage: postMessageTool({
      asUserAccount,
      authorUserId,
      bot,
      currentThreadId: thread.id,
      extendAttemptDeadline,
      isOwner,
      ...(reminderJob ? { reminderJob } : {}),
    }),
    now: nowTool({
      askerTimezone: () =>
        bot.getUser(authorUserId).then((author) => author.timezone),
    }),
    // A live checklist in the thread: not for the user account, which posts
    // like a person, nor for a run nobody watches (a subagent, a reminder).
    ...(asUserAccount || unattended ? {} : { todo: todoTool({ thread }) }),
    getFile: getFileTool({
      askerUserId: authorUserId,
      asUserAccount,
      currentThreadId: thread.id,
      getSandboxContext,
    }),
    viewImage: viewImageTool({
      getSandboxContext,
      pushImage: (image) => pendingImages.push(image),
    }),
    joinThread: joinThreadTool({ thread }),
    leaveThread: leaveThreadTool({ thread }),
    getPermalink: getPermalinkTool({ askerUserId: authorUserId, thread }),
    fetchUrl: fetchUrlTool({
      getSandboxContext,
      threadId: secret ? undefined : thread.id,
    }),
    // Keyed off the constant: the stop condition that makes a skip terminal
    // matches on this exact name (see streamAttempt).
    [SKIP_TOOL_NAME]: skipTool({ threadId: thread.id }),
    // CORE: it has to be called before the answer, and a round trip to load it
    // would put the thinking card on screen first. Not for a run nobody reads.
    ...(onOutputOnly
      ? { outputOnly: outputOnlyTool({ onOutputOnly, threadId: thread.id }) }
      : {}),
    // `--NO-MEMORY` hides every memory, so it can't be one `fetch` away.
    ...(memoriesOff
      ? {}
      : {
          saveMemory: saveMemoryTool(memoryActor),
          fetchMemory: fetchMemoryTool(memoryActor),
          editMemory: editMemoryTool(memoryActor),
        }),
    listThreads: listThreadsTool({
      askerUserId: authorUserId,
      currentThreadId: thread.id,
    }),
    readConversationHistory: readConversationHistoryTool({
      askerUserId: authorUserId,
      asUserAccount,
      currentThreadId: thread.id,
    }),
    getChannelInfo: getChannelInfoTool({
      askerUserId: authorUserId,
      currentThreadId: thread.id,
    }),
    searchSlack: searchSlackTool({ message }),
    // Core: its whole point is being faster than starting a sandbox, and a
    // loadTools step first would spend that.
    runJs: runJsTool(),
    searchWeb: searchWebTool({ apiKey: env.EXA_API_KEY }),
    loadSkill: loadSkillTool({ skills: await listSkills() }),
    uploadFile: uploadFileTool({
      upload: async ({ filename, path, title }) => {
        const { session, sessionWorkDir } = getSandboxContext();
        const sandboxPath = nodePath.normalize(
          path.startsWith('/') ? path : nodePath.join(sessionWorkDir, path)
        );
        const size = sandboxPath.startsWith(`${sessionWorkDir}/`)
          ? await session.fileSize({ path: sandboxPath })
          : null;
        // #254: a 1.7 GB VM image was split by hand, uploaded in parts and
        // explained in prose. Over Slack's limit it is split HERE, each part
        // sent like any upload, with the line that joins and checks them.
        if (size !== null && size > MAX_UPLOAD_BYTES) {
          const name = nodePath.basename(filename ?? sandboxPath);
          const partsDir = `${sandboxPath}.parts`;
          const split = await session.run({
            command: `set -e; rm -rf ${shellQuote(partsDir)}; mkdir -p ${shellQuote(partsDir)}; split -b ${SPLIT_PART_BYTES} -d -a 2 ${shellQuote(sandboxPath)} ${shellQuote(`${partsDir}/${name}.part-`)}; sha256sum ${shellQuote(sandboxPath)} | cut -d' ' -f1; ls ${shellQuote(partsDir)}`,
          });
          const [hash, ...parts] = split.stdout.trim().split('\n');
          if (split.exitCode !== 0 || !hash || parts.length === 0) {
            throw new Error(
              `Splitting ${name} for upload failed (exit ${split.exitCode}): ${split.stderr.trim().slice(0, 300)}. The disk may be full; free space and try again.`
            );
          }
          try {
            const files = await Promise.all(
              parts.map((part) =>
                stageSandboxFile({ path: `${partsDir}/${part}` })
              )
            );
            const restore = `cat ${parts.map((part) => shellQuote(part)).join(' ')} > ${shellQuote(name)} && echo '${hash}  ${name}' | sha256sum -c`;
            // Slack takes at most 10 files per message.
            for (
              let index = 0;
              index < files.length;
              index += MAX_FILES_PER_POST
            ) {
              // biome-ignore lint/performance/noAwaitInLoops: posted in order.
              await thread.post({
                ...sender,
                files: files.slice(index, index + MAX_FILES_PER_POST),
                markdown:
                  index === 0
                    ? `${title ?? name}: ${Math.round(size / BYTES_PER_MB)} MB, over Slack's per-file limit, so it is in ${parts.length} parts. Download them all into one folder, then run:\n\`\`\`\n${restore}\n\`\`\`\n(sha256 of the whole file: \`${hash}\`)`
                    : `${title ?? name}, parts continued`,
              });
            }
          } finally {
            await Promise.resolve(
              session.run({ command: `rm -rf ${shellQuote(partsDir)}` })
            ).catch(() => undefined);
          }
          return {
            filename: name,
            parts: parts.length,
            sha256: hash,
            uploaded: true,
          };
        }
        const file = await stageSandboxFile({ filename, path });
        await thread.post({
          ...sender,
          files: [file],
          markdown: title ?? file.filename,
        });
        return { filename: file.filename, uploaded: true };
      },
    }),
  };

  const ttsAvailable = Boolean(
    env.HACKCLUB_REPLICATE_API_KEY || env.GEMINI_API_KEY
  );

  // kyto's logged-in Slack, OWNER ONLY (owner's call, 2026-10-02): through it
  // the model can read everything kyto's user account can, DMs included.
  const slackBrowser =
    isOwner && slackBrowserAvailable()
      ? slackBrowserTool({ asUserAccount, thread })
      : undefined;

  // Deferred: registered but hidden until loadTools names them.
  const deferred: Record<string, Tool> = {
    listSkills: listSkillsTool(),
    fetchUrls: fetchUrlsTool({
      getSandboxContext,
      threadId: secret ? undefined : thread.id,
    }),
    // Deferred 2026-11-22: not one call in the month before (1,249 turns).
    ...(memoriesOff
      ? {}
      : {
          attachMemoryFiles: attachMemoryFilesTool({
            ...memoryActor,
            getSandboxContext,
          }),
          deleteMemory: deleteMemoryTool(memoryActor),
          detachMemoryFiles: detachMemoryFilesTool(memoryActor),
          restoreMemory: restoreMemoryTool(memoryActor),
          restoreMemoryFiles: restoreMemoryFilesTool({
            ...memoryActor,
            getSandboxContext,
          }),
        }),
    ...(escalation
      ? {
          [UPGRADE_TOOL_NAME]: upgradeModelTool({
            escalation,
            threadId: thread.id,
            userId: authorUserId,
          }),
        }
      : {}),
    // Deferred 2026-10-08: none of the three was called once in 436 turns.
    deleteFile: deleteFileTool({ getSandboxContext }),
    fileStat: fileStatTool({ getSandboxContext }),
    analyzeData: analyzeDataTool({ getSandboxContext }),
    ...(unattended
      ? {}
      : {
          submitFeedback: submitFeedbackTool({
            bot,
            threadId: thread.id,
            userId: authorUserId,
          }),
        }),
    ...(unattended || secret
      ? {}
      : {
          listWakes: listWakesTool({ thread }),
          cancelWake: cancelWakeTool({ authorUserId, isOwner, thread }),
        }),
    summarizeThread: summarizeThreadTool({
      askerUserId: authorUserId,
      bot,
      threadId: thread.id,
    }),
    // Deferred 2026-10-06 (issue #36): each was called in ≤1% of 390 turns but
    // its schema rode along in every prompt — with the rest of these, ~15k of
    // the ~50k characters of always-on tool schema. Jev preloads them when a
    // turn is about them (lib/ai/tool-preload).
    focusMode: focusModeTool({ thread }),
    canvasRead: canvasReadTool({ turn: canvasTurn }),
    canvasWrite: canvasWriteTool({ thread, turn: canvasTurn }),
    canvasEdit: canvasEditTool({ turn: canvasTurn }),
    canvasList: canvasListTool({ askerUserId: authorUserId, thread }),
    deploySite: deploySiteTool({
      getSandboxContext,
      isOwner,
      userId: authorUserId,
    }),
    listSites: listSitesTool(),
    // Absent until kyto has its own account on the owner's Orchard.
    ...(hostingEnabled()
      ? hostingTools({
          getSandboxContext,
          threadId: thread.id,
          userId: authorUserId,
        })
      : {}),
    removeSite: removeSiteTool({ isOwner, userId: authorUserId }),
    siteStats: siteStatsTool({ isOwner, userId: authorUserId }),
    scheduleReminder: scheduleReminderTool({ message }),
    scheduleRecurringReminder: scheduleRecurringReminderTool({ message }),
    scheduleEventReminder: scheduleEventReminderTool({ message }),
    listReminders: listRemindersTool({ message }),
    editReminder: editReminderTool({ message }),
    cancelReminder: cancelReminderTool({ message }),
    pauseReminder: pauseReminderTool({ message }),
    resumeReminder: resumeReminderTool({ message }),
    revokeReminderPostPermission: revokeReminderPostPermissionTool({
      message,
    }),
    generateImage: generateImageTool({
      getSandboxContext,
      pushImage: (image) => pendingImages.push(image),
      upload: async ({ bytes, mediaType, index, total }) => {
        const filename = `kyto-image-${index + 1}.${mediaType.split('/').at(1) ?? 'png'}`;
        await thread.post({
          ...sender,
          files: [{ data: bytes, filename }],
          markdown:
            total > 1 ? `Generated image ${index + 1}` : 'Generated image',
        });
      },
    }),
    getUsergroup: getUsergroupTool(),
    copyFromThread: copyFromThreadTool({
      askerUserId: authorUserId,
      currentThreadId: thread.id,
      getSandboxContext,
    }),
    getProxies: getProxiesTool({ getSandboxContext }),
    findChannels: findChannelsTool(),
    readUserActivity: readUserActivityTool({ message }),
    getChannelsInfo: getChannelsInfoTool({
      askerUserId: authorUserId,
      currentThreadId: thread.id,
    }),
    findImages: findImagesTool({ askerUserId: authorUserId, thread }),
    ...browserTools({
      asUserAccount,
      getSandboxContext,
      pushImage: (image) => pendingImages.push(image),
      ...(secret ? {} : { thread }),
    }),
    runBackgroundProcess: background.runBackgroundProcess,
    canvasDelete: canvasDeleteTool({ turn: canvasTurn }),
    auditGithubRepos: auditGithubReposTool(),
    lookupEmoji: lookupEmojiTool(),
    matchEmoji: matchEmojiTool({ getSandboxContext }),
    embed: embedTool({ requestedBy: authorUserId, thread }),
    removeEmbed: removeEmbedTool(),
    slackDocs: slackDocsTool(),
    createChannel: createChannelTool(),
    joinChannel: joinChannelTool({ authorUserId }),
    inviteToChannel: inviteToChannelTool({ authorUserId, isOwner }),
    ...Object.fromEntries(
      Object.entries(codeChannelTools({ isOwner, message, thread })).map(
        ([name, codeTool]) => [name, codeTool]
      )
    ),
    setChannelTopic: setChannelTopicTool({ authorUserId, isOwner, thread }),
    bookmarkLink: bookmarkLinkTool({ thread }),
    withdrawApproval: withdrawApprovalTool({ authorUserId }),
    pinMessage: pinMessageTool({ asUserAccount, authorUserId, thread }),
    unpinMessage: unpinMessageTool({ asUserAccount, authorUserId, thread }),
    poll: pollTool({ authorUserId, isOwner, thread }),
    npsSurvey: npsSurveyTool({ authorUserId, isOwner, thread }),
    npsResults: npsResultsTool({ authorUserId, isOwner, thread }),
    closeNpsSurvey: closeNpsSurveyTool({ authorUserId, isOwner, thread }),
    askQuestion: askQuestionTool({ extendAttemptDeadline, thread }),
    mermaid: mermaidTool({ asUserAccount, thread }),
    // Everyone else runs `gh` through bash (owner's call 2026-12-23, #377):
    // loading this mid-turn threw the cached conversation away, and kyto then
    // used bash anyway. Kevinton's allowlist still names it.
    ...(env.GH_TOKEN && authorUserId === KEVINTON_USER_ID
      ? {
          gh: ghTool({
            getSandboxContext,
            isOwner,
            threadId: thread.id,
            userId: authorUserId,
          }),
        }
      : {}),
    ...(env.GH_TOKEN
      ? {
          listGithubRepoClaims: githubAccess.listGithubRepoClaims,
          releaseGithubRepo: githubAccess.releaseGithubRepo,
          setGithubRepoEditors: githubAccess.setGithubRepoEditors,
        }
      : {}),
    ...(env.SITES_ENABLED
      ? {
          slackScript: slackScriptTool({
            getSandboxContext,
            github: { isOwner, threadId: thread.id, userId: authorUserId },
          }),
        }
      : {}),
    ...(subagentAttempt
      ? (() => {
          const subagent = runSubagentTool({
            buildTools,
            asUserAccount,
            extendAttemptDeadline,
            getSandboxContext,
            guardCodeTool,
            bot,
            message,
            thread,
          });
          return {
            runSubagent: subagent.runSubagent,
            checkSubagent: subagent.checkSubagent,
          };
        })()
      : {}),
    ...(ttsAvailable
      ? {
          textToSpeech: textToSpeechTool({
            upload: async ({ data, filename }) => {
              await thread.post({
                ...sender,
                files: [{ data: new Uint8Array(data), filename }],
                markdown: 'Generated audio',
              });
            },
          }),
        }
      : {}),
    ...(agentMailKey
      ? {
          sendEmail: sendEmailTool({ apiKey: agentMailKey }),
          checkInbox: checkInboxTool({
            apiKey: agentMailKey,
            redact: redactEmail,
          }),
          readEmail: readEmailTool({
            apiKey: agentMailKey,
            redact: redactEmail,
          }),
          replyEmail: replyEmailTool({ apiKey: agentMailKey }),
        }
      : {}),
    // Open to EVERYONE (owner's call, 2026-08-06: "no, should work for
    // everyone"), not gated like the other outward paths. It does post a file
    // into a channel kyto was not invoked in, so the rails that remain are the
    // ones in the tool: a strict name pattern (no control token is even
    // representable), Slack's own 128KB cap, `neutralizeBroadcast` on the
    // comment because `filesUploadV2` bypasses `ThreadHandle.post`, and a
    // journal line naming the Slack user who asked — the CHANNEL only ever sees
    // "kyto", so that log line is the whole audit trail.
    ...(env.EMOJI_REQUEST_CHANNEL || emojiUploadConfigured()
      ? {
          submitEmoji: submitEmojiTool({
            getSandboxContext,
            requestedBy: authorUserId,
            ...(env.EMOJI_REQUEST_CHANNEL
              ? { channelId: env.EMOJI_REQUEST_CHANNEL }
              : {}),
          }),
        }
      : {}),
    // Registration is the owner's alone: a skill is prompt text every turn
    // loads.
    ...(isOwner
      ? {
          ...manageSkillsTools({ userId: authorUserId }),
        }
      : {}),
    ...(slackBrowser
      ? {
          slackBrowser: slackBrowser.tool,
        }
      : {}),
    // Open to everyone, but the tool only lets a non-owner remove an emoji they
    // themselves asked kyto to add (emoji_submissions); the owner may remove
    // any. Every emoji goes in under kyto's one account and Slack only lets the
    // adding account remove one, so the requester-record is what keeps "remove
    // your own" from becoming "anyone deletes anything" (owner's call 2026-10-23).
    ...(emojiUploadConfigured()
      ? {
          removeEmoji: removeEmojiTool({ isOwner, requestedBy: authorUserId }),
        }
      : {}),
    ...(canActAsSelf
      ? {
          sendAsUser: sendAsUserTool({
            asUserRun,
            authorUserId,
            extendAttemptDeadline,
            isOwner,
            stageFile: stageSandboxFile,
            thread,
            unattended,
          }),
          editAsUser: editAsUserTool({
            asUserRun,
            authorUserId,
            extendAttemptDeadline,
            isOwner,
            thread,
            unattended,
          }),
          deleteAsUser: deleteAsUserTool({
            asUserRun,
            authorUserId,
            extendAttemptDeadline,
            thread,
            unattended,
          }),
        }
      : {}),
  };

  // The requesting user's own remote MCP servers (added from App Home), PLUS any
  // server somebody has shared into this channel or into a group this channel
  // belongs to. All deferred behind loadTools.
  const [ownServers, sharedServers] = await Promise.all([
    listMcpServers(authorUserId).catch((error: unknown) => {
      logger.warn({ err: error, userId: authorUserId }, '[mcp] listing failed');
      return [];
    }),
    listSharedMcpServers({ channelId, groupIds: channelGroupIds }).catch(
      (error: unknown) => {
        logger.warn({ channelId, err: error }, '[mcp] shared listing failed');
        return [];
      }
    ),
  ]);
  // A server signed in with OAuth gets its (refreshed) access token here; a
  // shared one runs on its owner's sign-in, as with a pasted token.
  const servers = withBuiltinMcpServers(
    await Promise.all(
      resolveTurnMcpServers({
        own: ownServers,
        shared: sharedServers,
      }).map(async (entry) => ({
        ...entry,
        server: await withMcpOauth(entry.server),
      }))
    )
  );
  // An unattended run has nobody to click, so the reviewer alone decides
  // (owner's call 2026-12-19): what it approves runs, the rest is refused.
  // Kevinton gets neither: it never acts for anyone (GATING.md).
  let requestPermission: McpPermissionRequest | undefined;
  if (unattended && authorUserId !== KEVINTON_USER_ID) {
    requestPermission = ({ abortSignal: _abortSignal, args, ...gate }) =>
      reviewUnattendedMcpCall({
        approverUserId: authorUserId,
        args,
        gate,
        ...(mcpIntent === undefined ? {} : { intent: mcpIntent }),
        thread,
      });
  } else if (!unattended) {
    requestPermission = ({ abortSignal, args, ...gate }) =>
      requestMcpPermission({
        abortSignal,
        approverUserId: authorUserId,
        args,
        extendAttemptDeadline,
        gate,
        thread,
      });
  }
  const mcp = await buildMcpTools({
    logger,
    redactEmail,
    // The person SPEAKING decides an `ask`, even on a server someone else shared
    // into the room — the owner's call (2026-08-21): "if person a adds and say
    // write tool need ask, then person b can call kyto and for a write tool,
    // person b can also approve it". What person B cannot do is change person
    // A's standing rules; that check lives in features/mcp-permissions.
    requestPermission,
    servers,
  });
  for (const [name, mcpTool] of Object.entries(mcp.tools)) {
    deferred[name] = mcpTool;
  }

  // Anything this thread already loaded stays loaded (see lib/ai/loaded-tools).
  // A `!secret` turn answers in ONE ephemeral to the asker. Every tool below
  // puts something visible in the channel (a post, an image, a reaction, a pin,
  // a subagent's plan message, a new channel), so on a secret turn it would
  // announce — or simply publish — what was asked in private.
  if (secret) {
    for (const name of PUBLIC_POSTING_TOOLS) {
      delete core[name];
      delete deferred[name];
    }
  }

  // Deferral is a trade: a deferred tool's schema stays out of the cached
  // prefix, but reaching it costs an extra round trip (loadTools, then the call
  // itself) — and the round trip is billed at full price while the schema would
  // have been a cached read. Which way that trade lands is an empirical
  // question nobody has data for, so every turn now records what was loaded,
  // what was actually CALLED, and what was loaded and then never used. Read it
  // back from the container logs (Coolify) with `grep '\[tools\] turn summary'`:
  // a deferred tool that is always loaded and always used should be promoted
  // into `core`; a core tool that never appears in `coreUsed` should be
  // deferred.
  const usage = new Map<string, number>();
  const slackReads = new Map<string, { at: number; result: unknown }>();
  let slackCalls = 0;
  let totalCalls = 0;
  let running = 0;
  const loadedNames = new Set<string>();
  const preloadedNames = new Set<string>();
  let loadToolsCalls = 0;
  const checkpointsPassed = new Set<number>();
  const earlierSearches: { query: string; words: Set<string> }[] = [];
  const trackUse = <T extends Tool>(name: string, entry: T): T => {
    const original = entry.execute;
    if (typeof original !== 'function') {
      return entry;
    }
    const guard = CODE_TOOLS.has(name) ? guardCodeTool : undefined;
    return {
      ...entry,
      execute: async (input: never, options: never) => {
        usage.set(name, (usage.get(name) ?? 0) + 1);
        totalCalls += 1;
        if (maxToolCalls !== undefined && totalCalls > maxToolCalls) {
          return {
            error: `Not run: this run has made ${maxToolCalls} tool calls, its limit. Stop working now and write your answer with what you have, saying plainly what is left undone (the person can ask you to continue).`,
            success: false,
          };
        }
        // `fresh` is a page being watched: the earlier copy is what it is not
        // asking for.
        const asked: unknown = input;
        const fresh =
          typeof asked === 'object' &&
          asked !== null &&
          'fresh' in asked &&
          asked.fresh === true;
        const readKey =
          REUSED_READ_TOOLS.has(name) && !fresh
            ? `${name} ${JSON.stringify(input) ?? ''}`
            : undefined;
        const earlier = readKey ? slackReads.get(readKey) : undefined;
        if (earlier && Date.now() - earlier.at < SLACK_READ_REUSE_MS) {
          const note = `Repeated ${name === 'searchWeb' || name === 'searchSlack' ? 'search' : 'call'}: same ${name} input as earlier this turn, so this is that result again, not a fresh one. Use it; don't repeat the call.`;
          return typeof earlier.result === 'object' &&
            earlier.result !== null &&
            !Array.isArray(earlier.result)
            ? { ...earlier.result, repeated: note }
            : { repeated: note, result: earlier.result };
        }
        if (EFFECT_TOOLS.has(name)) {
          slackReads.clear();
        }
        if (SLACK_READ_TOOLS.has(name)) {
          slackCalls += 1;
          if (slackCalls > SLACK_TOOL_BUDGET) {
            return {
              error: `Not run: this turn already made ${SLACK_TOOL_BUDGET} Slack lookups. Narrow down (a specific channel, a date range, one search with modifiers) and answer from what you have.`,
              success: false,
            };
          }
        }
        const refusal =
          (SHELL_INPUT[name] &&
          exposesShell(shellText({ field: SHELL_INPUT[name], input }))
            ? SHELL_TUNNEL_REFUSAL
            : undefined) ??
          (await refuseBorrowed?.({ input, toolName: name })) ??
          (await guard?.({ input, toolName: name }));
        if (refusal) {
          return { error: refusal, success: false };
        }
        // What the tool hands back is what the model reads next and what the
        // plan card shows: a secret that surfaces in one is stripped here, once,
        // for every tool including MCP ones (lib/redact).
        // A thrown error reaches the model as text too (an MCP server's or a
        // CLI's message can quote a credential), so it is scrubbed the same way.
        const repeat = EFFECT_TOOLS.has(name)
          ? repeatedEffect({ input, threadId: thread.id, tool: name })
          : undefined;
        if (repeat) {
          return {
            error: `Not run: this exact ${name} call (same input) already succeeded in this turn at ${repeat.at}${repeat.result ? ` → ${repeat.result}` : ''}. It is done; don't repeat it. To change it, call with different input.`,
            success: false,
          };
        }
        const finishEffect = EFFECT_TOOLS.has(name)
          ? startEffect({ input, threadId: thread.id, tool: name })
          : undefined;
        // A reworded repeat of an earlier search: the exact repeat is served
        // from the turn's copy above, this one only gets a note.
        const searched = SEARCH_TOOLS.has(name)
          ? SEARCH_INPUT.safeParse(input)
          : undefined;
        const query = searched?.success ? searched.data.query : undefined;
        let nearDuplicate: string | undefined;
        if (query) {
          const words = new Set(
            query
              .toLowerCase()
              .split(/[^\p{L}\p{N}]+/u)
              .filter((word) => word.length > 1)
          );
          const similar = earlierSearches.find((earlierSearch) => {
            const shared = [...words].filter((word) =>
              earlierSearch.words.has(word)
            ).length;
            const union = new Set([...words, ...earlierSearch.words]).size;
            return (
              union > 0 &&
              earlierSearch.query !== query &&
              shared / union >= NEAR_DUPLICATE_SIMILARITY
            );
          });
          if (similar) {
            nearDuplicate = `This search is nearly the same as one you already ran ("${similar.query}"). Rewording a query rarely finds anything new: if those results didn't answer it, search a different angle (another term, the channel or person who'd know, the source itself), or answer from what you have.`;
          }
          earlierSearches.push({ query, words });
        }
        const checkpoint = TOOL_CALL_CHECKPOINTS.find(
          (at) => totalCalls >= at && !checkpointsPassed.has(at)
        );
        if (checkpoint) {
          checkpointsPassed.add(checkpoint);
        }
        const budget = checkpoint
          ? `[From kyto's harness, not from a person: ${totalCalls} tool calls so far this turn${maxToolCalls ? `, of ${maxToolCalls}` : ''}. If what you've found already answers the question, stop and answer now. If not, say in one line what is still missing, and go straight for that.]`
          : undefined;
        const toolDone = trackToolCall?.(name);
        running += 1;
        try {
          const result = await original(input, options);
          if (readKey && !isFailedResult(result)) {
            slackReads.set(readKey, { at: Date.now(), result });
          }
          finishEffect?.(isFailedResult(result) ? 'failed' : 'done', result);
          // A follow-up the author sent mid-turn, or a note from the harness,
          // rides on whichever result comes back next; a result of another
          // shape leaves it queued. `skip` never carries: it ends the turn, so
          // the model could never answer what rode on it, and the queue was
          // already drained, so no follow-up turn started either (#316).
          const carries =
            name !== 'skip' &&
            (typeof result === 'string' ||
              (typeof result === 'object' &&
                result !== null &&
                !Array.isArray(result)));
          const steering = carries ? takeSteering?.() : undefined;
          const reminder = carries ? takeReminder?.() : undefined;
          // Only once nothing else runs: two commands at once on one sandbox
          // session can lose output (readManaged).
          const jobs =
            carries && running === 1
              ? await background.takeFinished()
              : undefined;
          const sandbox = carries
            ? getSandboxContext().session.takeNotice?.()
            : undefined;
          let delivered: unknown = result;
          if (typeof result === 'string') {
            delivered = [
              result,
              sandbox,
              jobs,
              steering,
              reminder,
              nearDuplicate,
              budget,
            ]
              .filter(Boolean)
              .join('\n\n');
          } else if (
            sandbox ||
            jobs ||
            steering ||
            reminder ||
            nearDuplicate ||
            budget
          ) {
            delivered = {
              ...result,
              ...(sandbox ? { sandboxNote: sandbox } : {}),
              ...(jobs ? { finishedJobs: jobs } : {}),
              ...(steering ? { newMessages: steering } : {}),
              ...(reminder ? { reminder } : {}),
              ...(nearDuplicate ? { nearDuplicate } : {}),
              ...(budget ? { budget } : {}),
            };
          }
          return redactSecretsDeep(delivered, `tool ${name}`);
        } catch (error) {
          finishEffect?.('failed');
          // Rethrown as-is unless a secret was found: an abort must stay an
          // abort for the loop to recognise it.
          const thrown = errorMessage(error);
          const clean = redactSecrets(thrown, `tool ${name} error`);
          throw clean === thrown ? error : new Error(clean);
        } finally {
          running -= 1;
          toolDone?.();
        }
      },
    } as T;
  };

  // Wrapped under their names: usage, the anti-coding guard, the Slack budget
  // and redaction all key on them.
  for (const [name, entry] of Object.entries(core)) {
    core[name] = trackUse(name, entry);
  }
  for (const [name, entry] of Object.entries(deferred)) {
    deferred[name] = trackUse(name, entry);
  }
  const coreNames = new Set(Object.keys(core));
  noteToolNames([...coreNames, ...Object.keys(deferred)]);
  await hydrateLoadedTools(thread.id);
  // Filtered through THIS turn's `deferred`, which is built for the person
  // speaking now — so a tool only registered for the owner, or an MCP tool from
  // someone else's server, can never be seeded onto a different user's turn
  // just because it was loaded earlier in the thread.
  // A thread that loaded a merged family ("reminders") before the families were
  // split gets that family's verbs back.
  const remembered = new Set(
    recallLoadedTools(thread.id)
      .flatMap((name) => RETIRED_FAMILIES[name] ?? [name])
      .filter((name) => deferred[name])
  );

  // Every deferred tool, active or not. This description is part of the tools
  // array, the front of the cached prompt: a catalog that dropped whatever the
  // thread had loaded changed on every load and invalidated the whole cached
  // thread on the next turn. A redundant load of an active tool is harmless.
  const catalog = Object.keys(deferred).join(', ');
  const active = new Set(Object.keys(core));
  active.add('loadTools');
  for (const name of remembered) {
    active.add(name);
  }

  // Tools the user's MCP rules keep hidden. Stated so the model can say the
  // category is switched off instead of confabulating a reason a tool it half
  // remembers is missing — hidden tools are never registered, so it has no other
  // way to know they exist.
  const hiddenNote = mcp.blocked
    .map(
      (entry) =>
        `\n(${entry.count} tool${entry.count === 1 ? '' : 's'} on the ${entry.server} MCP server are hidden by the user's own rules for ${entry.categories.join('/')}. Tell them to change it in App Home if they need one.)`
    )
    .join('');

  const loadTools = tool({
    description: `Load additional tools by name before using them (their schemas stay out of the prompt until needed). A tool you can already call needs no loading. Available: ${catalog || '(none)'}${hiddenNote}`,
    inputSchema: z.object({
      tools: z
        .array(z.string())
        .min(1)
        .describe('Deferred tool names to load.'),
    }),
    execute: ({ tools: names }) => {
      loadToolsCalls += 1;
      const loaded: string[] = [];
      const unknown: string[] = [];
      for (const name of names) {
        if (deferred[name]) {
          active.add(name);
          loaded.push(name);
          loadedNames.add(name);
        } else if (core[name]) {
          // Never "no matching tools" for one it can already call.
          loaded.push(name);
        } else {
          unknown.push(name);
        }
      }
      rememberLoadedTools(
        thread.id,
        loaded.filter((name) => deferred[name])
      );
      return Promise.resolve({
        loaded,
        summary: loaded.length
          ? `Loaded: ${loaded.join(', ')}. They usually stay available on later messages in this thread. If one comes back unavailable, load it again.`
          : 'No matching tools.',
        unknown,
        // "No matching tools" sent kyto hunting for a tool someone else's
        // turn had just used in this same thread (#404).
        ...(unknown.some((name) => name.startsWith('mcp_'))
          ? {
              why: `An mcp_ tool runs on a service somebody connected to kyto, and only for them unless they share it. ${unknown.filter((name) => name.startsWith('mcp_')).join(', ')}: not connected by the person asking (<@${authorUserId}>) nor shared with this channel${unknown.some((name) => recallLoadedTools(thread.id).includes(name)) ? ', though someone else used it in this thread' : ''}. Tell them that: they can connect it themselves in App Home, or its owner can share it with this channel there, or ask you themselves.`,
            }
          : {}),
      });
    },
  });

  const tools: ToolSet = {
    ...core,
    loadTools,
    ...Object.fromEntries(Object.entries(deferred)),
  };
  const used = (name: string) => usage.has(name);

  return {
    // Tools stay offered past a subagent's ceiling: an empty list made the
    // next call a NoSuchToolError ("Available tools: ."), which the model read
    // as a broken sandbox (#365). The refusal in `execute` says why instead.
    activeTools: () => [...active],
    close: async () => {
      const called = [...usage.keys()];
      logger.info(
        {
          coreUsed: called.filter((name) => coreNames.has(name)),
          loadToolsCalls,
          loaded: [...loadedNames],
          // Loaded and then never called: pure waste — a round trip and a schema
          // paid for nothing. A name that shows up here repeatedly means the
          // catalog description is misleading the model.
          loadedUnused: [...loadedNames].filter((name) => !used(name)),
          loadedUsed: [...loadedNames].filter((name) => used(name)),
          // Put there by Jev before the turn began. `preloadedUnused` is the
          // number that says whether its threshold is too generous.
          preloaded: [...preloadedNames],
          preloadedUnused: [...preloadedNames].filter((name) => !used(name)),
          // Carried in from an earlier turn of this thread rather than loaded
          // here — keeps the deferral measurement honest now that the set
          // survives the turn.
          remembered: [...remembered],
          userId: authorUserId,
        },
        '[tools] turn summary'
      );
      await Promise.all([mcp.close(), slackBrowser?.close()]);
    },
    drainImages: () => pendingImages.splice(0),
    mcpStatus:
      mcp.status.length === 0
        ? ''
        : `<mcp_servers>The asker's MCP servers this turn (added in App Home; their tools are in loadTools' catalog as mcp_<server>_<tool>):\n${mcp.status
            .map(({ failure, server, tools: count }) =>
              failure
                ? `- ${server}: not connected: ${failure} (fixed in App Home; it is retried automatically)`
                : `- ${server}: connected, ${count} tool${count === 1 ? '' : 's'}`
            )
            .join('\n')}</mcp_servers>`,
    // Remembered for the thread like a model's own loadTools. It used to be
    // per message, so the tools array differed between a thread's turns
    // whenever Jev's guess did — and a changed tools array throws away every
    // cached byte after it (measured 2026-10-08: such turns read 0 from cache).
    // An extra schema the thread keeps is a cached read; a reshuffle is a full
    // re-write of the thread.
    preload: (names) => {
      const added = names.filter(
        (name) => deferred[name] !== undefined && !active.has(name)
      );
      for (const name of added) {
        active.add(name);
        preloadedNames.add(name);
      }
      rememberLoadedTools(thread.id, added);
    },
    toolOrder: threadToolOrder(thread.id),
    tools,
  };
}
