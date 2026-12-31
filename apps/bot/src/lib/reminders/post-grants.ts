import type { Reminder } from '@repo/db/queries';
import {
  hasReminderPostGrant,
  latestReminderPostRequest,
} from '@repo/db/queries';
import { env } from '@/env';
import { requestApproval } from '@/lib/approvals/request';
import type { ReminderPostPayload } from '@/lib/approvals/types';
import { bot } from '@/lib/chat';
import { normalizeSlackChannelArg, toRawSlackUserId } from '@/lib/slack/ids';

/**
 * Where an unattended `agent` job may post beyond its own channel (owner's
 * ask 2026-12-17). Nobody watches a run, so a post needing a confirm click
 * used to be refused outright. Now the OWNER gets a DM card per target, once:
 * Approve grants that target to every later run of that job (and sends the
 * post the asking run was held on), Deny sticks until a human asks again.
 * Only the owner's click writes a grant (lib/approvals/execute), so a prompt
 * injection in a job can ask but never widen its own reach.
 */

export interface PostTarget {
  targetId: string;
  targetType: 'channel' | 'user';
}

const JOB_PREVIEW_CHARS = 80;

/** A user (`U…`, `<@U…>`) or a channel (`C…`/`G…`, `<#C…>`); never a DM id. */
export function parsePostTarget(value: string): PostTarget | null {
  const user = toRawSlackUserId(value);
  if (user) {
    return { targetId: user, targetType: 'user' };
  }
  const channel = normalizeSlackChannelArg(value);
  // A D… id is a DM channel, which hides who it reaches: name the person.
  if (channel && !channel.startsWith('D')) {
    return { targetId: channel, targetType: 'channel' };
  }
  return null;
}

export function describePostTarget({ targetId, targetType }: PostTarget) {
  return targetType === 'user' ? `a DM to <@${targetId}>` : `<#${targetId}>`;
}

export type PostGrantState =
  | { state: 'granted' }
  | { state: 'pending'; requestId: number }
  | { state: 'denied'; requestId: number }
  | { state: 'requested'; requestId: number }
  | { state: 'unavailable' };

/**
 * Where this job stands on posting to `target`, asking the owner if it has
 * never been asked (or the grant was revoked). `askAgain` is for a HUMAN asking
 * again (scheduling or editing the job); a run never overrides a Deny.
 */
export async function ensurePostGrant({
  held,
  askAgain = false,
  reminder,
  target,
}: {
  held?: ReminderPostPayload['held'];
  askAgain?: boolean;
  reminder: Pick<Reminder, 'id' | 'text' | 'userId'>;
  target: PostTarget;
}): Promise<PostGrantState> {
  const key = { reminderId: reminder.id, ...target };
  if (await hasReminderPostGrant(key)) {
    return { state: 'granted' };
  }
  if (!env.OWNER_USER_ID) {
    return { state: 'unavailable' };
  }
  const latest = await latestReminderPostRequest(key);
  if (latest?.status === 'pending') {
    return { requestId: latest.id, state: 'pending' };
  }
  if (latest?.status === 'denied' && !askAgain) {
    return { requestId: latest.id, state: 'denied' };
  }
  const job = reminder.text.replace(/\s+/gu, ' ').trim();
  const preview =
    job.length > JOB_PREVIEW_CHARS
      ? `${job.slice(0, JOB_PREVIEW_CHARS)}…`
      : job;
  const where =
    target.targetType === 'user'
      ? `DM <@${target.targetId}>`
      : `post in <#${target.targetId}>`;
  const payload: ReminderPostPayload = {
    ...(held ? { held } : {}),
    reminderId: reminder.id,
    ...target,
  };
  // The outcome goes to the creator's DM, not the thread the job was made in:
  // a run can ask months later, and that thread may be a public channel.
  const creatorDm = await bot.openDM(reminder.userId);
  const { id } = await requestApproval({
    // What the owner decides on: the held post, else what the job does.
    detail: held ? held.body : `job: ${job}`,
    kind: 'reminderPost',
    ownerDm: true,
    payload,
    requestedBy: reminder.userId,
    summary: `let <@${reminder.userId}>'s scheduled job ("${preview}", \`${reminder.id}\`) ${where} on every run${held ? ', starting with the message below (sent as soon as you approve)' : ''}`,
    threadId: creatorDm.id,
  });
  return { requestId: id, state: 'requested' };
}
