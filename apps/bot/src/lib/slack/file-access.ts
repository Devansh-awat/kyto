// Whether the person asking may have kyto open or change a Slack file. The app
// opens every file and canvas shared anywhere it is, so an id alone was enough
// to have kyto read out, or edit, a private one the asker can't see (owner's
// ask 2026-12-24). The rule is channel-access's: only what they could open
// themselves, checked against what Slack says about the file. Fails closed.

import { z } from 'zod';
import { channelIdFromThreadId } from '@/harness/thread-id';
import { slack } from '@/lib/chat';
import { mayReadChannel } from '@/lib/slack/channel-access';

const shareSchema = z.looseObject({ access: z.string().optional() });

export const slackFileSchema = z.looseObject({
  canvas_creator_id: z.string().optional(),
  channels: z.array(z.string()).optional(),
  dm_mpdm_users_with_file_access: z
    .array(z.looseObject({ access: z.string(), user_id: z.string() }))
    .optional(),
  editors: z.array(z.string()).optional(),
  groups: z.array(z.string()).optional(),
  id: z.string().optional(),
  ims: z.array(z.string()).optional(),
  org_or_workspace_access: z.string().optional(),
  permalink: z.string().optional(),
  shares: z
    .record(z.string(), z.record(z.string(), z.array(shareSchema)))
    .optional(),
  title: z.string().optional(),
  url_private_download: z.string().optional(),
  user: z.string().optional(),
});

export type SlackFile = z.infer<typeof slackFileSchema>;
export type FileNeed = 'edit' | 'read';

const OPENS = new Set(['comment', 'read', 'write']);

/**
 * `linkedHere` says whether kyto itself linked the file in this conversation:
 * the only trace of who a canvas of kyto's is for when Slack recorded no share.
 */
export async function mayUseFile({
  askerUserId,
  file,
  linkedHere,
  mayRead,
  need,
  ownIds,
}: {
  askerUserId: string;
  file: SlackFile;
  linkedHere: () => Promise<boolean>;
  mayRead: (channelId: string) => Promise<boolean>;
  need: FileNeed;
  /** kyto's own Slack ids. */
  ownIds: (string | undefined)[];
}): Promise<boolean> {
  const enough = (access: string | undefined) =>
    need === 'edit' ? access === 'write' : OPENS.has(access ?? '');
  if (
    file.user === askerUserId ||
    file.canvas_creator_id === askerUserId ||
    file.editors?.includes(askerUserId) ||
    enough(file.org_or_workspace_access) ||
    file.dm_mpdm_users_with_file_access?.some(
      ({ access, user_id }) => user_id === askerUserId && enough(access)
    )
  ) {
    return true;
  }
  const isOwn = [file.user, file.canvas_creator_id].some(
    (id) => id && ownIds.includes(id)
  );
  const conversations = [
    ...new Set([
      ...(file.channels ?? []),
      ...(file.groups ?? []),
      ...(file.ims ?? []),
    ]),
  ];
  const shares = Object.values(file.shares ?? {});
  for (const channelId of conversations) {
    // kyto edits its own canvases for whoever can see them; somebody else's
    // only for people it was shared with to edit.
    const strongEnough =
      need === 'read' ||
      isOwn ||
      shares.some((byChannel) =>
        byChannel[channelId]?.some(({ access }) => enough(access))
      );
    // biome-ignore lint/performance/noAwaitInLoops: stops at the first conversation that allows it.
    if (strongEnough && (await mayRead(channelId))) {
      return true;
    }
  }
  return isOwn && conversations.length === 0 && (await linkedHere());
}

/** Whether a message of kyto's own in this thread carries the file's id. */
async function kytoLinked({
  fileId,
  threadId,
}: {
  fileId: string;
  threadId: string;
}): Promise<boolean> {
  const { messages } = await slack.fetchMessages(threadId, { cached: true });
  return messages.some(
    ({ author, raw, text }) =>
      author.isMe && JSON.stringify([text, raw]).includes(fileId)
  );
}

/** `mayUseFile` for a turn in `threadId`. An error is a no. */
export async function askerMayUseFile({
  askerUserId,
  file,
  need,
  threadId,
}: {
  askerUserId: string;
  file: SlackFile;
  need: FileNeed;
  threadId: string;
}): Promise<boolean> {
  const currentChannelId = channelIdFromThreadId(threadId);
  try {
    return await mayUseFile({
      askerUserId,
      file,
      linkedHere: async () =>
        file.id ? await kytoLinked({ fileId: file.id, threadId }) : false,
      mayRead: (channelId) =>
        mayReadChannel({ askerUserId, channelId, currentChannelId }),
      need,
      ownIds: [slack.botUserId, slack.userAccountId],
    });
  } catch {
    return false;
  }
}
