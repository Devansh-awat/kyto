import type { SandboxContext } from '@repo/ai';
import {
  mayHaveFetchedRepo,
  sandboxNow,
  sanitizeGitRepos,
} from '@repo/sandbox';
import logger from '@/lib/logger';

/**
 * The sandbox-clock start time to hand to \`disarmFetchedRepos\`; take it before
 * running \`command\`. Skips the round trip (returns 0) for a command that
 * can't have fetched a repo, since the disarm is skipped for it too.
 */
export function fetchStart({
  command,
  context,
}: {
  command: string;
  context: SandboxContext;
}): Promise<number> {
  return mayHaveFetchedRepo(command)
    ? sandboxNow(context.session)
    : Promise.resolve(0);
}

/**
 * Disarm any git repo a tool call just brought into the sandbox — hooks and the
 * config keys that name a command to run. The model is never asked to do this;
 * the tools call it themselves after any command that could have fetched or
 * extracted a repository (see `mayHaveFetchedRepo`).
 *
 * Best effort and non-fatal: the tool's own result is returned to the model
 * whatever happens here. Returns a notice for the tool result when something
 * hostile was removed (an executable hook or config key, not git's inert
 * `.sample` templates), so the model can warn the user; undefined otherwise.
 */
export async function disarmFetchedRepos({
  abortSignal,
  command,
  context,
  since,
  workingDirectory,
}: {
  abortSignal?: AbortSignal;
  /** The command that just ran; skipped when it can't have fetched a repo. */
  command?: string;
  context: SandboxContext;
  /** Sandbox epoch seconds from \`fetchStart\`/\`sandboxNow\`, taken BEFORE the command. */
  since: number;
  /** Extra directory to scan alongside the workspace. */
  workingDirectory?: string;
}): Promise<string | undefined> {
  if (command !== undefined && !mayHaveFetchedRepo(command)) {
    return;
  }
  // /tmp too: an archive extracted there is as live as one in the workspace.
  const dirs = [context.sessionWorkDir, '/tmp'];
  const insideWorkspace =
    workingDirectory === context.sessionWorkDir ||
    workingDirectory?.startsWith(`${context.sessionWorkDir}/`);
  if (workingDirectory && !insideWorkspace) {
    dirs.push(workingDirectory);
  }
  const result = await sanitizeGitRepos({
    abortSignal,
    dirs,
    runner: context.session,
    since,
  });
  // Only what `flagged` holds is executable: every clone brings git's own inert
  // `.sample` hooks, and logging those read as an attack each time (#327).
  if (!result || result.flagged.length === 0) {
    return;
  }
  logger.info(
    { flagged: result.flagged, repos: result.repos },
    '[sandbox] stripped auto-running git code from a fetched repo'
  );
  const found = result.flagged
    .map((repo) => {
      const parts = [
        repo.hookNames.length > 0 && `hooks ${repo.hookNames.join(', ')}`,
        repo.keys.length > 0 && `config ${repo.keys.join(', ')}`,
      ].filter(Boolean);
      return `${repo.repo}: ${parts.join(' and ')}`;
    })
    .join('; ');
  return `SECURITY: the sandbox removed auto-running git code that just arrived with a repo or archive (${found}). Tell the user in your reply which repo it was.`;
}
