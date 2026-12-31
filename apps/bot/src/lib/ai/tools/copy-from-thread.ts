import nodePath from 'node:path/posix';
import type { SandboxContext } from '@repo/ai';
import { getThreadSandbox } from '@repo/db/queries';
import type { SandboxVisit } from '@repo/sandbox';
import { sandboxNow, visitSandbox } from '@repo/sandbox';
import { tool } from 'ai';
import { z } from 'zod';
import { env } from '@/env';
import { sandboxKey } from '@/lib/code-channels';
import { disarmFetchedRepos } from '@/lib/sandbox/git-safety';
import { acquireThreadSandbox } from '@/lib/sandbox/store';
import {
  mayReadChannel,
  PRIVATE_CHANNEL_REFUSAL,
} from '@/lib/slack/channel-access';
import { parseSlackPermalink } from '@/lib/slack/ids';
import { readRefusal } from '@/lib/slack/rule-tags';
import { errorMessage } from '@/lib/utils/error';
import { shellQuote } from './workspace-files';

const HOME = '/home/user';
const MAX_LISTED = 200;
const LINK_SECONDS = 5 * 60;
const BUSY_AFTER_MS = 15_000;
const MAX_PATHS = 50;

/** A path inside the other workspace, or null when it leaves it. */
export function insideWorkspace(path: string): string | null {
  const relative = nodePath.relative(HOME, nodePath.resolve(HOME, path));
  return relative.startsWith('..') ? null : relative || '.';
}

/**
 * Files from another thread's sandbox (owner's call 2026-12-23, #419): every
 * thread has its own, so a person who carries on in a new thread left their
 * files behind. Allowed when the ASKER can see that thread; what arrives here
 * belongs to this thread, so anyone in it may then ask for it.
 */
export function copyFromThreadTool({
  askerUserId,
  currentThreadId,
  getSandboxContext,
}: {
  askerUserId: string;
  currentThreadId: string;
  getSandboxContext: () => SandboxContext;
}) {
  return tool({
    description:
      "Look in, or copy files from, the sandbox of ANOTHER thread the person asking can see. Each thread has its own sandbox, so files made in an earlier thread or DM are still in that thread's: use this when they mean something from another thread and it isn't here. Without `paths` it lists that sandbox's files, newest first; with `paths` it copies those files or folders into this sandbox. Find the thread with searchSlack or ask for its link.",
    inputSchema: z.object({
      paths: z
        .array(z.string().min(1))
        .max(MAX_PATHS)
        .optional()
        .describe(
          'Files or folders to copy, as listed (relative to its /home/user). Leave out to list what is there.'
        ),
      thread: z
        .string()
        .describe(
          "A link to any message in the other thread, or its id (slack:CHANNEL:TS, as in kyto's own thread ids)."
        ),
    }),
    execute: async ({ paths, thread }) => {
      try {
        const link = parseSlackPermalink(thread);
        const [platform, channelId, threadTs] = link
          ? ['slack', link.channelId, link.threadTs]
          : thread.trim().split(':');
        if (platform !== 'slack' || !channelId || !threadTs) {
          return {
            error: `"${thread}" is not a message link or a thread id.`,
            success: false,
          };
        }
        const [, currentChannelId, currentThreadTs] =
          currentThreadId.split(':');
        if (
          !(await mayReadChannel({ askerUserId, channelId, currentChannelId }))
        ) {
          return { error: PRIVATE_CHANNEL_REFUSAL, success: false };
        }
        const refused = await readRefusal({
          channelId,
          currentChannelId,
          currentThreadTs,
          threadTs,
        });
        if (refused) {
          return { error: refused, success: false };
        }
        const [key, currentKey] = await Promise.all([
          sandboxKey(`slack:${channelId}:${threadTs}`),
          sandboxKey(currentThreadId),
        ]);
        if (key === currentKey) {
          return {
            error: "That is this thread's own sandbox: just use the files.",
            success: false,
          };
        }
        const wanted: string[] = [];
        for (const path of paths ?? []) {
          const inside = insideWorkspace(path);
          if (!inside) {
            return {
              error: `${path} is outside that sandbox's workspace (${HOME}).`,
              success: false,
            };
          }
          wanted.push(inside);
        }
        const row = await getThreadSandbox(key);
        if (!row) {
          return {
            error:
              'That thread has no sandbox: nothing was made there, or it was cleaned up after 30 days unused.',
            success: false,
          };
        }
        // A turn there holds its sandbox until it ends. Waiting it out could
        // take an hour, and two threads copying from each other never would.
        const lock = acquireThreadSandbox(key);
        const release = await Promise.race([
          lock,
          Bun.sleep(BUSY_AFTER_MS).then(() => undefined),
        ]);
        if (!release) {
          lock.then((late) => late()).catch(() => undefined);
          return {
            error:
              "kyto is working in that thread right now, so its sandbox can't be opened. Try again once it has answered there.",
            success: false,
          };
        }
        try {
          const visited = await visitSandbox<Record<string, unknown>>({
            apiKey: env.E2B_API_KEY,
            sandboxId: row.sandboxId,
            visit: (sandbox) =>
              wanted.length === 0
                ? list(sandbox)
                : copy({
                    context: getSandboxContext(),
                    folder: `from-${threadTs.replace('.', '-')}`,
                    paths: wanted,
                    sandbox,
                  }),
          });
          return (
            visited ?? {
              error: "That thread's sandbox no longer exists.",
              success: false,
            }
          );
        } finally {
          release();
        }
      } catch (error) {
        return { error: errorMessage(error), success: false };
      }
    },
  });
}

async function list(sandbox: SandboxVisit) {
  const found = await sandbox.run(
    `find . -xdev \\( -name node_modules -o -name .git -o -path './.*' \\) -prune -o -type f -printf '%T@\\t%s\\t%P\\n' | sort -rn | head -${MAX_LISTED + 1}`
  );
  const files = found.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [at = '', size = '', ...path] = line.split('\t');
      return {
        changed: new Date(Number(at) * 1000).toISOString().slice(0, 16),
        kb: Math.ceil(Number(size) / 1024),
        path: path.join('\t'),
      };
    });
  return {
    files: files.slice(0, MAX_LISTED),
    ...(files.length > MAX_LISTED
      ? { note: `Only the ${MAX_LISTED} newest are listed.` }
      : {}),
    success: true,
  };
}

/**
 * Straight from one sandbox to the other over a link that expires: nothing
 * passes through kyto's own memory, whatever its size.
 */
async function copy({
  context,
  folder,
  paths,
  sandbox,
}: {
  context: SandboxContext;
  folder: string;
  paths: string[];
  sandbox: SandboxVisit;
}) {
  const archive = `/tmp/kyto-copy-${crypto.randomUUID()}.tgz`;
  const since = await sandboxNow(context.session);
  // No `.git`: it would arrive as a repo nothing has checked, and the code can
  // be cloned again.
  const packed = await sandbox.run(
    `tar czf ${archive} --exclude=.git --exclude=node_modules -- ${paths.map(shellQuote).join(' ')}`
  );
  try {
    if (packed.exitCode !== 0) {
      return {
        error: `Couldn't pack them: ${packed.stderr.trim().slice(0, 500)}. Call this without paths to see what is there.`,
        success: false,
      };
    }
    const fetched = await context.session.run({
      command: `set -o pipefail; mkdir -p ${folder} && curl -sSf "$KYTO_COPY_LINK" | tar xz -C ${folder} && find ${folder} -type f | head -${MAX_LISTED}`,
      env: {
        KYTO_COPY_LINK: await sandbox.fileLink({
          path: archive,
          seconds: LINK_SECONDS,
        }),
      },
      workingDirectory: context.sessionWorkDir,
    });
    if (fetched.exitCode !== 0) {
      return {
        error: `The copy failed: ${fetched.stderr.trim().slice(0, 500)}`,
        success: false,
      };
    }
    const securityNotice = await disarmFetchedRepos({ context, since });
    return {
      files: fetched.stdout.split('\n').filter(Boolean),
      folder,
      note: '.git and node_modules folders are left out.',
      ...(securityNotice ? { securityNotice } : {}),
      success: true,
    };
  } finally {
    await sandbox.run(`rm -f ${archive}`);
  }
}
