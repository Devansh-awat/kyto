import type { SandboxContext } from '@repo/ai';
import { tool } from 'ai';
import { z } from 'zod';
import { githubAuthHint } from '@/lib/github/diagnose';
import { guardGithubCommand } from '@/lib/github/guard';
import { wholeDiskWalk } from '@/lib/sandbox/disk-walk';
import { disarmFetchedRepos, fetchStart } from '@/lib/sandbox/git-safety';
import { clipOutput, fullOutputPath } from '@/lib/sandbox/output-clip';
import type { BackgroundProcessTools } from './background';
import { resolvePath, shellQuote } from './workspace-files';

// The model's workspace tools (replacing Pi's builtin bash/file tools). Every
// tool runs in the lazy E2B sandbox: the first call materializes it, chat-only
// turns never create one.

// A foreground bash command that runs longer than this is auto-moved to the
// background so it can't freeze the whole turn (a turn blocks until bash
// returns; a slow benchmark or a runaway script would otherwise leave the user
// staring at an empty message until the watchdog kills it). The command keeps
// running detached and the model gets a handle to poll.
const AUTO_BACKGROUND_MS = 60_000;

/**
 * Clip one stream of command output, keeping a full copy in the sandbox so the
 * model can filter what it wasn't shown (see lib/sandbox/output-clip). Saving
 * is best-effort: if the write fails the clip still happens and the notice says
 * the copy is missing, because losing the output entirely is the worse outcome.
 */
async function clipStream(
  text: string,
  context: SandboxContext,
  label: string
): Promise<string> {
  const preview = clipOutput(text);
  if (!preview.truncated) {
    return preview.text;
  }
  const path = fullOutputPath(label);
  try {
    await context.session.writeBinaryFile({
      content: new TextEncoder().encode(text),
      path,
    });
  } catch {
    return preview.text;
  }
  return clipOutput(text, path).text;
}

// A model-set timeout: how long bash may wait before the command is killed.
// Ten minutes, like a coding agent's shell; the watchdog is held for it.
const MAX_TIMEOUT_SECONDS = 600;
const MS_PER_SECOND = 1000;

const WAYBACK = /web\.archive\.org/iu;

export function bashTool({
  background,
  extendAttemptDeadline,
  getSandboxContext,
  github,
}: {
  /** Holds the attempt's stall watchdog open across a long `timeout`. */
  extendAttemptDeadline?: (extraMs: number) => () => void;
  // Shared with the background-process trio, so an auto-backgrounded command is
  // pollable via getProcessOutput. Optional so a caller can opt out of
  // auto-backgrounding (then a long command blocks as before).
  background?: BackgroundProcessTools;
  getSandboxContext: () => SandboxContext;
  /**
   * Who this turn runs for, so a `gh`/`git push` typed into bash goes through
   * the same repo-ownership gate as the `gh` tool — otherwise the gate would be
   * one `bash("gh pr close …")` away from irrelevant. Omit for callers with no
   * requesting user (reminders, subagents inherit their parent's check).
   */
  github?: { isOwner: boolean; threadId?: string; userId: string };
}) {
  return tool({
    description:
      'Run a bash command in your isolated Linux sandbox (network access, common CLIs, bun/node/python preinstalled). The workspace PERSISTS across turns in this thread (files you write and packages you install are still there next time). Without `timeout`, a command still running after ~1 minute is moved to the background and you get a handle to poll with getProcessOutput. Set `timeout` BEFORE a command you know is slow (an install, a build, a test suite) and you wait for it up to that long instead; past it the command is killed. For something you want to keep running (a server, a watcher), use runBackgroundProcess. Prefer grep and glob over `grep`/`find` here, and readFile over `cat`. Fetching a page, archive capture or dataset: save it to a file ONCE (`curl -sL -o data/<name>.html <url>`) and have every later script parse that file; never re-download the same URL in each script.',
    inputSchema: z.object({
      command: z.string().describe('The bash command to run.'),
      timeout: z
        .number()
        .int()
        .min(1)
        .max(MAX_TIMEOUT_SECONDS)
        .optional()
        .describe(
          `Seconds to wait before the command is killed (max ${MAX_TIMEOUT_SECONDS}). Omit for the default: moved to the background after ~60s, not killed.`
        ),
      workingDirectory: z
        .string()
        .optional()
        .describe('Working directory (defaults to the workspace).'),
    }),
    execute: async (
      { command, timeout, workingDirectory },
      { abortSignal }
    ) => {
      const walk = wholeDiskWalk(command);
      if (walk) {
        return {
          error: `Not run: \`${walk}\` searches the whole disk from / (every system file, /proc too), which takes minutes and drowns the answer. Give it the folder you mean, like . or ~/repos/name.`,
          exitCode: 1,
        };
      }
      const context = getSandboxContext();
      const since = await fetchStart({ command, context });
      const resolvedDir = workingDirectory
        ? resolvePath(context, workingDirectory)
        : undefined;
      const guard = github
        ? await guardGithubCommand({
            command,
            context,
            isOwner: github.isOwner,
            threadId: github.threadId,
            userId: github.userId,
            workingDirectory: resolvedDir,
          })
        : null;
      if (guard?.allowed === false) {
        return { error: guard.reason, exitCode: 1 };
      }
      const bounded = withArchiveTimeouts(command);
      if (background) {
        const timeoutMs = timeout ? timeout * MS_PER_SECOND : undefined;
        const release = timeoutMs
          ? extendAttemptDeadline?.(timeoutMs)
          : undefined;
        const backgrounded = await runWithAutoBackground({
          abortSignal,
          background,
          command: bounded,
          context,
          timeoutMs,
          workingDirectory: resolvedDir,
        }).finally(() => release?.());
        // Only once it has actually finished — a still-running extraction gets
        // disarmed when getProcessOutput reports it done.
        if (!backgrounded.running) {
          if (backgrounded.exitCode === 0) {
            await guard?.claim();
          }
          const securityNotice = await disarmFetchedRepos({
            abortSignal,
            command,
            context,
            since,
            workingDirectory: resolvedDir,
          });
          return { ...backgrounded, securityNotice };
        }
        return backgrounded;
      }
      const result = await context.session.run({
        abortSignal,
        // No process registry to kill it through: coreutils does it.
        command: timeout
          ? `timeout -k 5 ${timeout} bash -c ${shellQuote(bounded)}`
          : bounded,
        workingDirectory: resolvedDir,
      });
      if (result.exitCode === 0) {
        await guard?.claim();
      }
      const securityNotice = await disarmFetchedRepos({
        abortSignal,
        command,
        context,
        since,
        workingDirectory: resolvedDir,
      });
      return {
        exitCode: result.exitCode,
        // One capture was downloaded four times and the CDX list twice in one
        // turn that never opened the skill written for exactly this (#315).
        ...(WAYBACK.test(command)
          ? {
              note: "Wayback work: loadSkill('wayback-history') has the method (list captures once, save each capture to disk once, one script per table).",
            }
          : {}),
        // git/gh reject a revoked brokered token in ways that look like a
        // private repo or a broken environment; name the real cause.
        hint: githubAuthHint({
          command,
          exitCode: result.exitCode,
          stderr: result.stderr,
        }),
        securityNotice,
        stderr: await clipStream(result.stderr, context, 'stderr'),
        stdout: await clipStream(result.stdout, context, 'stdout'),
      };
    },
  });
}

const ARCHIVE_DOWNLOAD =
  /(?=[\s\S]*\b(?:curl|wget)\b)[\s\S]*\barchive\.(?:org|ph|today|is)\b/u;

/**
 * curl and wget give up on an archive that sends nothing for 15 seconds: two
 * dead snapshots cost 38 and 46 seconds each (#179). Through their config
 * files, so every call in the command is covered; a download that is moving
 * runs as long as it needs.
 */
export function withArchiveTimeouts(command: string): string {
  if (!ARCHIVE_DOWNLOAD.test(command)) {
    return command;
  }
  return `mkdir -p /tmp/.kyto-net && printf 'connect-timeout = 15\\nspeed-time = 15\\nspeed-limit = 1\\n' > /tmp/.kyto-net/.curlrc && printf 'timeout = 15\\ntries = 1\\n' > /tmp/.kyto-net/wgetrc; export CURL_HOME=/tmp/.kyto-net WGETRC=/tmp/.kyto-net/wgetrc
${command}`;
}

async function runWithAutoBackground({
  abortSignal,
  background,
  command,
  context,
  timeoutMs,
  workingDirectory,
}: {
  abortSignal?: AbortSignal;
  background: BackgroundProcessTools;
  command: string;
  context: SandboxContext;
  /** The model's own limit: wait this long, then kill instead of moving on. */
  timeoutMs?: number;
  workingDirectory?: string;
}): Promise<
  Record<string, unknown> & { exitCode?: number; running?: boolean }
> {
  const started = await background.startManaged(command, workingDirectory);
  if ('error' in started) {
    return { error: started.error, exitCode: 1 };
  }
  const result = await background
    .waitManaged(started.id, timeoutMs ?? AUTO_BACKGROUND_MS, abortSignal)
    .catch((error: unknown) => {
      // An interrupt cuts the wait, not the command: it keeps running, and
      // the next turn hears about it instead of re-running it.
      if (abortSignal?.aborted) {
        background.orphanManaged(started.id);
      }
      throw error;
    });
  if (!result.finished && timeoutMs) {
    await background.killManaged(started.id);
    return {
      exitCode: 124,
      note: `Killed after the ${Math.round(timeoutMs / MS_PER_SECOND)}s timeout you set; the output below is what it printed until then. If it was making progress, run it again with a longer timeout, or with runBackgroundProcess to keep it running.`,
      stderr: await clipStream(result.stderr, context, 'stderr'),
      stdout: await clipStream(result.stdout, context, 'stdout'),
      timedOut: true,
    };
  }
  if (result.finished) {
    return {
      exitCode: result.exitCode,
      stderr: await clipStream(result.stderr, context, 'stderr'),
      stdout: await clipStream(result.stdout, context, 'stdout'),
    };
  }
  background.watchManaged(started.id);
  return {
    backgrounded: true,
    id: started.id,
    note: `This command was still running after 60s, so it was moved to the background (handle "${started.id}") to keep the turn responsive: it is STILL RUNNING. Check it with getProcessOutput (id "${started.id}") and stop it with killProcess. Don't just re-run it. If you need its result before replying, wait for it with one getProcessOutput call (waitSeconds). If your turn ends first, you'll be woken with its result when it finishes (or told after 30 minutes if it's still going).`,
    running: true,
    stderr: await clipStream(result.stderr, context, 'stderr'),
    stdout: await clipStream(result.stdout, context, 'stdout'),
  };
}
