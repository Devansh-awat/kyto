import type { ApprovalRequest } from '@repo/db/queries';
import {
  getReminder,
  grantGithubTrust,
  grantReminderPost,
} from '@repo/db/queries';
import { executePostMessage } from '@/lib/ai/tools/post-message';
import { bot } from '@/lib/chat';
import logger from '@/lib/logger';
import { writeSkill } from '@/lib/skills';
import { parseSkill } from '@/lib/skills/parse';
import { errorMessage } from '@/lib/utils/error';
import type {
  GithubApprovalPayload,
  PostApprovalPayload,
  SkillApprovalPayload,
} from './types';
import { isApprovalKind, reminderPostPayloadSchema } from './types';

/**
 * Perform an approved action.
 *
 * Everything it acts on comes out of `row`, which was written when the request
 * was made — never from the click. The clicker only ever chooses approve or
 * deny; they cannot redirect a request at a different channel, and neither can
 * a later prompt injection in the same thread.
 *
 * `kind` is re-validated against the closed set even though the row came from
 * our own table: a row is the one part of this that a model's input reached.
 */
export async function executeApproval(
  row: ApprovalRequest
): Promise<{ ok: boolean; detail: string }> {
  if (!isApprovalKind(row.kind)) {
    logger.error(
      { approvalId: row.id, kind: row.kind },
      '[approvals] refusing to run an unknown approval kind'
    );
    return { detail: `Unknown request kind "${row.kind}".`, ok: false };
  }
  try {
    if (row.kind === 'post' || row.kind === 'broadcast') {
      return await executePostApproval(row);
    }
    if (row.kind === 'skill') {
      return await executeSkillApproval(row);
    }
    if (row.kind === 'reminderPost') {
      return await executeReminderPostApproval(row);
    }
    return await executeGithubApproval(row);
  } catch (error) {
    logger.warn(
      { approvalId: row.id, err: errorMessage(error), kind: row.kind },
      '[approvals] approved action failed'
    );
    return { detail: errorMessage(error), ok: false };
  }
}

async function executePostApproval(
  row: ApprovalRequest
): Promise<{ ok: boolean; detail: string }> {
  const payload = row.payload as unknown as PostApprovalPayload;
  if (!(payload?.body && payload.targetId && payload.targetType)) {
    return { detail: 'That request is missing its message.', ok: false };
  }
  await executePostMessage(bot, {
    // A broadcast request is the ONLY way a non-owner's @channel goes out, and
    // it goes out because the owner pressed a button naming that exact message.
    allowBroadcast: row.kind === 'broadcast',
    blocks: payload.blocks,
    body: payload.body,
    fromUserAccount: payload.fromUserAccount === true,
    target: { id: payload.targetId, type: payload.targetType },
  });
  return { detail: `Sent — ${row.summary}.`, ok: true };
}

/**
 * Approving a GitHub request GRANTS THE TRUST and stops there. It does NOT
 * re-run the command.
 *
 * That command was composed by a model in a thread that has since moved on;
 * running it blind, possibly hours later, turns an approval click into an
 * action nobody reviewed in its current context. The person asks kyto again and
 * it now succeeds. Same rule the dashboard already follows.
 */
async function executeGithubApproval(
  row: ApprovalRequest
): Promise<{ ok: boolean; detail: string }> {
  const payload = row.payload as unknown as GithubApprovalPayload;
  if (!payload?.repo) {
    return { detail: 'That request is missing its repo.', ok: false };
  }
  await grantGithubTrust({
    grantedBy: row.decidedBy ?? 'approval',
    repo: payload.repo,
    userId: row.requestedBy,
  });
  return {
    detail: `<@${row.requestedBy}> can now have me write to \`${payload.repo}\`. I did NOT re-run the command — ask me again and it will work.`,
    ok: true,
  };
}

/** Save the proposed skill — parsed again, since the row is model-written. */
async function executeSkillApproval(
  row: ApprovalRequest
): Promise<{ ok: boolean; detail: string }> {
  const payload = row.payload as unknown as SkillApprovalPayload;
  const parsed = parseSkill(payload?.markdown ?? '');
  if (!parsed.ok) {
    return { detail: `That skill does not parse: ${parsed.error}`, ok: false };
  }
  await writeSkill({
    skill: parsed.skill,
    source: 'kevinton',
    userId: row.decidedBy ?? 'approval',
  });
  return { detail: `Saved the ${parsed.skill.name} skill.`, ok: true };
}

/**
 * Let a scheduled job post to one more place on every later run, and send the
 * post that the asking run was stopped on. The held body was neutralized when
 * it was stored (a cross-channel post never broadcasts), and it goes to the
 * target the card named, never anywhere the click could choose.
 */
async function executeReminderPostApproval(
  row: ApprovalRequest
): Promise<{ ok: boolean; detail: string }> {
  const parsed = reminderPostPayloadSchema.safeParse(row.payload);
  if (!parsed.success) {
    return { detail: 'That request is malformed.', ok: false };
  }
  const { held, reminderId, targetId, targetType } = parsed.data;
  const reminder = await getReminder(reminderId);
  if (!reminder) {
    return {
      detail: 'That scheduled job no longer exists, so nothing was granted.',
      ok: false,
    };
  }
  await grantReminderPost({
    grantedBy: row.decidedBy ?? 'approval',
    reminderId,
    targetId,
    targetType,
  });
  const where =
    targetType === 'user' ? `DM <@${targetId}>` : `post in <#${targetId}>`;
  if (!held) {
    return {
      detail: `the scheduled job can now ${where} on every run.`,
      ok: true,
    };
  }
  await executePostMessage(bot, {
    allowBroadcast: false,
    blocks: held.blocks,
    body: held.body,
    fromUserAccount: held.fromUserAccount === true,
    target: { id: held.targetId, type: held.targetType },
  });
  return {
    detail: `the scheduled job can now ${where} on every run, and i sent the message it was holding.`,
    ok: true,
  };
}
