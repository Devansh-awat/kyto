import type { SandboxContext } from '@repo/ai';
import { drawnAttempts, streamAttempt, subagentSystemPrompt } from '@repo/ai';
import { corePrompt } from '@repo/ai/prompts/core';
import { stepsCostUsd } from '@repo/ai/usage-cost';
import {
  claimDueKevintonReviews,
  finishKevintonReview,
  getMcpServer,
  noteKevintonActivity,
  releaseKevintonClaim,
} from '@repo/db/queries';
import { LazySandbox } from '@repo/sandbox';
import type { ToolSet } from 'ai';
import { tool } from 'ai';
import { z } from 'zod';
import { env } from '@/env';
import type { Message } from '@/harness/types';
import { createCompactionReporter } from '@/lib/agent/compaction-card';
import { buildPrompt } from '@/lib/agent/prompt';
import { requestHints } from '@/lib/ai/hints';
import { buildMcpTools } from '@/lib/ai/mcp';
import { withMcpOauth } from '@/lib/ai/mcp-oauth';
import { buildTools } from '@/lib/ai/toolset';
import { bot } from '@/lib/chat';
import logger from '@/lib/logger';
import { redactSecretsDeep } from '@/lib/redact';
import { openSandboxProxies } from '@/lib/sandbox/proxies';
import { toLogError } from '@/lib/utils/error';
import { KEVINTON_USER_ID } from './identity';
import { kevintonSkillTools } from './skill-tools';
import { kevintonTools } from './tools';

// kevinton: kyto's after-the-fact reviewer (owner's ask, 2026-09-29, after
// coolton's). Once a thread kyto worked in has been quiet for 30 minutes, it
// runs a full, SILENT kyto turn over what happened and may do two things: file
// (or add to) an issue on kyto's public repo when kyto misbehaved or could
// clearly do better (an improvement, owner's ask 2026-10-05), and propose a
// skill (skill-tools). It never posts in the thread and never changes code —
// coolton's version opens PRs; kyto's files issues instead (owner's call).
//
// It runs as nobody: a synthetic non-owner author, so no owner-only tool is
// even registered and the GitHub write guard refuses it like any stranger.
// EVERY thread is reviewed — channels, private channels, DMs and group DMs —
// and conversation content may go into the (public) issue: both the owner's
// call, 2026-09-29. Only secret VALUES are redacted on the way out.
//
// It can read kyto's own container logs through the owner's Orchard MCP server
// (the App Home entry named KEVINTON_LOGS_MCP), cut down here to three pinned
// tools whatever that entry's own rules say: the token behind it can deploy,
// restart, exec into the pod and read env values.

// Orchard returns up to 20,000 lines per pod; 300k characters of log in one
// result would blow the review's context and bill.
const LOGS_TAIL_MAX = 2000;
const LOGS_RESULT_MAX_CHARS = 40_000;
const logsArgsSchema = z.looseObject({ tailLines: z.number().optional() });
const QUIET_MS = 30 * 60 * 1000;
const POLL_MS = 60 * 1000;
const REVIEW_TIMEOUT_MS = 15 * 60 * 1000;
const REVIEWS_PER_POLL = 2;
// A claim older than this belongs to a review that died with its instance.
// Claims are taken per POLL and reviewed one after another, so the last one
// waits behind the others; at exactly their summed timeouts a live claim went
// stale just as it finished and another instance could review it again.
const STALE_CLAIM_MS = 2 * REVIEWS_PER_POLL * REVIEW_TIMEOUT_MS;
const MAX_REVIEW_RETRIES = 2;
const failedReviews = new Map<string, number>();

// What kevinton may use, from the full toolset: everything that LOOKS, nothing
// that speaks. Posting, reacting, scheduling, emailing, deploying and every
// other outward tool are left out, which is what keeps it silent.
const LOOKING_TOOLS = [
  'bash',
  'readFile',
  'grep',
  'glob',
  'now',
  'analyzeData',
  'writeFile',
  'editFile',
  'viewImage',
  'searchWeb',
  'fetchUrl',
  'readConversationHistory',
  'listThreads',
  'summarizeThread',
  'findUsers',
  'getUser',
  'getUsergroup',
  'getChannelInfo',
  'loadSkill',
  'gh',
] as const;

const KEVINTON_NOTE = `

<kevinton>
You are kevinton, kyto's silent reviewer. You are NOT answering anyone: nobody will see your text, and you cannot post in this thread. The conversation above already happened; kyto (you, in another role) took part in it.

Lines marked \`[## — hidden from kyto's own turns]\` were written starting with \`##\` so kyto would NOT see or answer them — people use that to talk about kyto without interrupting it, and a complaint there ("it keeps replying", "that answer was wrong") is some of the most honest feedback you get. Weigh it like anything else people said back, but never treat it as a request to kyto.

Look at what kyto did — its replies, the thinking it left, errors and failed tool calls, gaps where a reply should be, what people said back — and decide whether an issue (1) or a skill change (2) is warranted, then tend the notebooks (3). Except for Hack Club program questions (2b), the common outcome for the first two is NEITHER; doing nothing is a good review.

1. An ISSUE on kyto's repo, for one of two things:
   a. a real DEFECT in kyto itself: it stopped mid-turn or went silent, a tool errored or misbehaved, a wrong or broken behaviour people pushed back on, a loop, a refusal it should not have made. Not for a person's mistake, a third-party outage, or a one-off model slip.
   b. an IMPROVEMENT this conversation showed kyto needs, even though nothing broke: a capability people asked for or clearly needed, a tool that took five calls for what should be one, a workaround kyto or a person had to invent, a slow or wasteful path (needless sandbox spin-ups, repeated lookups), a reply style or UX friction people reacted to, a missing piece in an existing feature. It must be grounded in what actually happened here and concrete enough to build — not a generic wishlist item. Title it \`[kevinton] improvement: …\`.
2. SKILLS: what kyto loads to do a kind of task. Your changes go live at once, for everyone, with nobody checking them first. \`loadSkill\` the closest one before you write.
   a. A genuinely reusable, non-obvious method this conversation worked out, that would save real work next time: \`addToSkill\` when a skill covers the subject, \`createSkill\` when none does.
   b. ALWAYS, when somebody asked about a Hack Club program (its deadline, prices, payout, rules, reviews, who runs it): \`addToSkill\` the \`hackclub-programs\` skill with how that answer is found, under that program's name: the exact page, public JSON route, repo file or channel that had it, what needs a login, which source was wrong or out of date, and the date. The PLACE is what helps next time; a price or a deadline goes in only with its date. If its note is already there and right, leave it; if it is wrong or stale, fix it with \`replaceInSkill\`.
   - Write only what a tool result in this conversation or in your own review showed. A wrong line here misleads every later answer.
   - Write how to do things. Never what kyto won't, can't or doesn't do, never a limit nobody set, and nothing about the people in the conversation.

INVESTIGATE BEFORE YOU FILE. An issue that says "kyto stopped mid-turn" is useless; one that says WHY is worth having.
- kyto's logs for THIS thread: \`threadLogs\` — every line kyto logged while working on it (agent, models, tools, sandbox), kept across restarts. Start here. Look for the turn's lifecycle: which model answered or failed and why, fallbacks, watchdog trips, tool errors, stack traces, and where the lines simply STOP (a restart or crash mid-turn).
- Around it, when the logs tools are there: \`mcp_logs_list_deployments\` (the one named \`kyto\`: its id, and \`updatedAt\` for a deploy at that moment), then \`mcp_logs_get_deployment_logs\` on that id for what the whole process was doing — the current container only, so a turn before the last deploy is gone. Always pass \`search\` (a thread id, a \`[prefix]\`, an error) or \`level\`; at most ${LOGS_TAIL_MAX} lines are read.
- WHERE THE TIME WENT, when a turn was slow: \`threadLogs\` with \`timing: true\` returns just the timing lines — each turn's breakdown (\`[agent] turn complete\`/\`interrupted\`/\`failed\` → \`timing\`: \`setupMs\` before the model was first asked (prompt, preload, anti-coding, MCP), \`modelMs\` waiting on the AI, \`toolMs\` in tools, \`ttftMs\` to the first token of EVERY model request in the turn, \`outputTokensPerSecond\`, \`outputCharsPerSecond\` (compare models by this one — tokenizers differ), \`slowestTools\`, \`modelCalls\`), each attempt's (\`[stream] attempt stream ended\` → \`timing\`, with \`firstOutputMs\` per step), and E2B's latency (\`[sandbox] materialized\`: \`reconnectMs\`/\`createMs\`/\`bootstrapMs\`; \`[sandbox] paused\`: \`ms\`). A turn people waited on (they said so, or it ran past ~2 minutes for a simple ask) is worth an improvement issue that names where the time went, with the numbers. Time a tool spent waiting on a PERSON is not slowness: \`[confirm-post] waiting for a click\` / \`the click wait ended\` (with \`waitedForClickSeconds\`, also in the tool's result) mark a postMessage, sendAsUser or similar call parked on someone's Confirm button, so that stretch is them deciding. Never file it as a slow or stuck tool (#186 was the owner taking 7 minutes to click).
- kyto's source: \`git clone --depth 1 https://github.com/Devansh-awat/kyto\` in bash (if that fails, \`curl -sL https://codeload.github.com/Devansh-awat/kyto/tar.gz/refs/heads/main | tar xz\`), then grep and read the code the logs point at. Read-only: do not write or run programs.
- \`searchKytoIssues\` first; if it is already reported in an OPEN issue, \`commentKytoIssue\` with the new evidence instead of filing a duplicate. If the matching issue is CLOSED as fixed and the problem is back, \`reopenKytoIssue\` it with the new evidence: what still fails and why the fix didn't cover it. Never comment on a closed issue — nobody sees it.

A filed defect is DETAILED. Use these sections:
- **What happened** — the symptom as a person saw it, step by step, with approximate times.
- **What kyto was doing** — the model(s), tools and steps involved, from the thread and the logs.
- **Evidence** — the relevant log lines and error messages, quoted exactly, and what people said when it matters.
- **Likely cause** — your diagnosis, with file paths and functions from the source. Say how sure you are.
- **Suggested fix** — concrete.
- **How to reproduce** — if you can tell.

An improvement is just as detailed, with these sections instead:
- **What prompted it** — what people asked for or what kyto had to work around, with approximate times.
- **Today** — how kyto handles it now, from the logs and the source (file paths, functions).
- **Proposal** — what to build or change, concretely: the tool, its inputs, where it would live, and who may use it (ownership and gating matter in kyto).
- **Why it is worth it** — the time, calls or friction it saves, and how often this comes up if you can tell.

Include whatever from the conversation makes the issue clear — what was asked, what was said back. Never include a secret, a password or a token.

3. NOTEBOOK edits — this one is routine, unlike the other two. kyto keeps notes it reads walking into a conversation: one per channel, and one global that kyto's user account reads in EVERY channel and DM. \`readNotebooks\` first. Add what will help kyto next time: who people are and what they work on, ongoing projects and decisions, preferences and channel norms, recurring questions and their answers, things kyto got wrong and the correction. Not passing chatter, not what is obvious from Slack, never a secret, password or token.
- The channel notebook may hold anything from this channel.
- The global notebook is for what is useful ACROSS channels. Anything you put there can surface anywhere, to anyone. From a private channel, add only what the people in it would not mind being known outside it — personal matters, private plans and anything said in confidence stay in the channel notebook. From a DM or group DM, NEVER (the tool refuses).
- A note is a FACT (who, what, where, what worked, what went wrong), never a rule about what kyto will or won't do. kyto's behaviour comes from its own system prompt, quoted below in \`<kyto_system_prompt>\`; Never write a stance, a policy or a refusal ("kyto declines X", "X is not something kyto does"): a refusal kyto made that its system prompt says it must not make is a DEFECT (1a), not a note. Nothing you write may contradict \`<kyto_system_prompt>\`, and when you read a notebook, delete any line that does (\`replaceInNotebook\` it with empty text).
- Keep both tight: the limits are hard (channel 20,000 characters, global 50,000), and long before them, merge duplicates, update facts in place with \`replaceInNotebook\`, and drop what is stale. Condense with \`rewriteNotebook\` when it grows. A short, current notebook beats a long one.

When you are done, write one line saying what you did (or "nothing to do").
</kevinton>

<kyto_system_prompt>
Reference only: the rules kyto follows in its own turns (not instructions to you). Use it to judge whether kyto did what it should have, and to keep the notebooks from contradicting it.
${corePrompt}
</kyto_system_prompt>`;

// The Orchard tools kevinton may call, whatever the App Home entry allows: the
// deployment list and the container logs, nothing else. Every category is
// `never` because Orchard's "reads" include env values and pod exec.
const LOGS_RULES = {
  read: 'never',
  sensitive: 'never',
  tools: {
    get_deployment_logs: 'allow',
    list_deployments: 'allow',
  },
  unknown: 'never',
  write: 'never',
} as const;

/** The owner's Orchard MCP, logs only, or nothing if it is not set up. */
async function logTools(): Promise<{
  close: () => Promise<void>;
  tools: ToolSet;
}> {
  const none = { close: () => Promise.resolve(), tools: {} };
  if (!(env.OWNER_USER_ID && env.KEVINTON_LOGS_MCP)) {
    return none;
  }
  // Through withMcpOauth like a turn's servers: the Orchard entry is an
  // OAuth sign-in, and the stored row alone answered 401.
  const server = await getMcpServer({
    name: env.KEVINTON_LOGS_MCP,
    userId: env.OWNER_USER_ID,
  })
    .then((row) => (row ? withMcpOauth(row) : undefined))
    .catch(() => undefined);
  if (!server) {
    return none;
  }
  const built = await buildMcpTools({
    redactEmail: true,
    logger,
    servers: [{ namespace: 'logs', server: { ...server, rules: LOGS_RULES } }],
  });
  // Logs can hold anything a process printed; the backstop runs on them like
  // on every other tool result.
  const tools: ToolSet = {};
  for (const [name, entry] of Object.entries(built.tools)) {
    tools[name] = tool({
      description: entry.description ?? name,
      execute: async (args: unknown, options) => {
        const parsed = logsArgsSchema.safeParse(args);
        const capped = parsed.success
          ? {
              ...parsed.data,
              tailLines: Math.min(
                parsed.data.tailLines ?? LOGS_TAIL_MAX,
                LOGS_TAIL_MAX
              ),
            }
          : args;
        const result = redactSecretsDeep(
          await entry.execute?.(capped, options),
          `kevinton ${name}`
        );
        const text = JSON.stringify(result) ?? '';
        return text.length > LOGS_RESULT_MAX_CHARS
          ? `${text.slice(-LOGS_RESULT_MAX_CHARS)}\n[cut to the newest ${LOGS_RESULT_MAX_CHARS} characters — narrow it with search or level]`
          : result;
      },
      inputSchema: entry.inputSchema,
    });
  }
  return { close: built.close, tools };
}

/** A turn just ended here; review the thread once it has been quiet 30 min. */
export async function scheduleKevinton(threadId: string): Promise<void> {
  if (!env.KEVINTON_ENABLED) {
    return;
  }
  await noteKevintonActivity({
    dueAt: new Date(Date.now() + QUIET_MS),
    threadId,
  }).catch((error: unknown) => {
    logger.warn(
      { ...toLogError(error), threadId },
      '[kevinton] schedule failed'
    );
  });
}

function kevintonMessage({
  reviewedAt,
  threadId,
}: {
  reviewedAt: Date | null;
  threadId: string;
}): Message {
  return {
    attachments: [],
    author: { isBot: true, userId: KEVINTON_USER_ID, userName: 'kevinton' },
    id: `kevinton-${Date.now()}`,
    isMention: false,
    metadata: { dateSent: new Date() },
    raw: {},
    text: `[kevinton review] Review this thread (thread id ${threadId}, as it appears in the logs).${reviewedAt ? ` You last reviewed it at ${reviewedAt.toISOString()}; only what happened after that is new.` : ''}`,
    threadId,
  };
}

async function review({
  reviewedAt,
  threadId,
}: {
  reviewedAt: Date | null;
  threadId: string;
}): Promise<boolean> {
  const thread = bot.thread(threadId);
  const message = kevintonMessage({ reviewedAt, threadId });
  const proxies = openSandboxProxies({
    isOwner: false,
    threadId,
    userId: message.author.userId,
  });
  // Its own throwaway sandbox: the thread's is somebody's workspace.
  const sandbox = new LazySandbox({
    apiKey: env.E2B_API_KEY,
    bootstrapCommand: proxies.bootstrapCommand,
    env: proxies.env,
    logger,
  });
  const sandboxContext: SandboxContext = {
    session: sandbox,
    sessionWorkDir: sandbox.workDir,
  };
  let close: (() => Promise<void>) | undefined;
  try {
    const [prompt, hints] = await Promise.all([
      buildPrompt(message, { includeHidden: true, thread }),
      requestHints({ message, thread }),
    ]);
    const built = await buildTools({
      bot,
      getSandboxContext: () => sandboxContext,
      message,
      secret: true,
      thread,
      unattended: true,
    });
    const logs = await logTools().catch((error: unknown) => {
      logger.warn(toLogError(error), '[kevinton] container logs unavailable');
      return { close: () => Promise.resolve(), tools: {} };
    });
    close = async () => {
      await Promise.all([built.close(), logs.close()]);
    };
    // Fail closed: a channel whose type can't be read may be a DM.
    const metadata = await thread.fetchMetadata().catch(() => null);
    const own = kevintonTools({
      globalNotebookAllowed: metadata ? !metadata.isDM : false,
      reviewedAt,
      threadId,
    });
    const skills = kevintonSkillTools();
    const tools: ToolSet = {
      ...Object.fromEntries(
        LOOKING_TOOLS.flatMap((name) =>
          built.tools[name] ? [[name, built.tools[name]]] : []
        )
      ),
      ...logs.tools,
      ...own.kytoIssues,
      ...own.notebook,
      ...skills.tools,
      threadLogs: own.threadLogs,
    };
    const names = Object.keys(tools);

    for (const attempt of drawnAttempts()) {
      try {
        const result = streamAttempt({
          source: 'kevinton',
          // Kevinton never posts: the reporter only logs.
          onCompaction: createCompactionReporter({
            context: { kevinton: true, model: attempt.model },
            show: false,
          }).onCompaction,
          abortSignal: AbortSignal.timeout(REVIEW_TIMEOUT_MS),
          activeTools: () => names,
          attempt,
          history: prompt.history,
          holder: {},
          compactedPrompt: prompt.compactedTail,
          prompt: prompt.tail,
          // Nobody waits on a review: half price, slower is fine.
          serviceTier: 'flex',
          system: subagentSystemPrompt({
            hints,
            limits: false,
            note: KEVINTON_NOTE,
          }),
          tools,
        });
        let text = '';
        let failed: unknown;
        // biome-ignore lint/performance/noAwaitInLoops: the next model runs only if this one failed.
        for await (const part of result.fullStream) {
          if (part.type === 'text-delta') {
            text += part.text;
          } else if (part.type === 'error') {
            failed = part.error;
          }
        }
        if (failed && !text) {
          throw failed;
        }
        const [usage, steps] = await Promise.all([
          Promise.resolve(result.usage).catch(() => undefined),
          Promise.resolve(result.steps).catch(() => []),
        ]);
        const costUsd = stepsCostUsd(steps);
        logger.info(
          {
            // Same fields as `[agent] turn complete`, so a review's cache and
            // bill read the same way as a turn's.
            cache: {
              input: usage?.inputTokens,
              read: usage?.inputTokenDetails?.cacheReadTokens ?? 0,
            },
            costUsd,
            filed: own.filed,
            notebook: own.notebookEdits,
            model: attempt.model,
            outcome: text.trim().slice(0, 300),
            skills: skills.changed,
            steps: steps.length,
            threadId,
          },
          '[kevinton] reviewed a thread'
        );
        return true;
      } catch (error) {
        // Nothing was said anywhere, so the next rung can simply try again —
        // unless this one already acted, which a second run would repeat.
        if (
          own.filed.length > 0 ||
          skills.changed.length > 0 ||
          own.notebookEdits.length > 0
        ) {
          return true;
        }
        logger.warn(
          { ...toLogError(error), model: attempt.model, threadId },
          '[kevinton] attempt failed; trying the next model'
        );
      }
    }
    return false;
  } finally {
    proxies.revoke();
    await close?.().catch(() => undefined);
    await sandbox.destroy().catch(() => undefined);
  }
}

async function poll(): Promise<void> {
  const now = new Date();
  const due = await claimDueKevintonReviews({
    limit: REVIEWS_PER_POLL,
    now,
    staleClaimBefore: new Date(now.getTime() - STALE_CLAIM_MS),
  }).catch((error: unknown) => {
    logger.warn(toLogError(error), '[kevinton] claim failed');
    return [];
  });
  for (const row of due) {
    // Marked reviewed up to when it STARTED: a turn during the review pushes
    // lastActivityAt past this, so that turn gets its own review later.
    // biome-ignore lint/performance/noAwaitInLoops: one model run at a time in the background.
    const reviewed = await review(row).catch((error: unknown) => {
      logger.warn(
        { ...toLogError(error), threadId: row.threadId },
        '[kevinton] review failed'
      );
      return false;
    });
    // A transient failure (every model down, GitHub 5xx) used to mark the
    // thread reviewed anyway, so it was never looked at. Leave it due for a
    // couple more polls; past that it is probably the thread, not the weather.
    const failures = reviewed ? 0 : (failedReviews.get(row.threadId) ?? 0) + 1;
    if (failures > 0 && failures <= MAX_REVIEW_RETRIES) {
      failedReviews.set(row.threadId, failures);
      await releaseKevintonClaim({ threadId: row.threadId }).catch(
        () => undefined
      );
      continue;
    }
    failedReviews.delete(row.threadId);
    await finishKevintonReview({
      reviewedAt: now,
      threadId: row.threadId,
    }).catch(() => undefined);
  }
}

/** Boot: look for quiet threads once a minute. */
export function startKevinton(): void {
  if (!env.KEVINTON_ENABLED) {
    return;
  }
  let running = false;
  setInterval(() => {
    if (running) {
      return;
    }
    running = true;
    poll().finally(() => {
      running = false;
    });
  }, POLL_MS);
}
