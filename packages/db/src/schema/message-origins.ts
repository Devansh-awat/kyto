import {
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

// Why kyto posted a message: whose reply it was part of, or which reminder
// sent it. Read by the "Get info" message shortcut, which shows it to anyone
// who can see the message and lets them report it to the owner. No message
// text is kept, only who caused it. Reaped after a year
// (apps/bot/src/lib/message-origins.ts).
export const messageOrigins = pgTable(
  'message_origins',
  {
    channel: text('channel').notNull(),
    ts: text('ts').notNull(),
    // Which kyto posted it: the app or kyto's own user account.
    identity: text('identity').$type<'account' | 'app'>().notNull(),
    // 'reply': inside a turn answering userId. 'reminder': a reminder fire
    // (userId = its creator). 'system': kyto on its own, nobody asked.
    kind: text('kind').$type<'reminder' | 'reply' | 'system'>().notNull(),
    userId: text('user_id'),
    // The thread the turn ran in, `slack:C…[:ts]`.
    threadId: text('thread_id'),
    reminderId: text('reminder_id'),
    // What set off an event reminder, in words.
    detail: text('detail'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.channel, table.ts] }),
    index('message_origins_created_idx').on(table.createdAt),
  ]
);

export type MessageOrigin = typeof messageOrigins.$inferSelect;
