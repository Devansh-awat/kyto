import {
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

export const reminderRecurrence = pgEnum('reminder_recurrence', [
  'interval',
  'daily',
  'weekly',
  'cron',
  // Fires on something happening rather than at a time (`trigger` below); its
  // `nextRunAt` sits in the far future so the time scheduler never picks it.
  'event',
  // Fires once at `nextRunAt`, then goes inactive (#336).
  'once',
]);

export type ReminderRecurrence = (typeof reminderRecurrence.enumValues)[number];

// What a reminder actually does each time it fires:
// 'message': posts `text` verbatim (the original, and still the default).
// 'script':  fetches `url` and posts its content, optionally prefixed by `text`.
// 'bash':    runs `command` in the sandbox of the thread it was created in
//            (`thread_id`) and posts its exact stdout/stderr. Because thread
//            sandboxes persist, this can use files the model wrote earlier.
// 'agent':   runs a headless kyto with `text` as its instructions, on the cheap
//            pinned model, and posts whatever it decides to say.
// Label order matches the live `reminder_kind` type, which predates this code
// (an earlier branch created it). Drizzle matches on label, not ordinal.
/**
 * What an 'event' reminder fires on (apps/bot/src/lib/reminders/events.ts).
 * Slack triggers need kyto in the channel; webhook ones are a secret URL kyto
 * hands back, and a GitHub one also checks GitHub's signature with the secret.
 */
export type ReminderTrigger =
  | {
      source: 'slack_message';
      channel: string;
      /** More channels the same reminder watches (#268); `channel` is the first. */
      channels?: string[];
      /** Only messages from this user (or bot user). */
      fromUser?: string;
      /** Case-insensitive substring, or a regex when `regex` is set. */
      pattern?: string;
      regex?: boolean;
      /**
       * Post each fire as a reply in the thread of what fired it (the message,
       * the reacted message, the thread), not in `channelId`.
       */
      replyToEvent?: boolean;
      /**
       * With `replyToEvent`: when the message that fired it is deleted and the
       * only replies in its thread are this reminder's, delete them too.
       */
      deleteWithEvent?: boolean;
      /** Only messages in this one thread (its root ts; the root counts). */
      threadTs?: string;
      /** Only top-level channel messages, never replies inside threads. */
      topLevelOnly?: boolean;
    }
  | {
      source: 'slack_reaction';
      channel: string;
      /** More channels the same reminder watches (#268); `channel` is the first. */
      channels?: string[];
      /** Emoji name without colons. */
      emoji?: string;
      fromUser?: string;
      /** Only reactions on this one message. */
      messageTs?: string;
      /**
       * Fire once per message when its reactions reach this many (of `emoji`
       * when set, else of every emoji), instead of on each reaction.
       */
      minReactions?: number;
      /**
       * Post each fire as a reply in the thread of what fired it (the message,
       * the reacted message, the thread), not in `channelId`.
       */
      replyToEvent?: boolean;
      /** Only reactions on messages in this one thread. */
      threadTs?: string;
    }
  | {
      /** Fire once per thread when its replies reach `minReplies`. */
      source: 'slack_replies';
      channel: string;
      /** More channels the same reminder watches (#268); `channel` is the first. */
      channels?: string[];
      minReplies: number;
      /**
       * Post each fire as a reply in the thread of what fired it (the message,
       * the reacted message, the thread), not in `channelId`.
       */
      replyToEvent?: boolean;
      /** Only this one thread. */
      threadTs?: string;
    }
  | { source: 'webhook' }
  | {
      source: 'github';
      /** `push`, `pull_request`, or `pull_request.opened`; empty = any. */
      events?: string[];
    };

/**
 * A recurring 'script' or 'bash' reminder that only posts when what it looks at
 * says so (#427): it checks quietly on every run.
 */
export interface ReminderWatch {
  /**
   * 'contains' / 'lacks': when the output starts to contain `text`, or stops
   * containing it. 'changed': when the output (or its lines with `text`) differs
   * from the run before.
   */
  is: 'changed' | 'contains' | 'lacks';
  text?: string;
}

/** What a watch remembers between runs. */
export interface ReminderWatchState {
  /** Checks in a row that could not be made. */
  fails?: number;
  /** The condition held on the last check, so it isn't news again. */
  held?: boolean;
  /** Sandbox time its checks have used, in ms. */
  sandboxMs?: number;
  /** A hash of what the last check saw. */
  seen?: string;
}

export const reminderKind = pgEnum('reminder_kind', [
  'message',
  'script',
  'agent',
  'bash',
]);

export type ReminderKind = (typeof reminderKind.enumValues)[number];

export const reminders = pgTable(
  'reminders',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text('user_id').notNull(),
    // Slack user ids allowed to edit/pause/cancel this reminder alongside its
    // creator. Empty = creator only. The bot owner may always edit anything.
    editorUserIds: jsonb('editor_user_ids').$type<string[]>(),
    text: text('text').notNull(),
    kind: reminderKind('kind').notNull().default('message'),
    // 'bash': the shell command to run each fire.
    command: text('command'),
    // 'script': the URL to fetch each fire.
    url: text('url'),
    // 'bash'/'agent': the thread this reminder was created in. A bash reminder
    // reuses that thread's persistent sandbox; an agent reminder posts into it
    // when no channel is set.
    threadId: text('thread_id'),
    // Where the reminder fires: a channel id (raw C…/G…) or null = DM the user.
    channelId: text('channel_id'),
    // Post each fire as a reply in this thread of `channelId` (its root ts)
    // instead of a new top-level message. Null = top-level. Cleared whenever
    // `channelId` changes, since a ts only means something in its own channel.
    replyThreadTs: text('reply_thread_ts'),
    // Optional cap: stop (deactivate) after this many fires. Null = forever.
    maxRuns: integer('max_runs'),
    runCount: integer('run_count').notNull().default(0),
    recurrence: reminderRecurrence('recurrence').notNull(),
    // 'interval': how often to repeat, in seconds.
    intervalSeconds: integer('interval_seconds'),
    // 'daily' / 'weekly': minutes since UTC midnight the reminder fires at.
    timeOfDayMinutes: integer('time_of_day_minutes'),
    // 'weekly': 0 (Sunday) through 6 (Saturday), UTC.
    weekday: integer('weekday'),
    // 'cron': a five-field cron expression, read in `timezone` (IANA name).
    cronExpression: text('cron_expression'),
    timezone: text('timezone'),
    nextRunAt: timestamp('next_run_at', { withTimezone: true }).notNull(),
    // 'event' reminders only.
    trigger: jsonb('trigger').$type<ReminderTrigger>(),
    webhookSecret: text('webhook_secret'),
    // Post only when the output says so; null = post every run.
    watch: jsonb('watch').$type<ReminderWatch>(),
    watchState: jsonb('watch_state').$type<ReminderWatchState>(),
    // The cooldown's clock: two events a second apart fire once.
    lastFiredAt: timestamp('last_fired_at', { withTimezone: true }),
    // May an unattended run of this job act AS its creator (sendAsUser &co)
    // without asking: 'ask' (a DM card per action), 'next' (the next run only,
    // reset once used) or 'always'. Only the creator sets it — it is their
    // account, not the owner's or an editor's to lend.
    asUserApproval: text('as_user_approval')
      .$type<'always' | 'ask' | 'next'>()
      .notNull()
      .default('ask'),
    active: boolean('active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index('reminders_due_idx').on(table.active, table.nextRunAt),
    index('reminders_user_idx').on(table.userId),
  ]
);

// A threshold trigger fires once per message or thread: the row is claimed
// before the fire, so the 13th reaction, a removed-and-re-added 12th, or a
// restart in between never fires it again.
export const reminderEventMarks = pgTable(
  'reminder_event_marks',
  {
    reminderId: text('reminder_id')
      .notNull()
      .references(() => reminders.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.reminderId, table.key] })]
);

// Where an unattended `agent` job may post without a click: a DM to one
// person, or one channel (its threads included). Each row is the OWNER's
// Approve on a `reminderPost` approval card (lib/approvals); nothing else
// writes one. Lives as long as the reminder, revocable by its creator or the
// owner, so a job's reach never grows past what the owner clicked.
export const reminderPostGrants = pgTable(
  'reminder_post_grants',
  {
    reminderId: text('reminder_id')
      .notNull()
      .references(() => reminders.id, { onDelete: 'cascade' }),
    targetType: text('target_type').$type<'channel' | 'user'>().notNull(),
    targetId: text('target_id').notNull(),
    grantedBy: text('granted_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      columns: [table.reminderId, table.targetType, table.targetId],
    }),
  ]
);

export type ReminderPostGrant = typeof reminderPostGrants.$inferSelect;

export type Reminder = typeof reminders.$inferSelect;
export type NewReminder = typeof reminders.$inferInsert;
