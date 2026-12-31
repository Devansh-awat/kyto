import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../client';
import type { ApprovalRequest, ReminderPostGrant } from '../schema';
import { approvalRequests, reminderPostGrants } from '../schema';

export type { ReminderPostGrant } from '../schema';

export interface ReminderPostTarget {
  reminderId: string;
  targetId: string;
  targetType: 'channel' | 'user';
}

export async function listReminderPostGrants(
  reminderId: string
): Promise<ReminderPostGrant[]> {
  return await db
    .select()
    .from(reminderPostGrants)
    .where(eq(reminderPostGrants.reminderId, reminderId))
    .orderBy(reminderPostGrants.createdAt);
}

export async function hasReminderPostGrant({
  reminderId,
  targetId,
  targetType,
}: ReminderPostTarget): Promise<boolean> {
  const [row] = await db
    .select({ reminderId: reminderPostGrants.reminderId })
    .from(reminderPostGrants)
    .where(
      and(
        eq(reminderPostGrants.reminderId, reminderId),
        eq(reminderPostGrants.targetType, targetType),
        eq(reminderPostGrants.targetId, targetId)
      )
    )
    .limit(1);
  return Boolean(row);
}

/** Only ever called from the owner's Approve (lib/approvals/execute). */
export async function grantReminderPost({
  grantedBy,
  reminderId,
  targetId,
  targetType,
}: ReminderPostTarget & { grantedBy: string }): Promise<void> {
  await db
    .insert(reminderPostGrants)
    .values({ grantedBy, reminderId, targetId, targetType })
    .onConflictDoNothing();
}

export async function revokeReminderPostGrant({
  reminderId,
  targetId,
  targetType,
}: ReminderPostTarget): Promise<boolean> {
  const rows = await db
    .delete(reminderPostGrants)
    .where(
      and(
        eq(reminderPostGrants.reminderId, reminderId),
        eq(reminderPostGrants.targetType, targetType),
        eq(reminderPostGrants.targetId, targetId)
      )
    )
    .returning({ reminderId: reminderPostGrants.reminderId });
  return rows.length > 0;
}

/**
 * The newest approval card asking for this target for this job, whatever its
 * status: a pending one means don't ask again, a denied one means the owner
 * already said no.
 */
export async function latestReminderPostRequest({
  reminderId,
  targetId,
  targetType,
}: ReminderPostTarget): Promise<ApprovalRequest | null> {
  const [row] = await db
    .select()
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.kind, 'reminderPost'),
        sql`${approvalRequests.payload}->>'reminderId' = ${reminderId}`,
        sql`${approvalRequests.payload}->>'targetType' = ${targetType}`,
        sql`${approvalRequests.payload}->>'targetId' = ${targetId}`
      )
    )
    .orderBy(desc(approvalRequests.createdAt))
    .limit(1);
  return row ?? null;
}
