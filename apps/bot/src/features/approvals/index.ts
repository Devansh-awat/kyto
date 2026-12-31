import type { ApprovalRequest } from '@repo/db/queries';
import { decideApprovalRequest, setApprovalOutcome } from '@repo/db/queries';
import { env } from '@/env';
import type { ActionEvent } from '@/harness/types';
import { executeApproval } from '@/lib/approvals/execute';
import {
  APPROVE_ACTION,
  DENY_ACTION,
  replaceApprovalMessage,
  WITHDRAW_ACTION,
  withdrawApproval,
} from '@/lib/approvals/request';
import { bot } from '@/lib/chat';
import logger from '@/lib/logger';

/**
 * Only the owner decides. The approval message is PUBLIC — everyone in the
 * thread can see the buttons — so this check is the entire gate, not a
 * convenience: without it, the person who asked could approve their own
 * request, which would make the whole thing decorative.
 */
function isOwner(event: ActionEvent): boolean {
  return Boolean(env.OWNER_USER_ID) && event.user.userId === env.OWNER_USER_ID;
}

/** Tell the thread what happened, so the asker learns the outcome in place. */
async function announce(row: ApprovalRequest, text: string): Promise<void> {
  await bot
    .thread(row.threadId)
    .post({ markdown: text })
    .catch(() => undefined);
}

bot.onAction(APPROVE_ACTION, async (event) => {
  if (!isOwner(event)) {
    await event.thread
      ?.postEphemeral(event.user, 'Only the owner can approve this.')
      .catch(() => undefined);
    return;
  }
  const id = Number(event.value);
  if (!Number.isFinite(id)) {
    return;
  }
  // The claim: `decideApprovalRequest` only matches a row that is still
  // pending, so a double-click cannot send the same message twice.
  const row = await decideApprovalRequest({
    decidedBy: event.user.userId,
    id,
    status: 'approved',
  });
  if (!row) {
    await event.thread
      ?.postEphemeral(event.user, 'That request was already decided.')
      .catch(() => undefined);
    return;
  }
  const result = await executeApproval(row);
  await setApprovalOutcome({ id: row.id, outcome: result.detail }).catch(
    () => undefined
  );
  logger.info(
    { approvalId: row.id, kind: row.kind, ok: result.ok },
    '[approvals] owner approved'
  );
  const text = result.ok
    ? `:white_check_mark: _approved:_ ${result.detail}`
    : `:x: _approved, but it failed:_ ${result.detail}`;
  await replaceApprovalMessage(row, text);
  await announce(row, `<@${row.requestedBy}> ${text}`);
});

bot.onAction(DENY_ACTION, async (event) => {
  if (!isOwner(event)) {
    await event.thread
      ?.postEphemeral(event.user, 'Only the owner can decide this.')
      .catch(() => undefined);
    return;
  }
  const id = Number(event.value);
  if (!Number.isFinite(id)) {
    return;
  }
  const row = await decideApprovalRequest({
    decidedBy: event.user.userId,
    id,
    status: 'denied',
  });
  if (!row) {
    return;
  }
  logger.info(
    { approvalId: row.id, kind: row.kind },
    '[approvals] owner denied'
  );
  const text = `:heavy_multiplication_x: _denied, so i won't ${row.summary}_`;
  await replaceApprovalMessage(row, text);
  await announce(row, `<@${row.requestedBy}> ${text}`);
});

// The asker's own button. Withdrawing grants nothing (the claim matches only
// their own pending row), so it needs no owner check.
bot.onAction(WITHDRAW_ACTION, async (event) => {
  const id = Number(event.value);
  if (!Number.isFinite(id)) {
    return;
  }
  const result = await withdrawApproval({ id, userId: event.user.userId });
  if (!result.ok) {
    await event.thread
      ?.postEphemeral(event.user, result.detail)
      .catch(() => undefined);
  }
});
