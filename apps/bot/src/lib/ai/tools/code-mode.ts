import nodePath from 'node:path/posix';
import type { SandboxContext } from '@repo/ai';
import { sandboxNow } from '@repo/sandbox';
import { tool } from 'ai';
import { z } from 'zod';
import { guardGithubCommand } from '@/lib/github/guard';
import { disarmFetchedRepos } from '@/lib/sandbox/git-safety';
import { clamp } from '@/lib/utils/text';

// Code Mode (the Cloudflare pattern): instead of calling one host tool per step
// and paying a full model round-trip each time, kyto writes ONE TypeScript
// program that orchestrates the whole job — loops, branches, filters
// intermediate data, and returns only the final result. It runs in the thread's
// persistent E2B sandbox via `bun` (native TS, no build step).
//
// This is the fix for the "50 browser round-trips" failure: a task that means
// "do X across N items" is one script here, not N tool calls that each risk a
// mid-stream fallback and burn the step budget.
//
// SECURITY BOUNDARY: the script reaches only what sandbox code already safely
// reaches — the shell, the network (fetch/cloakbrowser), and the READ-ONLY Slack
// proxy on PATH. It deliberately CANNOT invoke kyto's mutating/outward tools
// (postMessage, sendAsUser, …); those stay behind the confirm-post human gate,
// exactly so a prompt injection can't turn sandboxed code into an outward send.

const OUTPUT_MAX = 12_000;
const CODE_DIR = '.codemode';

// The sandbox template never shipped bun, so every codeMode call died with
// "bun: command not found" (exit 127) and the model fell back to bash (#63).
// Installed on first use rather than at bootstrap, so a chat-only turn pays
// nothing; the /usr/local/bin link puts it on PATH for the post-edit
// diagnostics' `bun build` too. Sandboxes persist, so this runs once per thread.
const BUN_PATH = 'export PATH="$HOME/.bun/bin:$PATH"';
const ENSURE_BUN = `${BUN_PATH}; command -v bun >/dev/null 2>&1 || { curl -fsSL https://bun.sh/install | bash >/dev/null 2>&1 && sudo -n ln -sf "$HOME/.bun/bin/bun" /usr/local/bin/bun 2>/dev/null; command -v bun >/dev/null 2>&1; }`;

// A small, always-refreshed helper module the script can import as
// `./kyto.ts`. Rewritten on every run so it survives a resumed sandbox (whose
// files persist, but a helper version bump would otherwise go stale). Exposes
// only the safe, read-only surface — see the boundary note above.
const HELPER_MODULE = `\
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

/** Run a shell command. Never throws: check exitCode, like the bash tool. */
export async function sh(
  command: string
): Promise<{ exitCode: number; stderr: string; stdout: string }> {
  try {
    const { stderr, stdout } = await execFile('bash', ['-lc', command], {
      maxBuffer: 64 * 1024 * 1024,
    });
    return { exitCode: 0, stderr, stdout };
  } catch (error) {
    const failed = error as { code?: unknown; stderr?: string; stdout?: string };
    return {
      exitCode: typeof failed.code === 'number' ? failed.code : 1,
      stderr: failed.stderr || String(error),
      stdout: failed.stdout ?? '',
    };
  }
}

/**
 * Call the Slack Web API READ-ONLY through kyto's host proxy (the same
 * allowlisted methods the \`slack\` CLI exposes: users.*, conversations.*,
 * team.*, …). The bot token never enters the sandbox and posting is impossible.
 */
export async function slack(
  method: string,
  args: Record<string, unknown> = {}
): Promise<unknown> {
  const { stdout } = await execFile('slack', [method, JSON.stringify(args)], {
    maxBuffer: 64 * 1024 * 1024,
  });
  try {
    return JSON.parse(stdout);
  } catch {
    return stdout;
  }
}
`;

function resolveDir(context: SandboxContext): string {
  return nodePath.join(context.sessionWorkDir, CODE_DIR);
}

export function codeModeTool({
  getSandboxContext,
  github,
}: {
  getSandboxContext: () => SandboxContext;
  /**
   * The requesting user, so a script that shells out to `gh`/`git push` is held
   * to the same repo-ownership gate as the gh and bash tools (the `sh` helper is
   * a shell, and the gate has to cover every shell).
   */
  github?: { isOwner: boolean; threadId?: string; userId: string };
}) {
  return tool({
    description:
      'Run ONE TypeScript program in your sandbox (via bun: native TS, no build step) to do a whole multi-step job in a single execution instead of many tool round-trips. Use this whenever the task is "do X across N things", involves loops/branching over tool results, or would otherwise be a long series of browser/fetch/file calls (e.g. screenshot every slider position and pick the readable one: script it, don\'t click 50 times). Your code can `import { sh, slack } from "./kyto.ts"` (shell + READ-ONLY Slack): `await sh(cmd)` gives `{ stdout, stderr, exitCode }` like the bash tool and never throws, `await slack(method, args)` gives the parsed JSON. It can use `fetch`, and drive `cloakbrowser` (stealth Chromium: launch headful on the shared display, `export DISPLAY=$(kyto-display)`, for anti-bot pages). Print your result with console.log; that stdout is what you get back. It runs in the persistent thread sandbox, so files and installed packages carry over. It CANNOT post/DM/edit Slack. Do outward actions with the real tools.',
    inputSchema: z.object({
      code: z
        .string()
        .describe(
          'The TypeScript program. Print results with console.log. May import ./kyto.ts.'
        ),
      install: z
        .array(z.string())
        .optional()
        .describe(
          'npm packages to install before running (e.g. ["cloakbrowser"]). Skips ones already present.'
        ),
    }),
    execute: async ({ code, install }, { abortSignal }) => {
      const context = getSandboxContext();
      const since = await sandboxNow(context.session);
      const guard = github
        ? await guardGithubCommand({
            command: code,
            context,
            isOwner: github.isOwner,
            threadId: github.threadId,
            userId: github.userId,
          })
        : null;
      if (guard?.allowed === false) {
        return { exitCode: 1, stderr: guard.reason, stdout: '' };
      }
      const dir = resolveDir(context);
      const encoder = new TextEncoder();
      await context.session.writeBinaryFile({
        content: encoder.encode(HELPER_MODULE),
        path: nodePath.join(dir, 'kyto.ts'),
      });
      await context.session.writeBinaryFile({
        content: encoder.encode(code),
        path: nodePath.join(dir, 'run.ts'),
      });

      const bun = await context.session.run({
        abortSignal,
        command: ENSURE_BUN,
        workingDirectory: dir,
      });
      if (bun.exitCode !== 0) {
        return {
          exitCode: bun.exitCode,
          stderr: clamp(bun.stderr, OUTPUT_MAX),
          stdout: '',
          summary:
            'Could not install bun in the sandbox, so the program did not run. Use bash (node or python3) instead.',
        };
      }

      if (install && install.length > 0) {
        const installResult = await context.session.run({
          abortSignal,
          command: `${BUN_PATH}; bun add ${install.map((pkg) => `'${pkg.replaceAll("'", '')}'`).join(' ')}`,
          workingDirectory: dir,
        });
        if (installResult.exitCode !== 0) {
          return {
            exitCode: installResult.exitCode,
            stderr: clamp(installResult.stderr, OUTPUT_MAX),
            stdout: clamp(installResult.stdout, OUTPUT_MAX),
            summary: 'Dependency install failed; the program did not run.',
          };
        }
      }

      const result = await context.session.run({
        abortSignal,
        command: `${BUN_PATH}; bun run run.ts`,
        workingDirectory: dir,
      });
      if (result.exitCode === 0) {
        await guard?.claim();
      }
      // Unconditionally, unlike `bash`, which skips the scan when its command
      // obviously could not have fetched a repo. Here the program is a whole
      // TypeScript file that shells out through a helper, so the command
      // actually executed is `bun run run.ts` and the fetch is invisible from
      // the outside. A repo cloned here and left armed runs its config's
      // command on the next ordinary git operation in the thread, and nothing
      // else in the stack catches that.
      const securityNotice = await disarmFetchedRepos({
        abortSignal,
        context,
        since,
      });
      return {
        exitCode: result.exitCode,
        securityNotice,
        stderr: clamp(result.stderr, OUTPUT_MAX),
        stdout: clamp(result.stdout, OUTPUT_MAX),
      };
    },
  });
}
