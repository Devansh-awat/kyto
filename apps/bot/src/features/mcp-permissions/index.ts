import { addMcpThreadGrant } from '@repo/db/queries';
import type { ActionEvent } from '@/harness/types';
import { bot } from '@/lib/chat';
import logger from '@/lib/logger';
import {
  MCP_ACCEPT_ACTION,
  MCP_DENY_ACTION,
  peekMcpPermission,
  replaceMcpPrompt,
  takeMcpPermission,
} from '@/lib/mcp-permissions/request';
import { toLogError } from '@/lib/utils/error';

// The buttons on an MCP tool permission prompt. The waiting tool is unblocked
// from here, so every path must settle exactly once — a handler that returns
// early without settling leaves the turn parked until the 10-minute timeout.

const GONE = 'That permission request expired or was already answered.';
const NOT_YOURS = 'This permission request is not yours to decide.';

/**
 * The clicker's right to decide is checked BEFORE the row is claimed, so a
 * stranger's click cannot consume a prompt the real approver still has to answer.
 * The prompt is an ephemeral only that person can see, but a crafted interaction
 * payload could still name the action id — and this button is what stands between
 * a prompt injection and someone's production infrastructure.
 */
function claimIfAllowed(event: ActionEvent) {
  const id = event.value;
  if (!id) {
    return { error: GONE } as const;
  }
  const peeked = peekMcpPermission(id);
  if (!peeked) {
    return { error: GONE } as const;
  }
  if (event.user.userId !== peeked.approverUserId) {
    return { error: NOT_YOURS } as const;
  }
  const claimed = takeMcpPermission(id);
  return claimed
    ? ({
        claimed,
        threadId: peeked.threadId,
        threadable: peeked.threadable,
      } as const)
    : ({ error: GONE } as const);
}

// Accept: runs this call, and — when the prompt asked about the whole server —
// saves the grant that hands the rest of the thread's calls on it to the
// reviewer. The grant is written BEFORE the call is released, so the model's
// very next call already finds it; a failed write still releases (once).
bot.onAction(MCP_ACCEPT_ACTION, async (event) => {
  const outcome = claimIfAllowed(event);
  if (outcome.error) {
    await replaceMcpPrompt(event.raw, outcome.error);
    return;
  }
  const { gate, settle } = outcome.claimed;
  const userId = event.user.userId;
  let saved = false;
  if (outcome.threadable) {
    saved = await addMcpThreadGrant({
      serverId: gate.serverId,
      threadId: outcome.threadId,
      userId,
    })
      .then(() => true)
      .catch((error: unknown) => {
        logger.warn(
          { ...toLogError(error), server: gate.server, tool: gate.tool },
          '[mcp] failed to save the thread grant'
        );
        return false;
      });
  }
  settle({ decision: 'allow' });
  logger.info(
    {
      category: gate.category,
      decision: 'allow',
      saved,
      server: gate.server,
      threadable: outcome.threadable,
      tool: gate.tool,
      userId,
    },
    '[mcp] permission decided'
  );
  let text = `:white_check_mark: Allowed \`${gate.tool}\` on \`${gate.server}\` this time.`;
  if (outcome.threadable) {
    text = saved
      ? `:white_check_mark: Allowed \`${gate.server}\` in this thread. Its calls here now go to Kyto's reviewer.`
      : `:white_check_mark: Allowed \`${gate.tool}\` this time. (I could not save the thread approval, so the next call will ask again.)`;
  }
  await replaceMcpPrompt(event.raw, text);
});

bot.onAction(MCP_DENY_ACTION, async (event) => {
  const outcome = claimIfAllowed(event);
  if (outcome.error) {
    await replaceMcpPrompt(event.raw, outcome.error);
    return;
  }
  const { gate, settle } = outcome.claimed;
  settle({ decision: 'deny' });
  logger.info(
    {
      category: gate.category,
      decision: 'deny',
      server: gate.server,
      threadable: outcome.threadable,
      tool: gate.tool,
      userId: event.user.userId,
    },
    '[mcp] permission decided'
  );
  await replaceMcpPrompt(
    event.raw,
    outcome.threadable
      ? `:no_entry: Denied \`${gate.server}\` in this thread.`
      : `:no_entry: Denied \`${gate.tool}\` on \`${gate.server}\`.`
  );
});
