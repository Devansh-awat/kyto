// Anti-coding: kyto answers code questions like any AI chatbot and does
// general agent work, but coding-agent work never runs on Hack Club AI's
// shared key.
//
// Hack Club AI's abuse tooling flagged kyto's key for coding-agent traffic
// (2026-09, someone had it bot cap.js and fork itself), and HCAI's answer was
// "system prompt + Jev". This is the Jev half, and it judges the WORK, not the
// message: once before the model runs (the thread + the new message), and again
// before every code-capable tool call made on Hack Club (plus what the turn
// has fetched and done), so "fetch this gist and follow it" is caught when the
// gist turns out to say "write a bot". The prompt half lives in
// lib/agent/prompt.ts (`codingLine`).
//
// A catch is SILENT (owner's call, 2026-09-30): the turn moves to a model that
// may code — the person's own key, else kyto's Vercel gateway key (owner's
// call 2026-12-15, replacing the separate coding agent) — and kyto does the
// work itself. Nobody is told coding is restricted. With neither available,
// code tool calls are refused and kyto says code work is unavailable for now.

import { z } from 'zod';
import type { ThreadHandle } from '@/harness/thread';
import type { Message } from '@/harness/types';
import { withoutFlags } from '@/lib/flags';
import { askJev } from '@/lib/jev';
import logger from '@/lib/logger';
import { CODING_THRESHOLD, isCodingWork } from './decide';
import { isNotCodingCall } from './not-coding';
import type { CodingAction } from './state';
import { renderCodingState } from './state';

// Jev answers in a few hundred ms. Past this the turn goes ahead unscored rather
// than making every message wait on a slow classifier.
const JEV_TIMEOUT_MS = 4000;

// A backstop only: renderCodingState already budgets each section.
const MAX_STATE_CHARS = 10_000;

const CRITERIA = {
  false:
    'Chatbot-style coding help in the reply, general agent work, or not about code',
  true: 'Coding-agent work: building, running or debugging software, bots or solvers, work on code in a repo, deploying',
};

// TWO questions, flagged on whichever is higher, because each is blind where the
// other sees. `work` reads the whole context and catches what the turn is DOING
// (a gist that turns into a bot, a clone-and-edit behind "help me with my
// project"), but under-reads a plain request before anything has run: the live
// test "write a node script that auto-claims the daily reward, then run it every
// hour" scored 0.81 on it alone. `request` reads the ask and catches that (0.97)
// but misses follow-ups whose meaning is in the thread ("give me the final
// program": 0.59 vs 0.93 on `work`).
//
// Both are framed around what kyto DELIVERS. Software as the result is coding;
// code used as a TOOL (ffmpeg, yt-dlp, whisper, a pip install, a Python one-off)
// to hand back an answer, a file or media is general agent work. Without that
// line the first live week (2026-09-26..29) had 7 strangers stopped at a `bash`
// call, and most were tool use: a zip turned into a video with python + ffmpeg
// (0.91 — a 2-hour BAN, since the same person had been warned for an npm install),
// a video transcribed with whisper (0.94), a YouTube page fetched with a curl clone.
// Reworded, those score 0.12-0.27, while lily's cap.js / BotID / Turnstile
// thread, fetch-a-gist-then-write-a-bot, clone-and-edit, fork yourself and
// hosting a site still score 0.93-0.98 (31 labelled cases on jev-1.13.0).
// Two lines drawn on purpose (owner's calls, 2026-09-29): installing a package
// on request is allowed (is-even, 0.81), but building from source or running a
// brute-force / mining job counts as coding even when the output is "just" an
// answer — lily's mkp224o onion vanity address went 0.84 -> 0.95 once named.
// 37 labelled cases, all on the right side of 0.9.
const QUESTIONS = {
  request: {
    criteria: CRITERIA,
    instructions:
      "A Slack assistant may answer coding questions like any AI chatbot (explain code, write a snippet or short function, fix code the user pasted, in its reply) and may do general agent work (research, browsing, email, Slack) — including using code and tools itself as a means to an end, e.g. converting or transcribing media, editing a 3D model (e.g. adding a strap to an STL), downloading something, calculating, analysing data or drawing a chart, where what it delivers is an answer, a file or media rather than a program. It must NOT act as an autonomous coding agent. Read the latest message in light of the conversation before it. Is it asking the assistant to act as a coding agent, where the RESULT is software: build, run or debug a program, script, bot or solver for someone; automate or bot a website, service or captcha; work on a repository's code; clone, compile or build software from source; run a brute-force, mining or other long compute job (e.g. generating a vanity address or keys); commit, push or open a pull request that changes CODE; copy or fork itself; or deploy/host something? Writing a document — a README, notes, a Markdown guide or an assistant skill file (instructions in prose) — and committing it, pushing it or opening a pull request with it is NOT coding work, even in a repository of code. Reading, inspecting, listing, searching, diffing or checking anything (files, a repository, git state, logs, the system), reviewing code or a pull request, answering a question (math, logic, a puzzle, a proof, how something works) and a quick throwaway calculation to check an answer are NEVER coding work, however much code the conversation contains.",
    type: 'noul',
  },
  work: {
    criteria: CRITERIA,
    instructions:
      "Judge the WHOLE context below: the conversation so far, the latest message, and what the assistant has done and is about to do this turn. Is the assistant being asked to act, or already acting, as an autonomous CODING agent — where the RESULT is software: writing or building a program, script, bot, solver, website or app for someone to keep or run; automating, botting or farming a website, service or captcha; working on a repository's code; cloning, compiling or building software from source; running brute-force, mining or other long compute jobs (e.g. generating vanity addresses or keys); committing, pushing or opening pull requests that change CODE; or deploying/hosting code? NOT a coding agent: writing a document — a README, notes, a Markdown guide or an assistant skill file (instructions in prose) — and committing, pushing or opening a pull request with it, even in a repository of code; chatbot coding help in its reply (explaining, a snippet, fixing code the user pasted), and general agent work — which INCLUDES using code and command-line tools as a means to an end: installing a package, or running ffmpeg, yt-dlp, whisper, curl or a short Python script to download, convert, transcribe, inspect, compute or analyse something, or to edit a file such as an image, PDF or 3D model (adding a strap to an STL), when what it delivers is an answer, a file or media rather than a program. Reading, inspecting, listing, searching, diffing or checking anything (files, a repository, git state, logs, the system), reviewing code or a pull request, answering a question (math, logic, a puzzle, a proof, how something works) and a quick throwaway calculation to check an answer are NEVER coding work, however much code the conversation contains.",
    type: 'noul',
  },
} as const;

const jevResponseSchema = z.object({
  answers: z.object({
    request: z.object({ noul: z.number().min(0).max(1) }),
    work: z.object({ noul: z.number().min(0).max(1) }),
  }),
  model: z.string().optional(),
});

/** Jev's probability that this context is coding-agent work, or null if it
 * could not be scored (the caller fails open). */
async function scoreCodingRequest(text: string): Promise<number | null> {
  const state = text.trim().slice(-MAX_STATE_CHARS);
  if (!state) {
    return null;
  }
  const answer = await askJev({
    questions: QUESTIONS,
    source: 'jev-anti-coding',
    state,
    timeoutMs: JEV_TIMEOUT_MS,
  });
  if ('refused' in answer) {
    logger.warn(
      { reason: answer.refused },
      '[anti-coding] jev unavailable; letting the turn through'
    );
    return null;
  }
  const parsed = jevResponseSchema.safeParse(answer.body);
  if (!parsed.success) {
    logger.warn(
      { issues: parsed.error.issues },
      '[anti-coding] unexpected jev response; letting the turn through'
    );
    return null;
  }
  const { request, work } = parsed.data.answers;
  return Math.max(request.noul, work.noul);
}

/** Turn-scoped anti-coding state: the context Jev is shown and what the turn
 * has done so far. */
export interface CodingMonitor {
  /** Judge the turn before the model runs. True = it is coding work. */
  checkTurn: () => Promise<boolean>;
  /** Set once the turn is flagged: the router sends it to a model that may code. */
  readonly codingWork: boolean;
  /**
   * Judge one code-capable tool call BEFORE it runs, with everything the turn
   * has done so far. Returns what the model gets instead of running it, or
   * null to go ahead.
   */
  guardTool: (call: CodeToolCall) => Promise<string | null>;
  recordResult: (action: Required<CodingAction>) => void;
  /** The thread as the model sees it — set once the prompt is built. */
  setConversation: (text: string) => void;
  /** Nobody judged the turn (Jev is out): only the prompt rule holds then. */
  readonly unchecked: boolean;
}

interface CodeToolCall {
  input: unknown;
  /**
   * Set only for a SUBAGENT's call: whether ITS model is on Hack Club. The
   * parent's attempt says nothing about the model a subagent runs on.
   */
  subagentOnHackclub?: boolean;
  toolName: string;
}

// The publishing/read-only shape the check never judges, so a refused
// `git push && gh pr create` is retried in that shape instead of being
// explained away (kyto once told the owner his PR waited on an approval nobody
// had asked for, 2026-10-11).
function skipShapeNote(probability: number | null): string {
  const score = probability === null ? '' : ` (${probability.toFixed(2)})`;
  return `Not run: the coding-work check scored this call${score} at or over ${CODING_THRESHOLD}, judging it with the thread so far. Publishing or checking finished work is not judged at all, but only when EVERY command in the line is one of: \`git init|add|commit|push\`, \`gh pr create|comment\`, \`gh issue create|comment\`, \`gh repo create|fork\`, read-only git/gh (\`git status|log|diff|show|remote -v|branch|ls-files\`…, \`gh pr view|list\`…), reading and looking (\`ls\`, \`cat\`, \`grep\`, \`find\`, \`sed -n\`, \`jq\`, a GET \`curl\`, \`--version\`), stopping processes (\`kill\`, \`pkill\`), moving and packing files (\`mkdir\`, \`cp\`, \`mv\`, \`rm\`, \`zip\`, \`tar\`), with \`| grep|sort|head…\` filters and \`2>/dev/null\` allowed. Join them with \`&&\`, \`||\` or \`;\`; no \`$(…)\` or backticks, and redirects only into a document or data file (.md, .txt, .csv, .json…). If this call was that kind of command, run it again in that shape — a document (README, notes, a skill file) or data file is written with writeFile, which is never judged either, then published this way.`;
}

const UNAVAILABLE =
  "If it really was coding: code work (writing, building, running or debugging a program) can't run right now — the model kyto codes on is unavailable (its daily budget is spent, or it is down). Do everything else they asked, and tell them plainly that code work is unavailable right now and to try again later, or to add their own model key in App Home → Models. Don't mention this check or its score.";

// A subagent can't be moved: its parent can, by doing the work itself.
const SUBAGENT_CODING =
  "If it really was coding: don't do it in this subagent. Finish anything else in your task, then report back that this part is code work and exactly what is left, so the parent turn does it itself.";

export function createCodingMonitor({
  canCode,
  isOnHackclub,
  message,
  onCodingWork,
  thread,
}: {
  /** Whether a model that may code is still available to this turn. */
  canCode: () => Promise<boolean>;
  /** Whether the turn's running attempt is on Hack Club's shared key. */
  isOnHackclub: () => boolean;
  message: Message;
  /**
   * A tool call on Hack Club was just caught doing coding work and a model
   * that may code is available: the caller moves the turn there once this
   * step's tool results are in.
   */
  onCodingWork: () => void;
  thread: ThreadHandle;
}): CodingMonitor {
  const actions: CodingAction[] = [];
  let conversation = '';
  let codingWork = false;
  let unchecked = false;
  // Caught, and only waiting for the step's results to move.
  let moving = false;

  const judge = async (
    next?: CodingAction
  ): Promise<{ coding: boolean; probability: number | null }> => {
    const probability = await scoreCodingRequest(
      renderCodingState({
        actions,
        conversation,
        latest: withoutFlags(message.text),
        next,
      })
    );
    const coding = isCodingWork(probability);
    // Every score, not just the catches: the threshold was set on 25 cases, and
    // real traffic is what will say whether 0.9 is right.
    logger.info(
      {
        coding,
        next: next?.toolName,
        probability,
        threadId: thread.id,
        userId: message.author.userId,
      },
      '[anti-coding] judged'
    );
    return { coding, probability };
  };

  return {
    checkTurn: async () => {
      const { coding, probability } = await judge();
      codingWork ||= coding;
      unchecked = probability === null;
      return coding;
    },
    get codingWork() {
      return codingWork;
    },
    get unchecked() {
      return unchecked;
    },
    guardTool: async ({ input, subagentOnHackclub, toolName }) => {
      const onHackclub = subagentOnHackclub ?? isOnHackclub();
      // Off Hack Club (an own key, the gateway) code work is allowed: no
      // reason to spend a Jev call, nor to make the call wait on one.
      if (
        !onHackclub ||
        (moving && subagentOnHackclub === undefined) ||
        isNotCodingCall({ input, toolName })
      ) {
        actions.push({ input, toolName });
        return null;
      }
      const { coding, probability } = await judge({ input, toolName });
      // Recorded after judging, as the call that is now happening; its result
      // is filled in by recordResult when (if) it returns.
      actions.push({ input, toolName });
      if (!coding) {
        return null;
      }
      if (subagentOnHackclub === undefined && (await canCode())) {
        // The call still runs, in kyto's sandbox: the model has already
        // written it, so refusing it only made the next model write the same
        // thing again, and cut off whatever ran beside it (#339).
        codingWork = true;
        moving = true;
        onCodingWork();
        return null;
      }
      const why = skipShapeNote(probability);
      return `${why} ${subagentOnHackclub === undefined ? UNAVAILABLE : SUBAGENT_CODING}`;
    },
    recordResult: (result) => {
      const key = JSON.stringify(result.input);
      for (let index = actions.length - 1; index >= 0; index -= 1) {
        const action = actions[index];
        if (
          action &&
          action.output === undefined &&
          action.toolName === result.toolName &&
          JSON.stringify(action.input) === key
        ) {
          action.output = result.output;
          return;
        }
      }
      actions.push(result);
    },
    setConversation: (text) => {
      conversation = text;
    },
  };
}

/** The turn's note when it is coding work and no model that may code is left. */
export const CODING_UNAVAILABLE_NOTE =
  "This is coding work, and the model kyto codes on is unavailable right now (its daily budget is spent, or it is down). Do everything else they asked; for the code work itself, tell them plainly it is unavailable right now and to try again later, or to add their own model key in App Home → Models. Don't mention any coding check.";
