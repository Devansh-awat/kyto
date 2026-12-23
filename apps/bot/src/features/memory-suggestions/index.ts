import {
  getMemorySuggestion,
  setMemoryGlobal,
  setMemorySuggestion,
} from '@repo/db/queries';
import { env } from '@/env';
import type { ActionEvent } from '@/harness/types';
import { mrkdwn, plainText } from '@/harness/views';
import { bot, slack } from '@/lib/chat';
import logger from '@/lib/logger';
import {
  IGNORE_ACTION,
  PROMOTE_ACTION,
  READ_ACTION,
  redrawSuggestions,
} from '@/lib/memory-curation/suggest';
import { toLogError } from '@/lib/utils/error';

// The buttons under the weekly "memories worth sharing" DM. Sharing a memory
// puts it in everyone's turns, so every handler checks for the owner itself.

const SECTION_CHARS = 2900;

/** The suggestion behind a button the owner pressed and hasn't decided yet. */
async function pressed(event: ActionEvent) {
  if (!env.OWNER_USER_ID || event.user.userId !== env.OWNER_USER_ID) {
    return;
  }
  const found = await getMemorySuggestion(Number(event.value));
  return found?.suggestion.status === 'pending' ? found : undefined;
}

bot.onAction(READ_ACTION, async (event) => {
  const found = await pressed(event);
  if (!(found && event.triggerId)) {
    return;
  }
  const { memory, suggestion } = found;
  const parts: string[] = [];
  for (let at = 0; at < memory.body.length; at += SECTION_CHARS) {
    parts.push(memory.body.slice(at, at + SECTION_CHARS));
  }
  await slack.webClient.views.open({
    trigger_id: event.triggerId,
    view: {
      blocks: [
        {
          text: mrkdwn(
            `*${memory.title}*\n${memory.summary}\n_saved by <@${memory.createdBy}>_`
          ),
          type: 'section',
        },
        { type: 'divider' },
        // Plain text: what is shown must be what is there, not a rendering.
        ...parts.map((part) => ({ text: plainText(part), type: 'section' })),
      ] as never,
      close: plainText('Close'),
      title: plainText('Memory'),
      type: 'modal',
    },
  });
  // Only this version may be promoted now.
  await setMemorySuggestion({
    id: suggestion.id,
    shownVersion: memory.updatedAt,
  });
});

bot.onAction(PROMOTE_ACTION, async (event) => {
  const found = await pressed(event);
  if (!found) {
    return;
  }
  const { memory, suggestion } = found;
  if (memory.updatedAt.getTime() !== suggestion.shownVersion.getTime()) {
    await event.thread?.postEphemeral(
      event.user,
      `"${memory.title}" was changed since you were shown it. Press Read it first, then Promote.`
    );
    return;
  }
  await setMemoryGlobal({ id: memory.id, isGlobal: true });
  await setMemorySuggestion({ id: suggestion.id, status: 'promoted' });
  logger.info({ memoryId: memory.id }, '[memory-suggestions] promoted');
  await redraw(suggestion);
});

bot.onAction(IGNORE_ACTION, async (event) => {
  const found = await pressed(event);
  if (!found) {
    return;
  }
  await setMemorySuggestion({ id: found.suggestion.id, status: 'ignored' });
  await redraw(found.suggestion);
});

async function redraw(
  suggestion: Parameters<typeof redrawSuggestions>[0]
): Promise<void> {
  await redrawSuggestions(suggestion).catch((error: unknown) => {
    logger.warn(
      toLogError(error),
      '[memory-suggestions] could not update the DM'
    );
  });
}
