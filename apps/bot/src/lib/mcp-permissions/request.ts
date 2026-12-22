import { randomUUID } from 'node:crypto';
import { getMcpServerById, hasMcpThreadGrant } from '@repo/db/queries';
import type { ThreadHandle } from '@/harness/thread';
import { mrkdwn, plainText } from '@/harness/views';
import type { McpToolGate } from '@/lib/ai/mcp';
import {
  type McpRule,
  type McpServerRules,
  parseMcpRules,
  resolveMcpRule,
} from '@/lib/ai/mcp-permissions';
import logger from '@/lib/logger';
import { reviewMcpCall } from '@/lib/mcp-permissions/review';
import { toLogError } from '@/lib/utils/error';

// The in-thread permission prompt for one MCP tool call.
//
// Shaped after lib/confirm-post: the tool BLOCKS on a real click and reports the
// true outcome, so the model says "you declined" rather than a hopeful "sent".
// Deliberately different in one way — there is NO DM fallback. A permission
// prompt only makes sense beside the call that triggered it, and if kyto cannot
// post an ephemeral into this thread then there is nobody to ask, which must fail
// closed rather than quietly proceed.

// Two buttons only (owner's call 2026-12-20: "just want accept and deny").
// Standing per-tool rules live in App Home, not on the prompt.
export const MCP_ACCEPT_ACTION = 'mcp_permission_accept';
export const MCP_DENY_ACTION = 'mcp_permission_deny';

const MCP_PERMISSION_WAIT_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 200;
const ARGS_PREVIEW_MAX = 400;

export interface McpPermissionOutcome {
  decision: 'allow' | 'deny';
}

interface Entry {
  approverUserId: string;
  expiresAt: number;
  gate: McpToolGate;
  settle: (outcome: McpPermissionOutcome | null) => void;
  /** Accept also approves the server for the rest of the thread. */
  threadable: boolean;
  threadId: string;
}

const pending = new Map<string, Entry>();

// The server-for-this-thread question that is on screen right now, per
// approver. The model often fires several calls on one server at once; each
// used to post its own prompt, so the person was asked twice for one decision.
// A call that finds one open waits on it instead of asking again.
const openServerPrompts = new Map<
  string,
  Promise<McpPermissionOutcome | null>
>();

function serverPromptKey({
  approverUserId,
  serverId,
  threadId,
}: {
  approverUserId: string;
  serverId: string;
  threadId: string;
}): string {
  return `${serverId}|${threadId}|${approverUserId}`;
}

function sweep(): void {
  const now = Date.now();
  for (const [id, entry] of pending) {
    if (entry.expiresAt <= now) {
      pending.delete(id);
      entry.settle(null);
    }
  }
}

/**
 * Read a row WITHOUT claiming it, so a click can be checked against the row's
 * approver before it consumes the row (same reasoning as confirm-post: a stranger
 * must not be able to burn a prompt the real approver still has to answer).
 */
export function peekMcpPermission(id: string):
  | {
      approverUserId: string;
      gate: McpToolGate;
      threadId: string;
      threadable: boolean;
    }
  | undefined {
  sweep();
  const entry = pending.get(id);
  return entry
    ? {
        approverUserId: entry.approverUserId,
        gate: entry.gate,
        threadId: entry.threadId,
        threadable: entry.threadable,
      }
    : undefined;
}

/**
 * The rule as it stands NOW. The toolset is built once at turn start, so the
 * gate's own `rule` is a snapshot: a standing rule saved mid-turn (a click on an
 * earlier prompt, or App Home) would otherwise keep asking for the rest of the
 * turn. A missing row or a read failure keeps the snapshot and no reviewer —
 * never opens. `review` is false for a per-tool `ask` pin: someone singled that
 * tool out to be asked about, so the person decides, not Jev.
 */
async function currentRule(gate: McpToolGate): Promise<{
  rejects: McpServerRules['reviewRejects'];
  review: boolean;
  rule: McpRule;
}> {
  const snapshot = { rejects: 'ask' as const, review: false, rule: gate.rule };
  if (gate.serverId.startsWith('builtin:')) {
    return snapshot;
  }
  try {
    const server = await getMcpServerById(gate.serverId);
    if (!server) {
      return snapshot;
    }
    const rules = parseMcpRules(server.rules);
    return {
      rejects: rules.reviewRejects,
      review: rules.review && rules.tools[gate.tool] === undefined,
      rule: resolveMcpRule({ category: gate.category, rules, tool: gate.tool }),
    };
  } catch (error) {
    logger.warn(
      { ...toLogError(error), server: gate.server, tool: gate.tool },
      '[mcp] could not re-read the tool rule'
    );
    return snapshot;
  }
}

/**
 * An unattended run (a reminder firing, a subagent) has nobody to click, so the
 * reviewer is the whole decision: what it approves runs, everything else is
 * refused. Same rule reading as a live prompt; a per-tool `ask` pin or a server
 * with the reviewer off still refuses.
 */
export async function reviewUnattendedMcpCall({
  approverUserId,
  args,
  gate,
  intent,
  thread,
}: {
  approverUserId: string;
  args: unknown;
  gate: McpToolGate;
  intent?: string;
  thread: ThreadHandle;
}): Promise<{ allowed: boolean; detail: string }> {
  const { review, rule } = await currentRule(gate);
  if (rule === 'allow') {
    return { allowed: true, detail: 'Allowed by a standing rule.' };
  }
  if (rule === 'never') {
    return {
      allowed: false,
      detail: `Not run. \`${gate.tool}\` on \`${gate.server}\` is set to NEVER run.`,
    };
  }
  if (!review) {
    return {
      allowed: false,
      detail: `Not run. ${gate.tool} on the ${gate.server} MCP server is set to ask permission first, and this run has nobody to ask (it is running unattended). Tell the user to change the rule in App Home if they want it to run here.`,
    };
  }
  const outcome = await reviewMcpCall({
    approverUserId,
    args,
    gate,
    ...(intent === undefined ? {} : { intent }),
    thread,
  });
  if (outcome === 'approved') {
    return {
      allowed: true,
      detail:
        'Allowed by the reviewer: it matches what was asked and is low-risk or was asked for explicitly.',
    };
  }
  return {
    allowed: false,
    detail:
      outcome === 'unavailable'
        ? `Not run. This run is unattended, so the reviewer decides \`${gate.tool}\` on \`${gate.server}\`, and the reviewer was unavailable, so nothing judged the call. Tell the user it was not run for that reason (not because it looked wrong), and that it can run from a live thread, where they can approve it themselves.`
        : `Not run. This run is unattended, so the reviewer decides \`${gate.tool}\` on \`${gate.server}\`, and it did not approve it: it did not look clearly asked for, or it looked risky without being explicitly requested. Tell the user what you could not do.`,
  };
}

/** Claim a row. Deleting it here is what stops a double-click running twice. */
export function takeMcpPermission(id: string):
  | {
      gate: McpToolGate;
      settle: (outcome: McpPermissionOutcome | null) => void;
    }
  | undefined {
  const entry = pending.get(id);
  if (!entry) {
    return;
  }
  pending.delete(id);
  return { gate: entry.gate, settle: entry.settle };
}

function escapeSlackText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

const CATEGORY_REASON: Record<McpToolGate['category'], string> = {
  read: 'a read',
  sensitive: 'a read that can return secrets (logs, env vars)',
  unknown: 'not classifiable — treated as a write',
  write: 'a write: it can change or destroy things',
};

function argsPreview(args: unknown): string | undefined {
  if (args === undefined || args === null) {
    return;
  }
  let text: string;
  try {
    text = JSON.stringify(args);
  } catch {
    return;
  }
  if (!text || text === '{}') {
    return;
  }
  return text.length > ARGS_PREVIEW_MAX
    ? `${text.slice(0, ARGS_PREVIEW_MAX)}…`
    : text;
}

function promptBlocks({
  args,
  gate,
  id,
  threadable,
}: {
  args: unknown;
  gate: McpToolGate;
  id: string;
  /** Accept approves the whole server for this thread, not just this call. */
  threadable: boolean;
}): unknown[] {
  const preview = argsPreview(args);
  const tool = escapeSlackText(gate.tool);
  const server = escapeSlackText(gate.server);
  // Saying whose server it is is the point on a shared one: approving here
  // spends somebody else's access, and the clicker should know that first.
  const where = gate.sharedBy
    ? `the \`${server}\` MCP server <@${gate.sharedBy}> shared with this channel (it runs on their credential)`
    : `your \`${server}\` MCP server`;
  // The thread question is about the SERVER (owner's call 2026-12-20): which
  // tool happened to come first is noise there. A per-call prompt shows the call.
  const text = threadable
    ? `:lock: Kyto wants to use ${where} in this thread.`
    : `:lock: Kyto wants to run \`${tool}\` on ${where} — ${CATEGORY_REASON[gate.category]}.${preview ? `\n\`\`\`${escapeSlackText(preview)}\`\`\`` : ''}`;
  return [
    { text: mrkdwn(text), type: 'section' },
    {
      elements: [
        {
          action_id: MCP_ACCEPT_ACTION,
          style: 'primary',
          text: plainText('Accept'),
          type: 'button',
          value: id,
        },
        {
          action_id: MCP_DENY_ACTION,
          text: plainText('Deny'),
          type: 'button',
          value: id,
        },
      ],
      type: 'actions',
    },
    {
      elements: [
        mrkdwn(
          threadable
            ? `Accept lets Kyto use ${server} here: reads, including sensitive ones like env vars and logs, just run; each write goes to Kyto's reviewer, which runs only what matches what you asked and is low-risk, or what you asked for in so many words. Per-tool rules are in Kyto's App Home.`
            : `Accept runs this one call. Per-tool rules are in Kyto's App Home.`
        ),
      ],
      type: 'context',
    },
  ];
}

/** What the model is told when the reviewer turns a call down. */
function reviewerDenied(gate: McpToolGate): string {
  return `Not run. The user approved the ${gate.server} MCP server for this thread, but Kyto's reviewer did not pass \`${gate.tool}\` with these arguments: it did not look clearly like what they asked for, or it looked risky (destructive, or returning secret values) without them asking for exactly this. Don't retry the same call. If another tool does what the user asked more narrowly (e.g. one that merges or changes one thing instead of replacing everything), use that instead. Don't reach the same risky effect another way. If you still need this call, tell the user plainly what you wanted to run, on what, and why; they can say so explicitly (e.g. "yes, run ${gate.tool} on <target>") and it will pass.`;
}

/**
 * Ask whether a call may go ahead, and BLOCK until the person answers (or the
 * wait times out / the turn aborts). Returns the outcome as the tool result
 * text, so whatever happens the model reports the truth.
 *
 * With the reviewer on, the person is asked ONCE per server per thread; after
 * their Accept the reviewer decides each call, and what it rejects is denied
 * (or, if they chose so, put to them).
 */
export async function requestMcpPermission({
  abortSignal,
  approverUserId,
  args,
  extendAttemptDeadline,
  gate,
  thread,
}: {
  abortSignal?: AbortSignal;
  approverUserId: string;
  args: unknown;
  extendAttemptDeadline?: (extraMs: number) => () => void;
  gate: McpToolGate;
  thread: ThreadHandle;
}): Promise<{ allowed: boolean; detail: string }> {
  const { rejects, review, rule } = await currentRule(gate);
  if (rule === 'allow') {
    return { allowed: true, detail: 'Allowed by a standing rule.' };
  }
  if (rule === 'never') {
    return {
      allowed: false,
      detail: `Not run. \`${gate.tool}\` on \`${gate.server}\` is set to NEVER run — don't try it again.`,
    };
  }
  const reviewed = async (): Promise<{
    allowed: boolean;
    detail: string;
  } | null> => {
    // Once the person has accepted the server here, its reads run, sensitive
    // ones (env vars, logs) included (owner's call 2026-12-20): Jev's
    // "returns secrets" caution kept turning down reads they had plainly
    // asked for. Outward, secret values are still scrubbed (lib/redact).
    if (gate.category === 'sensitive') {
      return {
        allowed: true,
        detail:
          'Allowed: a read on a server the user approved for this thread.',
      };
    }
    const outcome = await reviewMcpCall({
      approverUserId,
      args,
      gate,
      thread,
    });
    if (outcome === 'approved') {
      return {
        allowed: true,
        detail:
          'Allowed by the reviewer under the thread approval (it matches what was asked and is low-risk, or was asked for explicitly).',
      };
    }
    // Nobody judged it: put it to the person rather than report a verdict
    // that never happened (a "deny" setting is about the reviewer's NO).
    if (outcome === 'unavailable') {
      return null;
    }
    return rejects === 'deny'
      ? { allowed: false, detail: reviewerDenied(gate) }
      : null;
  };
  const key = serverPromptKey({
    approverUserId,
    serverId: gate.serverId,
    threadId: thread.id,
  });
  // Another call on this server is already asking: its answer is this one's.
  const open = review ? openServerPrompts.get(key) : undefined;
  if (open) {
    const answer = await open;
    if (answer?.decision !== 'allow') {
      return {
        allowed: false,
        detail: answer
          ? `Not run. The user denied Kyto the ${gate.server} MCP server in this thread.`
          : `Not run. The request to use ${gate.server} in this thread went unanswered.`,
      };
    }
    const verdict = await reviewed();
    if (verdict) {
      return verdict;
    }
  }
  const granted =
    review &&
    (await hasMcpThreadGrant({
      serverId: gate.serverId,
      threadId: thread.id,
      userId: approverUserId,
    }).catch(() => false));
  if (granted && !open) {
    const verdict = await reviewed();
    if (verdict) {
      return verdict;
    }
  }
  const threadable = review && !granted && !open;
  return await askPerson({
    abortSignal,
    approverUserId,
    args,
    extendAttemptDeadline,
    gate,
    key: threadable ? key : undefined,
    thread,
    threadable,
  });
}

async function askPerson({
  abortSignal,
  approverUserId,
  args,
  extendAttemptDeadline,
  gate,
  key,
  thread,
  threadable,
}: {
  abortSignal?: AbortSignal;
  approverUserId: string;
  args: unknown;
  extendAttemptDeadline?: (extraMs: number) => () => void;
  gate: McpToolGate;
  key: string | undefined;
  thread: ThreadHandle;
  threadable: boolean;
}): Promise<{ allowed: boolean; detail: string }> {
  sweep();
  if (pending.size >= MAX_ENTRIES) {
    const oldest = pending.keys().next().value;
    if (oldest) {
      const entry = pending.get(oldest);
      pending.delete(oldest);
      entry?.settle(null);
    }
  }
  let resolveOutcome: (outcome: McpPermissionOutcome | null) => void = () => {
    // replaced synchronously below; the noop guards the type only.
  };
  const outcomePromise = new Promise<McpPermissionOutcome | null>((resolve) => {
    resolveOutcome = resolve;
  });
  const id = randomUUID();
  let done = false;
  const settle = (value: McpPermissionOutcome | null) => {
    if (done) {
      return;
    }
    done = true;
    pending.delete(id);
    if (key && openServerPrompts.get(key) === outcomePromise) {
      openServerPrompts.delete(key);
    }
    resolveOutcome(value);
  };
  pending.set(id, {
    approverUserId,
    expiresAt: Date.now() + MCP_PERMISSION_WAIT_MS,
    gate,
    settle,
    threadId: thread.id,
    threadable,
  });
  if (key) {
    openServerPrompts.set(key, outcomePromise);
  }

  try {
    await thread.postEphemeral(
      approverUserId,
      threadable
        ? `Allow Kyto to use the ${gate.server} MCP server in this thread?`
        : `Allow Kyto to run ${gate.tool} on the ${gate.server} MCP server?`,
      { blocks: promptBlocks({ args, gate, id, threadable }) }
    );
  } catch (error) {
    settle(null);
    logger.warn(
      { ...toLogError(error), server: gate.server, tool: gate.tool },
      '[mcp] could not ask for permission'
    );
    return {
      allowed: false,
      detail: `Not run. \`${gate.tool}\` needs the user's permission and I could not post the request here, so there was nobody to ask. Tell them to run it from a thread I can post in, or to set a rule for it in App Home.`,
    };
  }

  // Same deal as the confirm-post gate and the `wait` tool: tell the attempt
  // watchdog this pause is deliberate, so a slow decision doesn't kill the turn.
  const releaseDeadline = extendAttemptDeadline?.(
    MCP_PERMISSION_WAIT_MS + 30_000
  );
  const timer = setTimeout(() => settle(null), MCP_PERMISSION_WAIT_MS);
  const onAbort = () => settle(null);
  abortSignal?.addEventListener('abort', onAbort, { once: true });
  const outcome = await outcomePromise.finally(() => {
    clearTimeout(timer);
    abortSignal?.removeEventListener('abort', onAbort);
    releaseDeadline?.();
  });

  if (!outcome) {
    return {
      allowed: false,
      detail: abortSignal?.aborted
        ? `Not run — interrupted before the user answered the permission request for \`${gate.tool}\`.`
        : `Not run. The permission request for \`${gate.tool}\` on \`${gate.server}\` went unanswered for ${Math.round(
            MCP_PERMISSION_WAIT_MS / 60_000
          )} minutes. Ask them again if it still needs doing.`,
    };
  }
  if (outcome.decision === 'deny') {
    return {
      allowed: false,
      detail: threadable
        ? `Not run. The user denied Kyto the ${gate.server} MCP server in this thread.`
        : `Not run. The user declined \`${gate.tool}\` on \`${gate.server}\` this time.`,
    };
  }
  return {
    allowed: true,
    detail: threadable
      ? `Allowed, and ${gate.server} is approved for the rest of this thread (the reviewer decides its calls from here).`
      : 'Allowed once.',
  };
}

/**
 * Show the outcome in place of the prompt. The prompt is a THREADED ephemeral, so
 * the replacement must carry `thread_ts` from the interaction payload — without
 * it Slack swaps the message for the viewer AND drops a second copy at the channel
 * root (the duplicate-ephemeral bug the confirm-post gate hit).
 */
export async function replaceMcpPrompt(
  raw: unknown,
  text: string
): Promise<void> {
  const payload = raw as
    | { container?: { thread_ts?: string }; response_url?: string }
    | undefined;
  const responseUrl = payload?.response_url;
  if (!responseUrl) {
    return;
  }
  const threadTs = payload?.container?.thread_ts;
  try {
    await fetch(responseUrl, {
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        replace_original: true,
        text,
        ...(threadTs ? { thread_ts: threadTs } : {}),
      }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
    });
  } catch (error) {
    logger.warn(
      toLogError(error),
      '[mcp] failed to update the permission prompt'
    );
  }
}
