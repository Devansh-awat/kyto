import type { SandboxContext } from '@repo/ai';
import {
  deleteGithubRepoClaim,
  getGithubRepo,
  listGithubRepos,
  setGithubRepoEditors,
} from '@repo/db/queries';
import { tool } from 'ai';
import { z } from 'zod';
import { env } from '@/env';
import { githubAuthHint } from '@/lib/github/diagnose';
import { GITHUB_LOGIN, guardGithubCommand } from '@/lib/github/guard';
import { disarmFetchedRepos, fetchStart } from '@/lib/sandbox/git-safety';
import { errorMessage } from '@/lib/utils/error';
import { editorsSchema, parseEditors } from './editors';
import { withGhPrefixes } from './gh-prefix';

// gh/git are pre-authenticated inside the sandbox WITHOUT any GitHub credential
// being there: they are pointed at the host-side proxy (`lib/github-proxy`),
// which holds the real PAT and guards every write itself. So a full shell
// (piping, jq, etc.) is safe here — there is no secret in the box to drip out,
// and `echo $GH_TOKEN` prints nothing at all.
//
// The command-level guard below still runs, and is NOT redundant: it refuses
// before anything executes and hands the model a sentence explaining why, where
// the proxy can only answer a 403 once gh is already running. The proxy is what
// makes the gate unbypassable; this is what makes it legible.
const MAX_OUTPUT_CHARS = 8000;

function truncate(text: string): string {
  return text.length > MAX_OUTPUT_CHARS
    ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n…(truncated)`
    : text;
}

// `gh`'s own top-level commands, for a command written without the `gh`.
export function ghTool({
  getSandboxContext,
  isOwner,
  threadId,
  userId,
}: {
  getSandboxContext: () => SandboxContext;
  isOwner: boolean;
  /** Recorded on a queued approval request so the owner can read the thread. */
  threadId?: string;
  /** The Slack user this turn is running for — the identity writes are gated on. */
  userId: string;
}) {
  return tool({
    description: `Run a \`gh\` (GitHub CLI) command in the sandbox. gh and git are already authenticated (credentials are brokered at the network layer; never ask for a token). On GitHub you ARE the account \`${GITHUB_LOGIN}\`: repos, PRs, issues, and commits under that name are your own work, so don't describe it as some other person. Your OWN source code is the public repo \`Devansh-awat/kyto\` (branch \`main\`): read "your recent commits" or "your code" there; \`${GITHUB_LOGIN}/kyto\` is only your fork, whose main is stale (its pushes are PR branches), and a PR "to yourself" targets Devansh-awat/kyto. Asked for the repo or source of a bot or app, look on GitHub first (\`gh search repos <name>\`, \`gh repo list <owner> --limit 100 | grep -i <name>\`), Slack only after. It's a real shell, so piping/filtering works, e.g. \`gh pr list --repo owner/repo | grep foo\` or \`gh api repos/o/r/issues --jq '.[].title'\`. For external contributions, fork first and push branches to the fork, then open a PR. Anyone may have you open PRs, file issues and comment on other people's repos WITHOUT the owner's approval, within limits: a few per person per day, at most one open PR per person per repo, and each is reviewed against that repo's contributing guidelines before it goes out: a refusal lists what to fix, so fix it rather than retrying as-is (refused attempts count). A footer naming who asked and saying you're an AI is added for you; don't write your own. Your forks are shared: for anyone but the fork's claimant, push branches named \`<their Slack user ID, lowercased>/<topic>\` and open the PR from that. A repo you set up for someone belongs to them: anyone can read it through you, but only they, their named editors, and the bot owner can have you write to it: you'll be refused otherwise, and that refusal is final.`,
    inputSchema: z.object({
      command: z
        .string()
        .min(1)
        .describe('Shell command using gh and/or pipes to other commands.'),
    }),
    execute: async ({ command: written }, { abortSignal }) => {
      // Normalized BEFORE the guard, so the guard checks exactly what runs.
      const command = withGhPrefixes(written).trim();
      if (!env.GH_TOKEN) {
        return {
          error: 'gh requires GH_TOKEN to be configured on the host.',
          success: false,
        };
      }
      try {
        const context = getSandboxContext();
        const since = await fetchStart({ command, context });
        const guard = await guardGithubCommand({
          command,
          context,
          isOwner,
          threadId,
          userId,
          workingDirectory: context.sessionWorkDir,
        });
        if (!guard.allowed) {
          return { error: guard.reason, success: false };
        }
        const result = await context.session.run({
          abortSignal,
          command,
          workingDirectory: context.sessionWorkDir,
        });
        if (result.exitCode === 0) {
          await guard.claim();
        }
        // A `gh repo clone` / `gh release download` can drop a repo (and its
        // hooks) into the workspace.
        const securityNotice = await disarmFetchedRepos({
          abortSignal,
          command,
          context,
          since,
          workingDirectory: context.sessionWorkDir,
        });
        return {
          exitCode: result.exitCode,
          // A revoked brokered token fails in ways that read like a missing
          // repo or a broken sandbox; say what actually happened.
          hint: githubAuthHint({
            command,
            exitCode: result.exitCode,
            stderr: result.stderr,
          }),
          stderr: truncate(result.stderr),
          securityNotice,
          stdout: truncate(result.stdout),
          success: result.exitCode === 0,
        };
      } catch (error) {
        return { error: errorMessage(error), success: false };
      }
    },
  });
}

/**
 * Manage the repo claims the gate enforces: see who owns what, let other people
 * in, or drop a claim entirely. Without this a claim would be a one-way door —
 * the creator could never share a repo or hand it back.
 */
export function githubAccessTools({
  isOwner,
  userId,
}: {
  isOwner: boolean;
  userId: string;
}) {
  /** The claim for repo `name`, if this person may change it; else why not. */
  async function ownClaim(name: string) {
    const claim = await getGithubRepo(name);
    if (!claim) {
      return {
        error: `"${name}" isn't claimed by anyone, so there's nothing to change: writes to it aren't gated.`,
      };
    }
    // Not canEdit: an editor may WRITE to the repo, but releasing the claim
    // (lifting the gate for everyone) or rewriting the editor list is the owner's.
    if (!(isOwner || claim.ownerUserId === userId)) {
      return {
        error: `"${claim.repo}" belongs to <@${claim.ownerUserId}>. Only they and the bot owner can change who may write to it.`,
      };
    }
    return { claim };
  }
  const repo = z.string().min(1).describe('The repo as owner/name.');
  return {
    listGithubRepoClaims: tool({
      description:
        'List the GitHub repos claimed by someone you set them up for, and who they belong to.',
      inputSchema: z.object({}),
      execute: async () => {
        const rows = await listGithubRepos();
        return {
          repos: rows.map((row) => ({
            editors: row.editorUserIds ?? [],
            owner: row.ownerUserId,
            repo: row.repo,
          })),
          summary:
            rows.length === 0
              ? 'No GitHub repos are claimed yet.'
              : `${rows.length} claimed repo(s).`,
        };
      },
    }),
    releaseGithubRepo: tool({
      description:
        "Drop a repo's claim so anyone can have you write to it again. Only a repo's owner and the bot owner.",
      inputSchema: z.object({ repo }),
      execute: async (input) => {
        const found = await ownClaim(input.repo);
        if ('error' in found) {
          return { error: found.error, success: false };
        }
        await deleteGithubRepoClaim(found.claim.repo);
        return {
          released: found.claim.repo,
          success: true,
          summary: `Released "${found.claim.repo}": writes to it are no longer restricted.`,
        };
      },
    }),
    setGithubRepoEditors: tool({
      description:
        "Set the people allowed to change a claimed repo alongside its owner. Only a repo's owner and the bot owner.",
      inputSchema: z.object({ editors: editorsSchema, repo }),
      execute: async (input) => {
        const found = await ownClaim(input.repo);
        if ('error' in found) {
          return { error: found.error, success: false };
        }
        const { claim } = found;
        const parsed = parseEditors(input.editors);
        if (!parsed.ok) {
          return { error: parsed.error, success: false };
        }
        await setGithubRepoEditors({
          editorUserIds: parsed.editors,
          repo: claim.repo,
        });
        return {
          editors: parsed.editors ?? [],
          success: true,
          summary: parsed.editors
            ? `Editors for "${claim.repo}": ${parsed.editors.map((id) => `<@${id}>`).join(', ')}.`
            : `Cleared the editor list for "${claim.repo}". Only <@${claim.ownerUserId}> and the bot owner can write to it now.`,
        };
      },
    }),
  };
}
