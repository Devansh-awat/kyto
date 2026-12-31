import { and, eq, isNull, lte, ne, or, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import { db } from '../client';
import type {
  NewReminder,
  Reminder,
  ReminderKind,
  ReminderTrigger,
  ReminderWatch,
  ReminderWatchState,
} from '../schema';
import { reminderEventMarks, reminders } from '../schema';
import type { ReminderSchedule } from './reminder-schedule';
import { computeNextRun } from './reminder-schedule';

export type {
  Reminder,
  ReminderKind,
  ReminderRecurrence,
  ReminderTrigger,
  ReminderWatch,
  ReminderWatchState,
} from '../schema';

const MINUTES_PER_DAY = 24 * 60;
export async function createReminder(input: {
  userId: string;
  text: string;
  schedule: ReminderSchedule;
  channelId?: string | null;
  replyThreadTs?: string | null;
  editorUserIds?: string[] | null;
  maxRuns?: number | null;
  kind?: ReminderKind;
  command?: string | null;
  url?: string | null;
  threadId?: string | null;
  trigger?: ReminderTrigger | null;
  webhookSecret?: string | null;
  watch?: ReminderWatch | null;
  watchState?: ReminderWatchState | null;
  asUserApproval?: 'always' | 'ask' | 'next';
}): Promise<Reminder> {
  const nextRunAt = computeNextRun(input.schedule, new Date());
  const values: NewReminder = {
    userId: input.userId,
    editorUserIds: input.editorUserIds ?? null,
    asUserApproval: input.asUserApproval ?? 'ask',
    text: input.text,
    channelId: input.channelId ?? null,
    replyThreadTs: input.channelId ? (input.replyThreadTs ?? null) : null,
    maxRuns: input.maxRuns ?? null,
    kind: input.kind ?? 'message',
    command: input.command ?? null,
    url: input.url ?? null,
    threadId: input.threadId ?? null,
    trigger: input.trigger ?? null,
    webhookSecret: input.webhookSecret ?? null,
    watch: input.watch ?? null,
    watchState: input.watchState ?? null,
    nextRunAt,
    ...scheduleColumns(input.schedule),
  };
  const [row] = await db.insert(reminders).values(values).returning();
  if (!row) {
    throw new Error('Failed to create reminder.');
  }
  return row;
}

/** Who a reminder is editable by: its creator, its listed editors, the owner. */
export function isReminderEditableBy(
  reminder: Reminder,
  userId: string,
  isOwner = false
): boolean {
  return (
    isOwner ||
    reminder.userId === userId ||
    (reminder.editorUserIds ?? []).includes(userId)
  );
}

/**
 * SQL form of `isReminderEditableBy`, for scoping a query. The owner may act on
 * anything, so they get no restriction at all.
 */
function editableBy(userId: string, isOwner: boolean) {
  if (isOwner) {
    return;
  }
  return or(
    eq(reminders.userId, userId),
    sql`${reminders.editorUserIds} @> ${JSON.stringify([userId])}::jsonb`
  );
}

export async function getReminder(id: string): Promise<Reminder | null> {
  const [row] = await db
    .select()
    .from(reminders)
    .where(eq(reminders.id, id))
    .limit(1);
  return row ?? null;
}

/**
 * Every reminder a user may act on, active and paused. Not a one-time reminder
 * that has fired: it is over, not paused.
 */
export async function listUserReminders(
  userId: string,
  isOwner = false
): Promise<Reminder[]> {
  return await db
    .select()
    .from(reminders)
    .where(
      and(
        editableBy(userId, isOwner),
        or(
          eq(reminders.active, true),
          ne(reminders.recurrence, 'once'),
          eq(reminders.runCount, 0)
        )
      )
    );
}

/** Change a reminder in place. Only the given fields are touched. */
export async function updateReminder(input: {
  id: string;
  text?: string;
  kind?: ReminderKind;
  command?: string | null;
  url?: string | null;
  channelId?: string | null;
  replyThreadTs?: string | null;
  editorUserIds?: string[] | null;
  maxRuns?: number | null;
  schedule?: ReminderSchedule;
  watch?: ReminderWatch | null;
  watchState?: ReminderWatchState | null;
  asUserApproval?: 'always' | 'ask' | 'next';
}): Promise<Reminder | null> {
  const { id, schedule, ...rest } = input;
  const patch: PgUpdateSetSource<typeof reminders> = { ...rest };
  // A reply thread belongs to one channel: moving the reminder (the App Home
  // editor resends the channel on every save) drops it unless a new one is
  // set in the same edit, or the reply would target a ts that isn't there.
  if (input.channelId !== undefined && input.replyThreadTs === undefined) {
    patch.replyThreadTs = sql`case when ${reminders.channelId} is not distinct from ${input.channelId} then ${reminders.replyThreadTs} else null end`;
  }
  if (schedule) {
    Object.assign(patch, scheduleColumns(schedule));
    // A new schedule takes effect from now, not from the old next-run instant.
    patch.nextRunAt = computeNextRun(schedule, new Date());
    // A new time for a one-time reminder means it should fire then, even one
    // that was paused or has already fired.
    if (schedule.recurrence === 'once') {
      patch.active = true;
      patch.runCount = 0;
    }
  }
  const [row] = await db
    .update(reminders)
    .set(patch)
    .where(eq(reminders.id, id))
    .returning();
  return row ?? null;
}

export async function cancelReminder({
  id,
  isOwner = false,
  userId,
}: {
  id: string;
  isOwner?: boolean;
  userId: string;
}): Promise<boolean> {
  const deleted = await db
    .delete(reminders)
    .where(and(eq(reminders.id, id), editableBy(userId, isOwner)))
    .returning({ id: reminders.id });
  return deleted.length > 0;
}

/** Pause a reminder (keeps it, just stops it firing). */
export async function pauseReminder({
  id,
  isOwner = false,
  userId,
}: {
  id: string;
  isOwner?: boolean;
  userId: string;
}): Promise<boolean> {
  const updated = await db
    .update(reminders)
    .set({ active: false })
    .where(and(eq(reminders.id, id), editableBy(userId, isOwner)))
    .returning({ id: reminders.id });
  return updated.length > 0;
}

/**
 * Resume a paused reminder, snapping its next run to the future. Throws for a
 * one-time reminder whose time went by while it was paused.
 */
export async function resumeReminder({
  id,
  isOwner = false,
  userId,
}: {
  id: string;
  isOwner?: boolean;
  userId: string;
}): Promise<boolean> {
  const [row] = await db
    .select()
    .from(reminders)
    .where(and(eq(reminders.id, id), editableBy(userId, isOwner)))
    .limit(1);
  if (!row) {
    return false;
  }
  const now = new Date();
  const nextRunAt =
    row.nextRunAt > now ? row.nextRunAt : computeNextRun(scheduleOf(row), now);
  await db
    .update(reminders)
    // A watch starts afresh, its hour of sandbox time included.
    .set({ active: true, nextRunAt, watchState: null })
    .where(eq(reminders.id, row.id));
  return true;
}

export async function getDueReminders(now: Date): Promise<Reminder[]> {
  return await db
    .select()
    .from(reminders)
    .where(and(eq(reminders.active, true), lte(reminders.nextRunAt, now)));
}

/**
 * Claim a due reminder by advancing it to its next occurrence (false: another
 * instance, or an edit, got there first — don't fire it), incrementing its run count.
 * When a run cap is set and reached, the reminder is deactivated instead.
 *
 * The next run is computed from `nextRunAt` or from now, whichever is later. If
 * the scheduler was down (or a fire took a long time), a schedule left in the
 * past would otherwise fire again on every 30s poll until it caught up — a
 * harmless repeat for a 'message' reminder, but a burst of sandbox boots or
 * model calls for a 'bash'/'agent' one.
 */
export async function advanceReminder(reminder: Reminder): Promise<boolean> {
  // A watch's quiet checks aren't runs: countWatchFire counts what it posts.
  const runCount = (reminder.runCount ?? 0) + (reminder.watch ? 0 : 1);
  const now = new Date();
  const base = reminder.nextRunAt > now ? reminder.nextRunAt : now;
  // A cron expression with no future fire (a fixed past date) ends the
  // reminder; a throw here would leave it due and retried every poll forever.
  let nextRunAt: Date | undefined;
  try {
    nextRunAt = computeNextRun(scheduleOf(reminder), base);
  } catch {
    nextRunAt = undefined;
  }
  const capReached =
    nextRunAt === undefined ||
    (!reminder.watch &&
      reminder.maxRuns !== null &&
      runCount >= reminder.maxRuns);
  // Conditional on the row still being the one that was read: this is the
  // CLAIM. Two instances overlap during a deploy and both see the same due row;
  // only the one whose update lands may fire it.
  const claimed = await db
    .update(reminders)
    .set(capReached ? { active: false, runCount } : { nextRunAt, runCount })
    .where(
      and(
        eq(reminders.id, reminder.id),
        eq(reminders.active, true),
        eq(reminders.nextRunAt, reminder.nextRunAt)
      )
    )
    .returning({ id: reminders.id });
  return claimed.length > 0;
}

/** What a watch saw this time; `fired` when it is about to post. */
export async function saveWatchCheck({
  end = false,
  fired,
  reminder,
  state,
}: {
  /** Stop checking for good. */
  end?: boolean;
  fired: boolean;
  reminder: Reminder;
  state: ReminderWatchState;
}): Promise<void> {
  const runCount = reminder.runCount + (fired ? 1 : 0);
  const done = reminder.maxRuns !== null && runCount >= reminder.maxRuns;
  await db
    .update(reminders)
    .set({
      runCount,
      watchState: state,
      ...(end || done ? { active: false } : {}),
    })
    .where(eq(reminders.id, reminder.id));
}

/** Every schedule column, the ones this recurrence doesn't use set to null. */
function scheduleColumns(schedule: ReminderSchedule) {
  return {
    cronExpression:
      schedule.recurrence === 'cron' ? schedule.cronExpression : null,
    intervalSeconds:
      schedule.recurrence === 'interval' ? schedule.intervalSeconds : null,
    recurrence: schedule.recurrence,
    timeOfDayMinutes:
      schedule.recurrence === 'daily' || schedule.recurrence === 'weekly'
        ? schedule.timeOfDayMinutes
        : null,
    timezone: schedule.recurrence === 'cron' ? schedule.timezone : null,
    weekday: schedule.recurrence === 'weekly' ? schedule.weekday : null,
  };
}

function scheduleOf(reminder: Reminder): ReminderSchedule {
  if (reminder.recurrence === 'event') {
    return { recurrence: 'event' };
  }
  if (reminder.recurrence === 'once') {
    return { at: reminder.nextRunAt, recurrence: 'once' };
  }
  if (reminder.recurrence === 'cron') {
    return {
      cronExpression: reminder.cronExpression ?? '0 0 * * *',
      recurrence: 'cron',
      timezone: reminder.timezone ?? 'UTC',
    };
  }
  if (reminder.recurrence === 'interval') {
    return {
      recurrence: 'interval',
      intervalSeconds: reminder.intervalSeconds ?? MINUTES_PER_DAY * 60,
    };
  }
  if (reminder.recurrence === 'weekly') {
    return {
      recurrence: 'weekly',
      timeOfDayMinutes: reminder.timeOfDayMinutes ?? 0,
      weekday: reminder.weekday ?? 0,
    };
  }
  return {
    recurrence: 'daily',
    timeOfDayMinutes: reminder.timeOfDayMinutes ?? 0,
  };
}

/** Every active event reminder, for matching incoming events against. */
export async function listActiveEventReminders(): Promise<Reminder[]> {
  return await db
    .select()
    .from(reminders)
    .where(and(eq(reminders.active, true), eq(reminders.recurrence, 'event')));
}

/**
 * Claim one fire of an event reminder: only if it is still active and its
 * cooldown has passed. Like `advanceReminder`, the conditional update is the
 * claim, so two instances (or two events in the same second) fire it once.
 * Deactivates it when a run cap is reached.
 */
export async function claimEventFire({
  cooldownMs,
  reminder,
}: {
  cooldownMs: number;
  reminder: Reminder;
}): Promise<boolean> {
  const now = new Date();
  const runCount = (reminder.runCount ?? 0) + 1;
  const capReached = reminder.maxRuns !== null && runCount >= reminder.maxRuns;
  const claimed = await db
    .update(reminders)
    .set({
      lastFiredAt: now,
      runCount,
      ...(capReached ? { active: false } : {}),
    })
    .where(
      and(
        eq(reminders.id, reminder.id),
        eq(reminders.active, true),
        or(
          isNull(reminders.lastFiredAt),
          lte(reminders.lastFiredAt, new Date(now.getTime() - cooldownMs))
        )
      )
    )
    .returning({ id: reminders.id });
  return claimed.length > 0;
}

/**
 * Claim one message or thread for a threshold trigger; false when it has
 * already fired for it.
 */
export async function claimEventMark({
  key,
  reminderId,
}: {
  key: string;
  reminderId: string;
}): Promise<boolean> {
  const claimed = await db
    .insert(reminderEventMarks)
    .values({ key, reminderId })
    .onConflictDoNothing()
    .returning({ key: reminderEventMarks.key });
  return claimed.length > 0;
}
