import nodePath from 'node:path/posix';
import type { ImageInput, SandboxContext } from '@repo/ai';
import { LIVE_VIEW_COMMAND, LIVE_VIEW_PORT, liveViewUrl } from '@repo/sandbox';
import { tool } from 'ai';
import { z } from 'zod';
import type { ThreadHandle } from '@/harness/thread';
import { CAPTCHA_SCRIPT } from '@/lib/browser/captcha-script';
import { CDP_PORT, ensureCloakBrowser } from '@/lib/browser/cloak';
import { postLiveView as postLiveViewInThread } from '@/lib/browser/live-view-post';
import logger from '@/lib/logger';
import { errorMessage, toLogError } from '@/lib/utils/error';
import { searchAmazonTool } from './search-amazon';
import { shellQuote } from './workspace-files';

// Browser automation runs the preinstalled `agent-browser` CLI inside the
// sandbox (Chromium + untrusted page automation stay isolated off the host),
// driving a CloakBrowser stealth Chromium over CDP — see lib/browser/cloak.ts.
// agent-browser is stateful: sequential calls in one turn share the same
// browser session (the sandbox lives for the turn). The CLI serves its own,
// always-current usage docs — run `skills get core` first to learn commands.
const MAX_OUTPUT_CHARS = 8000;
// A page that never finishes loading used to hold `agent-browser open` until
// the 5-minute attempt watchdog killed the whole attempt and forced a model
// fallback (#55). Killed in the sandbox instead, so the model can move on.
const COMMAND_TIMEOUT_SECONDS = 90;
// What coreutils `timeout` exits with when it had to kill the command.
const TIMED_OUT_EXIT_CODE = 124;
// The host stops waiting this long after the shell's own bound: a command can
// outlive `timeout` (the daemon it talks to is not its child), and the turn
// then sat on "browser (unfinished)" until someone typed !stop (#55).
const HOST_DEADLINE_MS = (COMMAND_TIMEOUT_SECONDS + 20) * 1000;
// agent-browser's own per-action limit (its default is 25s).
const ACTION_TIMEOUT_MS = 20_000;
// After this many timed-out commands in one turn, the page is the problem.
const MAX_TIMEOUTS_PER_TURN = 2;
const SEARCH_DEADLINE_MS = 60_000;
// A timed-out command leaves agent-browser's daemon blocked on the page, and
// every later command queued behind it: the next snapshot never returned
// (eaglercraft.com, three turns, 2026-11-03). Kill the daemon, close the
// stuck tabs over CDP (Chromium and its cookies stay), and re-attach.
// By process NAME (the client and its daemon, `agent-browser-linux-*`): `-f`
// would match this very shell, whose command line names agent-browser too.
const RESET_COMMAND = [
  "pkill -KILL '^agent-browser' 2>/dev/null",
  `curl -s -m 3 -X PUT 'http://127.0.0.1:${CDP_PORT}/json/new?about:blank' >/dev/null`,
  `for id in $(curl -s -m 3 'http://127.0.0.1:${CDP_PORT}/json/list' | jq -r '.[] | select(.type == "page" and .url != "about:blank") | .id'); do curl -s -m 3 "http://127.0.0.1:${CDP_PORT}/json/close/$id" >/dev/null; done`,
  `timeout 15 agent-browser connect ${CDP_PORT} >/dev/null 2>&1`,
  'true',
].join('\n');
// A Slack workspace page (the web client, a message archive link). The sandbox
// browser has no Slack session, so it can only reach an error page — kyto once
// opened one for a captcha it was asked to click, before the owner pointed it
// at slackBrowser (#101). Slack's public pages (help, api docs) stay open.
const SLACK_WORKSPACE_URL =
  /\b(?:[\w-]+\.)?slack\.com\/(?:client|archives)\b|\bapp\.slack\.com\b/iu;

/**
 * `command` is shell text, so `fill @e9 "x" && click @e8` ran `click` as a
 * shell command (exit 127, #206). Split on `&&`/`;` outside quotes and give
 * every segment its own `agent-browser`; a failure stops the rest.
 */
export function chainAgentBrowser(command: string): string {
  const segments: string[] = [];
  let current = '';
  let quote = '';
  for (let i = 0; i < command.length; i += 1) {
    const ch = command.charAt(i);
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i += 1;
        current += ch + command.charAt(i);
        continue;
      }
      if (ch === quote) {
        quote = '';
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '\\') {
      i += 1;
      current += ch + command.charAt(i);
      continue;
    } else if (ch === ';' || (ch === '&' && command.charAt(i + 1) === '&')) {
      i += ch === '&' ? 1 : 0;
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments
    .map((segment) => segment.trim())
    .filter(Boolean)
    .map(
      (segment) => `agent-browser ${withRecordingRate(keepEvalQuotes(segment))}`
    )
    .join(' && ');
}

/**
 * `batch` splits each command string again and eats the quotes inside, so
 * `batch "eval document.querySelector('h1')"` failed with "h1 is not defined"
 * (#416). Base64 has nothing to eat. A string the shell would expand is left
 * as written.
 */
function keepEvalQuotes(segment: string): string {
  if (!segment.startsWith('batch')) {
    return segment;
  }
  return segment.replace(
    /"eval\s+(?!-)(?<script>(?:[^"\\]|\\.)*)"/gu,
    (match, script: string) =>
      /(?<!\\)[$`]/u.test(script)
        ? match
        : `"eval -b ${Buffer.from(script.replace(/\\(?<escaped>["\\$`])/gu, '$1')).toString('base64')}"`
  );
}

/**
 * At the default 30 frames a second the sandbox's encoder fell behind, and
 * `record stop` threw away the whole video (#236).
 */
function withRecordingRate(segment: string): string {
  return /^record\s+(?:re)?start\b/u.test(segment) && !segment.includes('--fps')
    ? `${segment} --fps ${RECORDING_FPS}`
    : segment;
}

const RECORDING_FPS = 8;
const RECORD_PATH = /\brecord\s+(?:re)?start\s+(?<path>"[^"]+"|'[^']+'|\S+)/u;
const UNKNOWN_REF_HINT =
  'An element ref is stale: the page changed since the last snapshot. `freshSnapshot` is the page now; use its refs.';
// `close --all` ended agent-browser's session and left Chromium holding ~400 MB
// of a 1 GB sandbox, so the script that ran next was killed (#405). The brackets
// keep the pattern from matching this shell's own command line.
const CLOSES_BROWSER = /^(?:close|quit|exit)\b.*--all\b/u;
const STOP_CHROMIUM = `pkill -TERM -f -- '--remote-debugging-port=[${String(CDP_PORT).charAt(0)}]${String(CDP_PORT).slice(1)}'; true`;
// After this many failed rounds in a turn the check has won: one loop ran 111
// minutes and 350 commands without passing (#213).
const MAX_CAPTCHA_ROUNDS = 5;
const CAPTCHA_FILES = '.kyto-captcha';
// The script ends itself well before this.
const CAPTCHA_DEADLINE_MS = 60_000;
const MAX_LATE_ANSWERS = 2;

const captchaStateSchema = z.object({
  button: z.string().optional(),
  cells: z.boolean().optional(),
  changed: z.boolean().optional(),
  frames: z.array(z.string()).optional(),
  hidden: z.boolean().optional(),
  missing: z.array(z.number()).optional(),
  problems: z.array(z.string()).optional(),
  prompt: z.string().optional(),
  stage: z.string().optional(),
  state: z.enum(['closed', 'none', 'open', 'solved', 'stuck']),
  submitted: z.string().optional(),
  tiles: z.number().optional(),
});

function truncate(text: string): string {
  return text.length > MAX_OUTPUT_CHARS
    ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n…(truncated)`
    : text;
}

/**
 * Post a watch-only link to the browser's display into the thread, once per
 * turn (owner's ask, 2026-09-29). Best effort: a view that will not start is
 * logged, never a reason for the browser command to fail.
 */
async function postLiveView({
  abortSignal,
  asUserAccount,
  context,
  thread,
}: {
  abortSignal?: AbortSignal;
  asUserAccount: boolean;
  context: SandboxContext;
  thread: ThreadHandle;
}): Promise<string | undefined> {
  try {
    const started = await context.session.run({
      abortSignal,
      command: LIVE_VIEW_COMMAND,
    });
    const password = started.stdout.trim().split('\n').at(-1) ?? '';
    if (started.exitCode !== 0 || !password) {
      logger.warn(
        { exitCode: started.exitCode, stderr: started.stderr.slice(-500) },
        '[browser] live view did not start'
      );
      return;
    }
    const url = liveViewUrl({
      host: await context.session.getHost(LIVE_VIEW_PORT),
      password,
    });
    await postLiveViewInThread({
      asUserAccount,
      thread,
      title: 'watching the browser live',
      url,
    });
    return url;
  } catch (error) {
    logger.warn(toLogError(error), '[browser] live view failed');
  }
}

export function browserTools({
  asUserAccount = false,
  getSandboxContext,
  pushImage,
  thread,
}: {
  /** Answering as kyto's user account (see postLiveView). */
  asUserAccount?: boolean;
  getSandboxContext: () => SandboxContext | undefined;
  /** Puts a picture in front of the model on its next step. */
  pushImage: (image: ImageInput) => void;
  /** Where the live-view link goes. Unset (a `!secret` turn) posts none. */
  thread?: ThreadHandle;
}) {
  // One link per turn: the tool is built per turn, and every call after the
  // first is watching the same display.
  let liveView: Promise<string | undefined> | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let timeouts = 0;
  let failedCaptchaRounds = 0;
  let lateCaptchaAnswers = 0;
  let shownCaptcha: { at: number; prompt?: string } | undefined;
  let recordingPath: string | undefined;
  // One page is shared by every call, so two calls in one step raced: an
  // `open A && read` and an `open B && read` interleaved and A's call
  // returned B's text under A's URL, success:true (#348). Calls run one at
  // a time, in the order the model made them.
  function inOrder<T>(run: () => Promise<T>): Promise<T> {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  }
  const timedOut = async (
    context: SandboxContext,
    command: string
  ): Promise<{ error: string; success: false; summary: string }> => {
    timeouts += 1;
    await Promise.resolve(
      context.session.run({
        abortSignal: AbortSignal.timeout(30_000),
        command: RESET_COMMAND,
      })
    ).catch((resetError: unknown) => {
      logger.warn(
        toLogError(resetError),
        '[browser] reset after a timeout failed'
      );
    });
    const next =
      timeouts >= MAX_TIMEOUTS_PER_TURN
        ? `That is ${timeouts} timed-out browser commands this turn: stop using the browser on this site now and tell the person what is blocking it (the page never finished loading or answering), with what you did get.`
        : 'The stuck page was closed and the browser re-attached, so open the page again (or another URL) before the next command; if it hangs again, stop and say so.';
    const error = `browser ${command} timed out after ${COMMAND_TIMEOUT_SECONDS}s and was stopped. ${next}`;
    return { error, success: false, summary: error };
  };
  const browser = tool({
    description:
      'Drive a real web browser in your sandbox: navigate pages, fill forms, click, screenshot, scrape, or test web apps. It runs the agent-browser CLI against a stealth Chromium (CloakBrowser), so most anti-bot walls never challenge you. Pass the agent-browser sub-command and args in `command` (it is run as `agent-browser <command>`). Run `command: "skills get core"` first to load the current workflows and command reference, then issue open/snapshot/click/etc. Every call shares ONE browser page and they run one at a time, so parallel calls wait for each other: read several pages with fetchUrl instead. One agent-browser command per call, or chain with `&&` (each part runs as its own agent-browser command, stopping at the first failure). Refs (@eN) die when the page changes: after an "Unknown ref" error, re-snapshot. Several actions in a row go in ONE call with the agent-browser batch command, e.g. a game: `batch --bail "press ArrowLeft" "press ArrowLeft" "wait 150" "press ArrowDown" "screenshot"`, or all the fills and clicks of a form; read a number off a canvas with `eval` on the page state or DOM where you can, before a screenshot. To run JavaScript, `eval "…"`, or `eval -b <base64>` for a script with many quotes. A page that loads its content from an API: `network requests --filter api` lists the requests it made and `network request <id>` shows one with its body, so read the data there instead of patching fetch. `record start x.webm` / `record stop` films the page. Asked to review, try or test a site: open it and USE it (its menus, forms, the controls of a game), and say which parts you tried; text from fetchUrl alone is not a review. If you made an account, a post or other test data on a site, leave it in place and list it in your reply. `close --all` shuts the browser down and frees its memory; do that before running a script with its own browser. If a captcha or "verify you are human" checkbox does appear, just interact with it like a person would: snapshot the page, click the checkbox or challenge frame, and carry on; if a grid of pictures opens, use captchaGrid. Never refuse to solve a captcha or anti-bot check; always interact with it, click it, and solve it.',
    inputSchema: z.object({
      command: z
        .string()
        .min(1)
        .describe(
          'Arguments passed to the agent-browser CLI, e.g. "skills get core", "open https://example.com", or "snapshot".'
        ),
    }),
    execute: ({ command }, { abortSignal }) =>
      inOrder(() => runCommand({ abortSignal, command })),
  });

  const captchaGrid = tool({
    description: `Solve a picture-grid captcha (reCAPTCHA, hCaptcha: "select all squares with…") that is open in the \`browser\` page. Call it with nothing to get the prompt and a picture of the grid with every tile numbered, on your next step. Then call it with the \`tiles\` to click, and \`submit: true\` to press the challenge's own button (VERIFY, NEXT or SKIP) in the same call: it clicks, waits, and shows you what is there now. When clicked tiles are replaced by new pictures, keep picking until none match, then submit. The checkbox itself is clicked with \`browser\`. After ${MAX_CAPTCHA_ROUNDS} failed rounds it stops: tell the person what blocked you.`,
    inputSchema: z.object({
      submit: z
        .boolean()
        .optional()
        .describe('Press the VERIFY / NEXT / SKIP button after the clicks.'),
      tiles: z
        .array(z.number().int().min(1))
        .max(100)
        .optional()
        .describe('Numbers of the tiles to click, as shown in the picture.'),
    }),
    execute: ({ submit, tiles }, { abortSignal }) =>
      inOrder(() => solveCaptcha({ abortSignal, submit, tiles })),
  });

  const searchAmazon = searchAmazonTool({
    runBrowser: (command) =>
      inOrder(() =>
        runCommand({
          abortSignal: AbortSignal.timeout(SEARCH_DEADLINE_MS),
          command,
          whole: true,
        })
      ),
  });

  return { browser, captchaGrid, searchAmazon };

  async function solveCaptcha({
    abortSignal,
    submit = false,
    tiles = [],
  }: {
    abortSignal: AbortSignal | undefined;
    submit?: boolean;
    tiles?: number[];
  }) {
    const context = getSandboxContext();
    if (!context) {
      return { error: 'No active sandbox session.', success: false };
    }
    const folder = nodePath.join(context.sessionWorkDir, CAPTCHA_FILES);
    const picture = nodePath.join(folder, 'grid.png');
    const stopped = {
      error: `Stopped: ${failedCaptchaRounds} rounds of this captcha failed. Don't try it again this turn, here or with a script. Tell the person this captcha is what blocked you, and send them the last picture of it (${picture}) with uploadFile.`,
      success: false,
    };
    if (failedCaptchaRounds >= MAX_CAPTCHA_ROUNDS) {
      return stopped;
    }
    try {
      await context.session.writeBinaryFile({
        content: new TextEncoder().encode(CAPTCHA_SCRIPT),
        path: nodePath.join(folder, 'captcha.mjs'),
      });
      const result = await context.session.run({
        abortSignal: AbortSignal.any([
          ...(abortSignal ? [abortSignal] : []),
          AbortSignal.timeout(CAPTCHA_DEADLINE_MS),
        ]),
        command: `node ${folder}/captcha.mjs ${CDP_PORT} ${picture} ${shellQuote(
          JSON.stringify({
            submit,
            tiles,
            // The numbers belong to the picture they were read from.
            ...(tiles.length > 0 ? { prompt: shownCaptcha?.prompt } : {}),
          })
        )}`,
      });
      if (result.exitCode !== 0) {
        return {
          error: `Couldn't read the page: ${truncate(result.stderr || result.stdout)}. Is it open in the browser tool?`,
          success: false,
        };
      }
      const state = captchaStateSchema.parse(JSON.parse(result.stdout));
      if (state.missing) {
        return {
          error: `There is no tile ${state.missing.join(', ')}: this grid has ${state.tiles}. Nothing was clicked.`,
          success: false,
        };
      }
      if (state.state === 'solved') {
        return { solved: true, success: true };
      }
      if (state.state === 'stuck') {
        logger.warn(
          { frames: state.frames, stage: state.stage },
          '[browser] captcha helper gave up waiting for the browser'
        );
        return {
          error: `The browser stopped answering while ${state.stage}. Take a \`browser\` screenshot to see what the page is doing, then call this again.`,
          success: false,
        };
      }
      const late =
        shownCaptcha &&
        (tiles.length > 0 || submit) &&
        (state.changed || state.state === 'closed')
          ? Math.round((Date.now() - shownCaptcha.at) / 1000)
          : undefined;
      if (late !== undefined) {
        lateCaptchaAnswers += 1;
        if (lateCaptchaAnswers >= MAX_LATE_ANSWERS) {
          return {
            error: `Stopped: the challenge ran out before the answer arrived, ${lateCaptchaAnswers} times now (this one after ${late}s). They last a minute or two and reading the picture takes longer than that, so more tries won't help. Tell the person that this captcha is what blocked you.`,
            success: false,
          };
        }
      }
      if (state.state !== 'open') {
        shownCaptcha = undefined;
        if (state.state === 'closed' && (state.hidden || late !== undefined)) {
          return {
            error: `${late === undefined ? 'A captcha is loaded, but its picture is not showing: it has not opened yet, or it ran out.' : `The challenge ran out: its picture was shown ${late}s ago, and they last a minute or two.`} Press the page's own button (or the checkbox) again, then call this in your very next step and answer it in the one after.`,
            success: false,
          };
        }
        return {
          error:
            state.state === 'closed'
              ? 'No picture challenge is open, and the box is not ticked. Click the captcha checkbox with `browser` first, then call this again.'
              : 'There is no reCAPTCHA or hCaptcha on the open page. Another kind of check is handled with `browser` directly.',
          success: false,
        };
      }
      // NEXT and SKIP move through the screens of one round; VERIFY ends it.
      const failed = /verify|submit|check/iu.test(state.submitted ?? '');
      failedCaptchaRounds += failed ? 1 : 0;
      if (failedCaptchaRounds >= MAX_CAPTCHA_ROUNDS) {
        logger.info(
          { problems: state.problems, prompt: state.prompt },
          '[browser] captcha given up after the round limit'
        );
        return {
          ...stopped,
          error: stopped.error.replace(
            /^Stopped: \d+/u,
            `Stopped: ${failedCaptchaRounds}`
          ),
        };
      }
      shownCaptcha = { at: Date.now(), prompt: state.prompt };
      const bytes = await context.session.readBinaryFile({ path: picture });
      if (bytes) {
        pushImage({
          bytes: new Uint8Array(bytes),
          mediaType: 'image/png',
          path: picture,
        });
      }
      let note = 'The numbered grid is on your next step.';
      if (/^drag\b/iu.test(state.prompt ?? '')) {
        note =
          'This one wants a drag, which this tool cannot do: `submit: true` with no tiles presses SKIP for another kind. The picture is on your next step.';
      } else if (state.cells) {
        note =
          'This challenge is one drawing, so the numbers are plain cells laid over it: click the cells that hold what it asks for. The picture is on your next step.';
      }
      return {
        button: state.button,
        ...(failed
          ? {
              failedRounds: `${failedCaptchaRounds} of ${MAX_CAPTCHA_ROUNDS} allowed`,
            }
          : {}),
        note,
        ...(state.changed
          ? {
              nothingClicked: `This is a NEW challenge: the one you answered ran out after ${late}s. Read this picture and answer straight away.`,
            }
          : {}),
        problems: state.problems,
        prompt: state.prompt,
        solved: false,
        success: true,
        tiles: state.tiles,
      };
    } catch (error) {
      return { error: errorMessage(error), success: false };
    }
  }

  async function runCommand({
    abortSignal,
    command,
    whole = false,
  }: {
    abortSignal: AbortSignal | undefined;
    command: string;
    /** Code reads the output, not the model: leave it uncut. */
    whole?: boolean;
  }) {
    if (SLACK_WORKSPACE_URL.test(command)) {
      return {
        error:
          "Not run: this browser isn't signed in to Slack, so a workspace page only shows a sign-in or error page. Read Slack with the Slack tools (readConversationHistory, searchSlack, getPermalink…). Clicking things in Slack as kyto is slackBrowser, which only the owner can ask for.",
        success: false,
      };
    }
    const context = getSandboxContext();
    if (!context) {
      return {
        error: 'No active sandbox session is available for browsing.',
        success: false,
      };
    }
    try {
      const ready = await ensureCloakBrowser({ abortSignal, context });
      if (!ready.ok) {
        return { error: ready.error, success: false, summary: ready.error };
      }
      if (thread) {
        liveView ??= postLiveView({
          abortSignal,
          asUserAccount,
          context,
          thread,
        });
      }
      // The turn's abort (an interrupt, the watchdog) AND a host deadline:
      // a command that never returns must not hold the turn.
      const deadline = AbortSignal.timeout(HOST_DEADLINE_MS);
      const result = await Promise.resolve(
        context.session.run({
          abortSignal: AbortSignal.any([
            ...(abortSignal ? [abortSignal] : []),
            deadline,
          ]),
          command: `timeout -k 5 ${COMMAND_TIMEOUT_SECONDS} bash -c "$KYTO_BROWSER_CHAIN"`,
          env: {
            AGENT_BROWSER_DEFAULT_TIMEOUT: String(ACTION_TIMEOUT_MS),
            KYTO_BROWSER_CHAIN: chainAgentBrowser(command),
          },
          onAbortCommand: "pkill -KILL '^agent-browser' 2>/dev/null; true",
          workingDirectory: context.sessionWorkDir,
        })
      ).catch((error: unknown) => {
        if (deadline.aborted && !abortSignal?.aborted) {
          return;
        }
        throw error;
      });
      if (!result || result.exitCode === TIMED_OUT_EXIT_CODE) {
        return await timedOut(context, command);
      }
      const view = await liveView;
      if (CLOSES_BROWSER.test(command.trim())) {
        await context.session.run({ command: STOP_CHROMIUM });
      }
      const staleRef = /unknown ref/iu.test(result.stdout + result.stderr);
      const snapshot = staleRef
        ? await context.session.run({
            command: `timeout ${ACTION_TIMEOUT_MS / 1000} agent-browser snapshot -i`,
          })
        : undefined;
      recordingPath =
        RECORD_PATH.exec(command)?.[1]?.replace(/^["']|["']$/gu, '') ??
        recordingPath;
      const lostRecording =
        result.exitCode !== 0 && /\brecord\s+stop\b/u.test(command)
          ? await partialRecording(context)
          : undefined;
      return {
        exitCode: result.exitCode,
        ...(view
          ? {
              liveView:
                'A watch-only live view link is already posted in the thread; no need to share it again.',
            }
          : {}),
        ...(snapshot
          ? { freshSnapshot: truncate(snapshot.stdout), hint: UNKNOWN_REF_HINT }
          : {}),
        ...(lostRecording ? { recording: lostRecording } : {}),
        stderr: truncate(result.stderr),
        stdout: whole ? result.stdout : truncate(result.stdout),
        success: result.exitCode === 0,
        summary:
          result.exitCode === 0
            ? `Ran browser ${command}.`
            : `browser ${command} exited ${result.exitCode}.`,
      };
    } catch (error) {
      return {
        error: errorMessage(error),
        success: false,
        summary: `Browser command failed: ${errorMessage(error)}`,
      };
    }
  }
  /** What a failed `record stop` left behind, so it isn't lost in silence. */
  async function partialRecording(context: SandboxContext): Promise<string> {
    const path = recordingPath
      ? nodePath.resolve(context.sessionWorkDir, recordingPath)
      : undefined;
    const size = path ? await context.session.fileSize({ path }) : null;
    return size
      ? `The recording broke off, but what it had is in ${path} (${Math.round(size / 1024)} KB). Check it plays (ffprobe) and say it is partial.`
      : 'The recording failed and nothing was saved. Say so, and use screenshots of the steps instead.';
  }
}
