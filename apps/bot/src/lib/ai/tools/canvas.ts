import { tool } from 'ai';
import { z } from 'zod';
import { env } from '@/env';
import type { ThreadHandle as Thread } from '@/harness/thread';
import { slack } from '@/lib/chat';
import logger from '@/lib/logger';
import type { CanvasBlock } from '@/lib/slack/canvas-markdown';
import {
  parseCanvas,
  planCanvasEdit,
  renderCanvas,
  withHardBreaks,
  withoutTitle,
} from '@/lib/slack/canvas-markdown';
import {
  mayReadChannel,
  PRIVATE_CHANNEL_REFUSAL,
} from '@/lib/slack/channel-access';
import type { FileNeed, SlackFile } from '@/lib/slack/file-access';
import { askerMayUseFile, slackFileSchema } from '@/lib/slack/file-access';
import { toChatSlackChannelId, toRawSlackChannelId } from '@/lib/slack/ids';
import { joinRefusal } from '@/lib/slack/rule-tags';
import { errorMessage } from '@/lib/utils/error';

const DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_EDITS = 20;
// What an edit hands back, so it needs no second read to check (#329).
const RESULT_CONTENT_MAX = 6000;

/** What this turn knows of the canvases it touched, shared by the tools. */
export interface CanvasTurn {
  askerUserId: string;
  /** The last canvas created or edited. */
  last?: string;
  /** Canvases the asker may use here: made this turn, or checked already. */
  opened: Map<string, FileNeed>;
  /** Each canvas's markdown as this turn last read or wrote it. */
  seen: Map<string, string>;
  threadId: string;
}

const canvasResponseSchema = z.looseObject({
  canvas_id: z.string().optional(),
  error: z.string().optional(),
  ok: z.boolean(),
});

const filesInfoSchema = z.looseObject({
  error: z.string().optional(),
  file: slackFileSchema.optional(),
  ok: z.boolean(),
});

const okSchema = z.looseObject({
  error: z.string().optional(),
  ok: z.boolean(),
});

// The bot can only act in channels it has joined. When a public-channel call
// fails with not_in_channel, join once and let the caller retry. Private
// channels (and DMs) can't be auto-joined, so those errors surface as-is. This
// is silent on purpose — joining to read or attach a canvas should not post a
// "kyto is available" style message into the channel.
async function joinPublicChannelOnce(channelId: string): Promise<void> {
  // RFC 2i: not into a channel whose tags forbid it (the retry then fails
  // with Slack's own not_in_channel).
  if (await joinRefusal(channelId)) {
    return;
  }
  await slack.webClient
    .apiCall('conversations.join', { channel: channelId })
    .catch(() => undefined);
}

// Add a canvas to the channel's bookmark bar so it shows up as a clickable tab.
// conversations.canvases.create attaches the canvas to the channel, but it does
// not always surface in the header tabs; bookmarking its permalink does. Best
// effort — returns whether the tab was added so the caller can report honestly.
async function addCanvasTab({
  canvasId,
  channelId,
  title,
}: {
  canvasId: string;
  channelId: string;
  title?: string;
}): Promise<boolean> {
  try {
    const info = filesInfoSchema.parse(
      await slack.webClient.apiCall('files.info', { file: canvasId })
    );
    const link = info.file?.permalink;
    if (!(info.ok && link)) {
      return false;
    }
    const result = okSchema.parse(
      await slack.webClient.apiCall('bookmarks.add', {
        channel_id: channelId,
        link,
        title: title ?? info.file?.title ?? 'Canvas',
        type: 'link',
      })
    );
    return result.ok;
  } catch (error) {
    logger.warn({ error: errorMessage(error) }, '[canvasWrite] add-tab failed');
    return false;
  }
}

// Slack's canonical permalink for a canvas. Worth a `files.info` round trip:
// the /canvas/<id> URL a model composes by hand unfurls as a "Sign in to Slack"
// card on an enterprise grid and often doesn't open the document at all.
async function canvasLink(canvasId: string): Promise<string | undefined> {
  try {
    const info = filesInfoSchema.parse(
      await slack.webClient.apiCall('files.info', { file: canvasId })
    );
    return (info.ok ? info.file?.permalink : undefined) ?? workspaceLink();
  } catch (error) {
    logger.warn(
      { error: errorMessage(error) },
      '[canvas] permalink lookup failed'
    );
    return workspaceLink();
  }

  // files.info right after a create can come back without the permalink, and
  // the model then told the owner it had no link (issue #72). This is the
  // shape Slack's own permalink takes, built from the workspace's URL.
  function workspaceLink(): string | undefined {
    return slack.teamUrl && slack.teamId
      ? new URL(`docs/${slack.teamId}/${canvasId}`, slack.teamUrl).toString()
      : undefined;
  }
}

/**
 * A canvas's details, if the asker may have kyto do this with it. Throws what
 * to tell them if not, or Slack's reason when it can't be opened.
 */
async function openCanvas({
  canvasId,
  need,
  turn,
}: {
  canvasId: string;
  need: FileNeed;
  turn: CanvasTurn;
}): Promise<SlackFile> {
  const info = filesInfoSchema.parse(
    await slack.webClient.apiCall('files.info', { file: canvasId })
  );
  if (!(info.ok && info.file)) {
    throw new Error(`Could not load canvas: ${info.error ?? 'no such file'}`);
  }
  const known = turn.opened.get(canvasId);
  if (known !== 'edit' && known !== need) {
    const { askerUserId, threadId } = turn;
    const { file } = info;
    if (!(await askerMayUseFile({ askerUserId, file, need, threadId }))) {
      throw new Error(
        need === 'edit'
          ? "The person asking can't edit that canvas themselves, so kyto won't change it for them. Someone who can edit it has to ask, or share it with them to edit."
          : "The person asking can't open that canvas themselves, so kyto won't read it for them. It has to be shared with them, or in a conversation they are in, first."
      );
    }
    turn.opened.set(canvasId, need);
  }
  return info.file;
}

/** A canvas as it is now. */
async function readCanvas({
  canvasId,
  need = 'edit',
  turn,
}: {
  canvasId: string;
  need?: FileNeed;
  turn: CanvasTurn;
}): Promise<{
  blocks: CanvasBlock[];
  link?: string;
  title?: string;
}> {
  const file = await openCanvas({ canvasId, need, turn });
  if (!file.url_private_download) {
    throw new Error('Could not load canvas: no downloadable content');
  }
  const response = await fetch(file.url_private_download, {
    headers: { Authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Failed to download canvas content: ${response.status}`);
  }
  return {
    blocks: parseCanvas(await response.text()),
    link: file.permalink,
    title: file.title,
  };
}

async function changeCanvas({
  canvasId,
  change,
}: {
  canvasId: string;
  change: {
    markdown?: string;
    operation: 'delete' | 'insert_at_end' | 'replace';
    sectionId?: string;
  };
}): Promise<void> {
  const result = canvasResponseSchema.parse(
    await slack.webClient.apiCall('canvases.edit', {
      canvas_id: canvasId,
      changes: [
        {
          operation: change.operation,
          ...(change.sectionId ? { section_id: change.sectionId } : {}),
          ...(change.markdown
            ? {
                document_content: {
                  markdown: change.markdown,
                  type: 'markdown',
                },
              }
            : {}),
        },
      ],
    })
  );
  if (!result.ok) {
    throw new Error(`Canvas edit failed: ${result.error}`);
  }
}

/** The canvas after a change, for the result, and as what this turn has seen. */
async function readBack({
  canvasId,
  turn,
}: {
  canvasId: string;
  turn: CanvasTurn;
}) {
  const { blocks, link } = await readCanvas({ canvasId, turn });
  const content = renderCanvas(blocks);
  turn.last = canvasId;
  turn.seen.set(canvasId, content);
  return {
    content:
      content.length > RESULT_CONTENT_MAX
        ? `${content.slice(0, RESULT_CONTENT_MAX)}\n… [${content.length - RESULT_CONTENT_MAX} more characters]`
        : content,
    link: link ?? (await canvasLink(canvasId)),
  };
}

const filesListSchema = z.looseObject({
  error: z.string().optional(),
  files: z
    .array(
      z.looseObject({
        id: z.string().optional(),
        permalink: z.string().optional(),
        title: z.string().optional(),
      })
    )
    .optional(),
  ok: z.boolean(),
});

function channelIdFromThread(thread: Thread): string | undefined {
  const [platform, channelId] = thread.id.split(':');
  return platform === 'slack' ? channelId : undefined;
}

export function canvasListTool({
  askerUserId,
  thread,
}: {
  askerUserId: string;
  thread: Thread;
}) {
  return tool({
    description:
      'List existing Slack canvases in a channel so you can discover one to read or edit. Defaults to the current channel; pass channelId to inspect another channel (e.g. to review a canvas in #some-channel). Returns canvas ids, titles and links.',
    inputSchema: z.object({
      channelId: z
        .string()
        .min(1)
        .optional()
        .describe(
          'Channel to list canvases in. Accepts a raw id (C0123ABC), a slack: id, or a #channel mention. Defaults to the current channel.'
        ),
    }),
    execute: async ({ channelId: requestedChannelId }) => {
      try {
        const channelId = requestedChannelId
          ? toRawSlackChannelId(toChatSlackChannelId(requestedChannelId))
          : channelIdFromThread(thread);
        if (!channelId) {
          return {
            error: 'Could not resolve a Slack channel for this thread.',
            success: false,
          };
        }
        const currentChannelId = channelIdFromThread(thread);
        if (
          !(await mayReadChannel({ askerUserId, channelId, currentChannelId }))
        ) {
          return { error: PRIVATE_CHANNEL_REFUSAL, success: false };
        }
        const listCanvases = async () =>
          filesListSchema.parse(
            await slack.webClient.apiCall('files.list', {
              channel: channelId,
              types: 'canvases',
            })
          );
        let result = await listCanvases();
        // Bot isn't in the (public) channel — join silently and retry once so
        // "review the canvas in #other-channel" works without manual invites.
        if (!result.ok && result.error === 'not_in_channel') {
          await joinPublicChannelOnce(channelId);
          result = await listCanvases();
        }
        if (!result.ok) {
          return {
            error: `Could not list canvases: ${result.error}`,
            success: false,
          };
        }
        const canvases = (result.files ?? []).map((file) => ({
          canvasId: file.id,
          link: file.permalink,
          title: file.title,
        }));
        return {
          canvases,
          success: true,
          summary: `Found ${canvases.length} canvas${canvases.length === 1 ? '' : 'es'} in this channel.`,
        };
      } catch (error) {
        logger.warn({ error: errorMessage(error) }, '[canvasList] failed');
        return { error: errorMessage(error), success: false };
      }
    },
  });
}

export function canvasWriteTool({
  thread,
  turn,
}: {
  thread: Thread;
  /**
   * `last` is the canvas this turn created or edited last. A canvas is almost
   * always created and then immediately filled in, and the edit call carries a
   * whole document in `markdown`, big enough to be cut off mid-argument, which
   * drops the trailing fields. When that ate `canvasId`, every retry was
   * refused for an id the model had, and it looped until the turn died with
   * the canvas still holding placeholder text. `markdown` is LAST in the
   * schema for the same reason.
   */
  turn: CanvasTurn;
}) {
  return tool({
    description:
      'Create a Slack canvas (a rich, persistent document), add to its end, or replace all of it. To change part of one (a line, a list item, a section), use canvasEdit. Use to capture meeting notes, decisions, specs, runbooks, or any long-lived structured content. Prefer this over long messages for content the team will return to. When you share it afterwards, post the `link` this returns as a labelled markdown link ([Title](link)). Never paste a canvas URL you composed yourself, and never paste one bare.',
    inputSchema: z.object({
      // Everything short comes FIRST and `markdown` comes LAST, deliberately:
      // models emit JSON arguments in schema order, so if the call is truncated
      // it loses the tail of the document rather than the id that identifies
      // which document to write to.
      mode: z
        .enum(['create-channel', 'create-standalone', 'edit'])
        .describe(
          'create-channel: attach a canvas to the current channel. create-standalone: a free-floating canvas. edit: add to or replace an existing canvas (requires canvasId).'
        ),
      canvasId: z
        .string()
        .min(1)
        .optional()
        .describe(
          'Canvas id to edit (required when mode is "edit"). Defaults to the last canvas you created or edited this turn.'
        ),
      title: z
        .string()
        .min(1)
        .max(255)
        .optional()
        .describe(
          'Canvas title, shown as the tab/document name. Used by both create-standalone and create-channel; without it a channel canvas shows as "Untitled".'
        ),
      editOperation: z
        .enum(['replace', 'insert_at_end'])
        .default('insert_at_end')
        .describe(
          'With mode edit: add `markdown` at the end, or replace the whole document with it. A replace needs a canvasRead of it this turn first, and is refused if someone changed it since.'
        ),
      markdown: z
        .string()
        .min(1)
        .max(100_000)
        .describe(
          'Canvas body as Slack-flavored markdown. Checklists MUST use `- [ ]` / `- [x]` (real clickable checkboxes). Never emoji squares. Mention people as `![](@U123)`, channels as `![](#C123)`. Load the slackDocs tool (topic "canvas") for the full syntax.'
        ),
    }),
    execute: async ({ mode, title, markdown, canvasId, editOperation }) => {
      try {
        if (mode === 'edit') {
          const targetId = canvasId ?? turn.last;
          if (!targetId) {
            return {
              error:
                'canvasId is required to edit a canvas, and you have not created one this turn. Call canvasList to find the id, then pass it as canvasId.',
              success: false,
            };
          }
          let body = markdown;
          if (editOperation === 'replace') {
            // Someone else's edits since it was read would be gone for good.
            const { blocks } = await readCanvas({ canvasId: targetId, turn });
            const current = renderCanvas(blocks);
            const seen = turn.seen.get(targetId);
            if (blocks.length > 1 && current !== seen) {
              turn.seen.set(targetId, current);
              return {
                currentContent: current,
                error: `Nothing written: ${seen === undefined ? "you haven't read this canvas this turn" : 'someone changed this canvas since you read it'}. \`currentContent\` is what it says now. Work from that: canvasEdit for the parts to change, or this call again if replacing all of it is still right.`,
                success: false,
              };
            }
            body = withoutTitle({ blocks, markdown });
          } else {
            await openCanvas({ canvasId: targetId, need: 'edit', turn });
          }
          await changeCanvas({
            canvasId: targetId,
            change: {
              markdown: withHardBreaks(body),
              operation: editOperation,
            },
          });
          return {
            canvasId: targetId,
            ...(await readBack({ canvasId: targetId, turn })),
            success: true,
            summary: `Edited canvas ${targetId}. \`content\` is the canvas now.`,
          };
        }

        const documentContent = {
          markdown: withHardBreaks(markdown),
          type: 'markdown' as const,
        };
        if (mode === 'create-channel') {
          const channelId = channelIdFromThread(thread);
          if (!channelId) {
            return {
              error: 'Could not resolve a Slack channel for this thread.',
              success: false,
            };
          }
          const result = canvasResponseSchema.parse(
            await slack.webClient.apiCall('conversations.canvases.create', {
              channel_id: channelId,
              document_content: documentContent,
              ...(title && { title }),
            })
          );
          if (!result.ok) {
            return {
              error: `Channel canvas creation failed: ${result.error}`,
              success: false,
            };
          }
          // Surface it as a clickable tab in the channel header bar.
          const tabbed = result.canvas_id
            ? await addCanvasTab({
                canvasId: result.canvas_id,
                channelId,
                title,
              })
            : false;
          if (result.canvas_id) {
            turn.last = result.canvas_id;
            turn.opened.set(result.canvas_id, 'edit');
          }
          return {
            canvasId: result.canvas_id,
            link: result.canvas_id
              ? await canvasLink(result.canvas_id)
              : undefined,
            success: true,
            summary: `Created a canvas${title ? ` "${title}"` : ''} in this channel${tabbed ? ' and added it as a tab' : ''}.`,
          };
        }

        const result = canvasResponseSchema.parse(
          await slack.webClient.apiCall('canvases.create', {
            document_content: documentContent,
            ...(title && { title }),
          })
        );
        if (!result.ok) {
          return {
            error: `Canvas creation failed: ${result.error}`,
            success: false,
          };
        }
        if (result.canvas_id) {
          turn.last = result.canvas_id;
          turn.opened.set(result.canvas_id, 'edit');
        }
        return {
          canvasId: result.canvas_id,
          link: result.canvas_id
            ? await canvasLink(result.canvas_id)
            : undefined,
          success: true,
          summary: `Created canvas${title ? ` "${title}"` : ''}.`,
        };
      } catch (error) {
        logger.warn({ error: errorMessage(error) }, '[canvasWrite] failed');
        return { error: errorMessage(error), success: false };
      }
    },
  });
}

export function canvasEditTool({ turn }: { turn: CanvasTurn }) {
  return tool({
    description:
      "Change part of a Slack canvas: exact text out, new text in, everything else left alone. Works on the markdown canvasRead returns: `find` is copied from it exactly, list and heading markers included, with enough around it to match one place. An empty `replace` removes it. To add something, find the line it goes after and repeat that line in `replace` with the new text below. Returns the canvas afterwards, so there's no need to read it again.",
    inputSchema: z.object({
      canvasId: z
        .string()
        .min(1)
        .optional()
        .describe(
          'Canvas (file) id. Defaults to the last canvas you created or edited this turn.'
        ),
      edits: z
        .array(
          z.object({
            find: z
              .string()
              .min(1)
              .describe('The exact text to replace, as canvasRead shows it.'),
            replace: z
              .string()
              .describe('The new markdown. Empty removes the text.'),
          })
        )
        .min(1)
        .max(MAX_EDITS)
        .describe('Applied in order, each to the result of the one before.'),
    }),
    execute: async ({ canvasId, edits }) => {
      const targetId = canvasId ?? turn.last;
      if (!targetId) {
        return {
          error:
            'canvasId is required: you have not created or edited a canvas this turn. canvasList finds the id.',
          success: false,
        };
      }
      let done = 0;
      try {
        for (const { find, replace } of edits) {
          // Read for each one: it is always applied to the canvas as it is now,
          // and an edit gives sections new ids.
          // biome-ignore lint/performance/noAwaitInLoops: each edit applies to the canvas the last one left.
          const { blocks } = await readCanvas({ canvasId: targetId, turn });
          const plan = planCanvasEdit({ blocks, find, replace });
          if ('error' in plan) {
            return {
              canvasId: targetId,
              ...(await readBack({ canvasId: targetId, turn })),
              error: `Edit ${done + 1} of ${edits.length} not made${done > 0 ? ` (the ${done} before it were)` : ''}: ${plan.error}`,
              success: false,
            };
          }
          for (const change of plan.changes) {
            // biome-ignore lint/performance/noAwaitInLoops: each change applies to the canvas the last one left.
            await changeCanvas({ canvasId: targetId, change });
          }
          done += 1;
        }
        return {
          canvasId: targetId,
          ...(await readBack({ canvasId: targetId, turn })),
          success: true,
          summary: `Made ${done} edit${done === 1 ? '' : 's'} to canvas ${targetId}. \`content\` is the canvas now.`,
        };
      } catch (error) {
        logger.warn({ error: errorMessage(error) }, '[canvasEdit] failed');
        return {
          error: `${errorMessage(error)}${done > 0 ? ` (${done} of ${edits.length} edits were made)` : ''}`,
          success: false,
        };
      }
    },
  });
}

export function canvasDeleteTool({ turn }: { turn: CanvasTurn }) {
  return tool({
    description:
      'Delete a Slack canvas by its canvas/file id. This is permanent. Only use when explicitly asked to remove a canvas.',
    inputSchema: z.object({
      canvasId: z
        .string()
        .min(1)
        .describe('Canvas (file) id to delete, e.g. F0123ABC.'),
    }),
    execute: async ({ canvasId }) => {
      try {
        await openCanvas({ canvasId, need: 'edit', turn });
        const result = canvasResponseSchema.parse(
          await slack.webClient.apiCall('canvases.delete', {
            canvas_id: canvasId,
          })
        );
        if (!result.ok) {
          return {
            error: `Canvas delete failed: ${result.error}`,
            success: false,
          };
        }
        return {
          canvasId,
          success: true,
          summary: `Deleted canvas ${canvasId}.`,
        };
      } catch (error) {
        logger.warn({ error: errorMessage(error) }, '[canvasDelete] failed');
        return { error: errorMessage(error), success: false };
      }
    },
  });
}

export function canvasReadTool({ turn }: { turn: CanvasTurn }) {
  return tool({
    description:
      'Read an existing Slack canvas, as markdown, by its canvas/file id. Use to review notes or specs before editing or answering questions about them.',
    inputSchema: z.object({
      canvasId: z.string().min(1).describe('Canvas (file) id, e.g. F0123ABC.'),
    }),
    execute: async ({ canvasId }) => {
      try {
        const { blocks, link, title } = await readCanvas({
          canvasId,
          need: 'read',
          turn,
        });
        const content = renderCanvas(blocks);
        turn.seen.set(canvasId, content);
        // The link too: "give me the link" answered from a read used to
        // come back with only an id.
        return { canvasId, content, link, success: true, title };
      } catch (error) {
        logger.warn({ error: errorMessage(error) }, '[canvasRead] failed');
        return { error: errorMessage(error), success: false };
      }
    },
  });
}
