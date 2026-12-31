import nodePath from 'node:path/posix';
import type { SandboxContext } from '@repo/ai';
import { WebClient } from '@slack/web-api';
import { tool } from 'ai';
import { z } from 'zod';
import { env } from '@/env';
import { isSlackFileHost } from '@/harness/file-host';
import { decodeThreadId } from '@/harness/thread-id';
import { slack } from '@/lib/chat';
import { askerMayUseFile, slackFileSchema } from '@/lib/slack/file-access';
import { askerSlackToken, slackAuthorizeUrl } from '@/lib/slack-oauth';
import { errorMessage } from '@/lib/utils/error';
import { sanitizeFilename } from '@/lib/utils/sanitize';

const SLACK_FILE_ID = /(?<fileId>F[A-Z0-9]{6,})/u;
// Nothing here had a deadline, so one stalled download hung until the 5-min
// watchdog — and then hung again on every fallback model (#40).
const DOWNLOAD_TIMEOUT_MS = 90_000;
// The whole body is buffered on kyto's host before it goes to the sandbox.
const MAX_FILE_BYTES = 200 * 1024 * 1024;

const NOT_VISIBLE = /file_not_found|not_visible|access_denied|missing_scope/u;
const LOOKUP_TIMEOUT_MS = 30_000;

type FileInfo = NonNullable<
  Awaited<ReturnType<WebClient['files']['info']>>['file']
>;

/** A Slack file's details, and how to download it as whoever could see it. */
async function openFile({
  askerUserId,
  asUserAccount,
  fileId,
  threadId,
}: {
  askerUserId: string;
  asUserAccount: boolean;
  fileId: string;
  threadId: string;
}): Promise<{
  /** Opened with the asker's own account: nobody else here may see it. */
  asAsker?: boolean;
  headers: (url: string) => Record<string, string>;
  info?: FileInfo;
}> {
  try {
    const { file } = await slack.webClient.files.info({ file: fileId });
    // The app also sees files in private places the asker isn't in; for those
    // only the asker's own account, below, says whether they may.
    if (
      await askerMayUseFile({
        askerUserId,
        file: slackFileSchema.parse(file),
        need: 'read',
        threadId,
      })
    ) {
      return { headers: appHeaders, info: file };
    }
  } catch (error) {
    if (!NOT_VISIBLE.test(errorMessage(error))) {
      throw error;
    }
  }
  // Slack shows the app only files from channels it is in, so an image in a
  // public channel kyto had just read was "not found" (#330). kyto's user
  // account sees those too, but also its own DMs: only a file posted in a
  // public channel, or in the conversation it is answering, comes from it.
  if (slack.userAccountId) {
    const file = await slack
      .requireUserAccountClient()
      .files.info({ file: fileId })
      .then((result) => result.file)
      .catch(() => undefined);
    const here =
      asUserAccount &&
      [
        ...(file?.channels ?? []),
        ...(file?.groups ?? []),
        ...(file?.ims ?? []),
      ].includes(decodeThreadId(threadId).channel);
    if (file && (file.is_public === true || here)) {
      return {
        headers: (url) => slack.userAccountFileHeaders(url),
        info: file,
      };
    }
  }
  // Anything else is private: exactly what the ASKER can open, as them.
  const token = await askerSlackToken(askerUserId);
  let reason = "their Slack account isn't connected to kyto";
  if (token) {
    try {
      const { file } = await new WebClient(token, {
        timeout: LOOKUP_TIMEOUT_MS,
      }).files.info({ file: fileId });
      return {
        asAsker: true,
        headers: () => ({ Authorization: `Bearer ${token}` }),
        info: file,
      };
    } catch (error) {
      reason = errorMessage(error).includes('missing_scope')
        ? "their connected Slack account hasn't allowed kyto to read files yet"
        : "their own Slack account can't open it either";
    }
  }
  const connect = reason.includes("can't open")
    ? undefined
    : slackAuthorizeUrl(askerUserId);
  throw new Error(
    `kyto can't open ${fileId} for this person: it isn't in a public channel or anywhere both they and kyto are, and ${reason}. The same id won't work on a retry.${connect ? ` They can connect it here: ${connect}` : ' Ask them to upload the file here, or check the link.'}`
  );
}

const appHeaders = () => ({ Authorization: `Bearer ${env.SLACK_BOT_TOKEN}` });

export function getFileTool({
  askerUserId,
  asUserAccount,
  currentThreadId,
  getSandboxContext,
}: {
  askerUserId: string;
  asUserAccount: boolean;
  currentThreadId: string;
  getSandboxContext: () => SandboxContext | undefined;
}) {
  return tool({
    description:
      "Download a Slack file into the sandbox workspace so you can read it. Works for uploads, snippets, images, canvases, and any Slack file type, in this conversation, any public channel, or a private one the person asking is in (with their connected Slack account). Accepts a Slack file URL, permalink, or file ID. Use the exact F… id from a message's `[attachments: …]` or its permalink; never guess one. For an image, give `filename` the right extension (.png, .jpg, .webp) so viewImage can open it.",
    inputSchema: z.object({
      file: z
        .string()
        .min(1)
        .describe('A Slack file URL, permalink, or file ID (e.g. F0123ABCD).'),
      filename: z
        .string()
        .min(1)
        .optional()
        .describe('Optional name to save the file as.'),
    }),
    execute: async ({ file, filename }, { abortSignal }) => {
      const sandboxContext = getSandboxContext();
      if (!sandboxContext) {
        throw new Error('No active sandbox session is available.');
      }
      const signal = AbortSignal.any([
        ...(abortSignal ? [abortSignal] : []),
        AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      ]);
      const timedOut = new Promise<never>((_, reject) => {
        signal.addEventListener(
          'abort',
          () =>
            reject(
              new Error(
                `Downloading ${file} took over ${DOWNLOAD_TIMEOUT_MS / 1000}s and was stopped. Don't retry getFile for this file; tell the person it couldn't be downloaded.`
              )
            ),
          { once: true }
        );
      });
      // The timer fires long after a download that finished; without a
      // handler that late rejection would be an unhandled one.
      timedOut.catch(() => undefined);

      const fileId = SLACK_FILE_ID.exec(file)?.[1];
      const { asAsker, headers, info } = fileId
        ? await Promise.race([
            openFile({
              askerUserId,
              asUserAccount,
              fileId,
              threadId: currentThreadId,
            }),
            timedOut,
          ])
        : { asAsker: false, headers: appHeaders, info: undefined };
      if (info?.size && info.size > MAX_FILE_BYTES) {
        throw new Error(
          `${info.name ?? file} is ${Math.round(info.size / 1024 / 1024)} MB: over getFile's ${MAX_FILE_BYTES / 1024 / 1024} MB limit.`
        );
      }
      const url =
        info?.url_private_download ??
        info?.url_private ??
        (file.startsWith('http') ? file : undefined);
      if (!url) {
        throw new Error(`Could not resolve a download URL for: ${file}`);
      }
      // Never attach a Slack token to a non-Slack host. This tool is only for
      // Slack files; use fetchUrl (or bash/curl in the sandbox) for other URLs.
      if (!isSlackFileHost(url)) {
        throw new Error(
          'getFile only downloads Slack-hosted files. For any other URL use fetchUrl or fetch it from the sandbox: the bot token is never sent to a non-Slack host.'
        );
      }

      const response = await Promise.race([
        fetch(url, {
          headers: headers(url),
          signal,
        }),
        timedOut,
      ]);
      if (!response.ok) {
        throw new Error(`Failed to download Slack file: ${response.status}`);
      }
      // A token that can't open the file gets Slack's sign-in page, as a 200.
      if (
        response.headers.get('content-type')?.startsWith('text/html') &&
        info?.mimetype !== 'text/html' &&
        info?.filetype !== 'quip'
      ) {
        throw new Error(
          `Slack answered with its sign-in page instead of ${info?.name ?? file}, so kyto can't download it.`
        );
      }
      const bytes = new Uint8Array(
        await Promise.race([response.arrayBuffer(), timedOut])
      );

      const name =
        sanitizeFilename(filename ?? info?.name ?? fileId ?? 'slack-file') ||
        'slack-file';
      const path = nodePath.join(
        sandboxContext.sessionWorkDir,
        'downloads',
        name
      );
      await sandboxContext.session.writeBinaryFile({ content: bytes, path });

      return {
        filename: name,
        mimeType: info?.mimetype,
        path,
        success: true,
        summary: `Downloaded ${name} to ${path}.${asAsker ? ' It is from a private conversation, opened with the asker’s own account: use it to answer them, but post the file or quote it at length here only if they asked for that.' : ''}`,
      };
    },
  });
}
