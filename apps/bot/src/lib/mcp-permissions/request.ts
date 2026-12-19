import { randomUUID } from 'node:crypto';
import { getMcpServerById, hasMcpThreadGrant } from '@repo/db/queries';
import type { ThreadHandle } from '@/harness/thread';
import { mrkdwn, plainText } from '@/harness/views';
import type { McpToolGate } from '@/lib/ai/mcp';
import {
  type McpRule,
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

export const MCP_ALLOW_ONCE_ACTION = 'mcp_permission_allow_once';
export const MCP_DENY_ACTION = 'mcp_permission_deny';
export const MCP_ALLOW_ALWAYS_ACTION = 'mcp_permission_allow_always';
export const MCP_DENY_ALWAYS_ACTION = 'mcp_permission_deny_always';
export const MCP_ALLOW_THREAD_ACTION = 'mcp_permission_allow_thread';

const MCP_PERMISSION_WAIT_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 200;
const ARGS_PREVIEW_MAX = 400;

/** `pin` persists the decision as a per-tool rule; otherwise it is one call only. */
export interface McpPermissionOutcome {
  decision: 'allow' | 'deny';
  pin: boolean;
}

interface Entry {
  approverUserId: string;
  expiresAt: number;
  gate: McpToolGate;
  /** Put this call to the reviewer, for when a thread grant lands while it waits. */
  review: () => Promise<boolean>;
  settle: (outcome: McpPermissionOutcome | null) => void;
  threadId: string;
}

const pending = new Map<string, Entry>();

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
export function peekMcpPermission(
  id: string
): { approverUserId: string; gate: McpToolGate; threadId: string } | undefined {
  sweep();
  const entry = pending.get(id);
  return entry
    ? {
        approverUserId: entry.approverUserId,
        gate: entry.gate,
        threadId: entry.threadId,
      }
    : undefined;
}

/**
 * Settle every OTHER open prompt for the same tool on the same server once a
 * standing rule is saved. The model often fires several calls of one tool in
 * parallel, each with its own prompt; "Always allow" on one used to leave the
 * rest asking, which read as the rule not having saved.
 */
export function settleSiblingPrompts({
  outcome,
  serverId,
  tool,
}: {
  outcome: McpPermissionOutcome;
  serverId: string;
  tool: string;
}): number {
  let settled = 0;
  for (const [id, entry] of pending) {
    if (entry.gate.serverId === serverId && entry.gate.tool === tool) {
      pending.delete(id);
      entry.settle(outcome);
      settled += 1;
    }
  }
  return settled;
}

/**
 * A thread grant was just saved: the same person's other open prompts for that
 * server in that thread go to the reviewer, as their next call would. One it
 * passes runs; the rest keep waiting on the person.
 */
export async function reviewSiblingPrompts({
  serverId,
  threadId,
  userId,
}: {
  serverId: string;
  threadId: string;
  userId: string;
}): Promise<void> {
  const siblings = [...pending].filter(
    ([, entry]) =>
      entry.gate.serverId === serverId &&
      entry.threadId === threadId &&
      entry.approverUserId === userId
  );
  await Promise.all(
    siblings.map(async ([id, entry]) => {
      const approved = await entry.review().catch(() => false);
      // Re-checked after the await: the person may have clicked it meanwhile.
      if (approved && pending.get(id) === entry) {
        pending.delete(id);
        entry.settle({ decision: 'allow', pin: false });
      }
    })
  );
}

/**
 * The rule as it stands NOW. The toolset is built once at turn start, so the
 * gate's own `rule` is a snapshot: a standing rule saved mid-turn (a click on an
 * earlier prompt, or App Home) would otherwise keep asking for the rest of the
 * turn. A missing row or a read failure keeps the snapshot and no reviewer —
 * never opens. `review` is false for a per-tool `ask` pin: someone singled that
 * tool out to be asked about, so the person decides, not Jev.
 */
async function currentRule(
  gate: McpToolGate
): Promise<{ review: boolean; rule: McpRule }> {
  const snapshot = { review: false, rule: gate.rule };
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
  const approved = await reviewMcpCall({
    approverUserId,
    args,
    gate,
    ...(intent === undefined ? {} : { intent }),
    thread,
  });
  return approved
    ? {
        allowed: true,
        detail:
          'Allowed by the reviewer: it matches what was asked and is low-risk or was asked for explicitly.',
      }
    : {
        allowed: false,
        detail: `Not run. This run is unattended, so the reviewer decides \`${gate.tool}\` on \`${gate.server}\`, and it did not approve it: it did not look clearly asked for, or it looked risky without being explicitly requested. Tell the user what you could not do.`,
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
  /** The server lets the reviewer decide, so a thread grant means something. */
  threadable: boolean;
}): unknown[] {
  const preview = argsPreview(args);
  const tool = escapeSlackText(gate.tool);
  const server = escapeSlackText(gate.server);
  // A shared server is not the clicker's, so it is not "your" server and they
  // cannot set a standing rule on it — only the person whose credential it runs
  // on can. Saying whose it is is the point: approving a call here spends
  // somebody else's access, and the clicker should know that before they do.
  const shared = gate.sharedBy !== undefined;
  const headline = shared
    ? `:lock: Kyto wants to run \`${tool}\` on the \`${server}\` MCP server <@${gate.sharedBy}> shared with this channel — ${CATEGORY_REASON[gate.category]}. It runs on their credential.`
    : `:lock: Kyto wants to run \`${tool}\` on your \`${server}\` MCP server — ${CATEGORY_REASON[gate.category]}.`;
  return [
    {
      text: mrkdwn(
        `${headline}${preview ? `\n\`\`\`${escapeSlackText(preview)}\`\`\`` : ''}`
      ),
      type: 'section',
    },
    {
      elements: [
        {
          action_id: MCP_ALLOW_ONCE_ACTION,
          style: 'primary',
          text: plainText('Allow once'),
          type: 'button',
          value: id,
        },
        ...(threadable
          ? [
              {
                action_id: MCP_ALLOW_THREAD_ACTION,
                text: plainText('Allow in this thread'),
                type: 'button',
                value: id,
              },
            ]
          : []),
        {
          action_id: MCP_DENY_ACTION,
          text: plainText('Deny'),
          type: 'button',
          value: id,
        },
        ...(shared
          ? []
          : [
              {
                action_id: MCP_ALLOW_ALWAYS_ACTION,
                text: plainText('Always allow this tool'),
                type: 'button',
                value: id,
              },
              {
                action_id: MCP_DENY_ALWAYS_ACTION,
                style: 'danger',
                text: plainText('Never allow this tool'),
                type: 'button',
                value: id,
              },
            ]),
      ],
      type: 'actions',
    },
    {
      elements: [
        ...(threadable
          ? [
              mrkdwn(
                `"Allow in this thread": the rest of this thread's ${server} calls stop asking you and go to Kyto's reviewer, which runs only ones that match what you asked and are low-risk, or that you asked for in so many words — anything else still asks.`
              ),
            ]
          : []),
        mrkdwn(
          shared
            ? 'Only the person who shared this server can set a standing rule for it, in their Kyto App Home.'
            : '"Always" and "Never" are saved as a rule for this tool — change them any time in Kyto’s App Home.'
        ),
      ],
      type: 'context',
    },
  ];
}

/**
 * Ask the server's owner whether one call may go ahead, and BLOCK until they
 * answer (or the wait times out / the turn aborts). Returns the outcome as the
 * tool result text, so whatever happens the model reports the truth.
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
  const { review, rule } = await currentRule(gate);
  if (rule === 'allow') {
    return { allowed: true, detail: 'Allowed by a standing rule.' };
  }
  if (rule === 'never') {
    return {
      allowed: false,
      detail: `Not run. \`${gate.tool}\` on \`${gate.server}\` is set to NEVER run — don't try it again.`,
    };
  }
  const reviewThis = () =>
    reviewMcpCall({ approverUserId, args, gate, thread });
  // The reviewer only stands in for a person who has already said yes to this
  // server in this thread; before that, the first call always asks them.
  const granted =
    review &&
    (await hasMcpThreadGrant({
      serverId: gate.serverId,
      threadId: thread.id,
      userId: approverUserId,
    }).catch(() => false));
  if (granted && (await reviewThis())) {
    return {
      allowed: true,
      detail:
        'Allowed by the reviewer under the thread approval (it matches what was asked and is low-risk); no prompt was shown.',
    };
  }
  sweep();
  if (pending.size >= MAX_ENTRIES) {
    const oldest = pending.keys().next().value;
    if (oldest) {
      const entry = pending.get(oldest);
      pending.delete(oldest);
      entry?.settle(null);
    }
  }
  let settle: (outcome: McpPermissionOutcome | null) => void = () => {
    // replaced synchronously below; the noop guards the type only.
  };
  const wait = new Promise<McpPermissionOutcome | null>((resolve) => {
    settle = resolve;
  });
  const id = randomUUID();
  pending.set(id, {
    approverUserId,
    expiresAt: Date.now() + MCP_PERMISSION_WAIT_MS,
    gate,
    review: reviewThis,
    settle,
    threadId: thread.id,
  });

  try {
    await thread.postEphemeral(
      approverUserId,
      gate.sharedBy
        ? `Allow Kyto to run ${gate.tool} on the shared ${gate.server} MCP server?`
        : `Allow Kyto to run ${gate.tool} on your ${gate.server} MCP server?`,
      {
        blocks: promptBlocks({
          args,
          gate,
          id,
          threadable: review && !granted,
        }),
      }
    );
  } catch (error) {
    pending.delete(id);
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

  const outcome = await new Promise<McpPermissionOutcome | null>((resolve) => {
    let done = false;
    const finish = (value: McpPermissionOutcome | null) => {
      if (done) {
        return;
      }
      done = true;
      resolve(value);
    };
    const timer = setTimeout(() => {
      pending.delete(id);
      finish(null);
    }, MCP_PERMISSION_WAIT_MS);
    const onAbort = () => {
      clearTimeout(timer);
      pending.delete(id);
      finish(null);
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    wait.then((value) => {
      clearTimeout(timer);
      abortSignal?.removeEventListener('abort', onAbort);
      finish(value);
    });
  }).finally(() => releaseDeadline?.());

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
      detail: outcome.pin
        ? `Not run. The user set \`${gate.tool}\` on \`${gate.server}\` to NEVER run — it is blocked from now on, so don't try it again.`
        : `Not run. The user declined \`${gate.tool}\` on \`${gate.server}\` this time.`,
    };
  }
  return {
    allowed: true,
    detail: outcome.pin
      ? `Allowed, and saved as a standing rule for ${gate.tool}.`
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
