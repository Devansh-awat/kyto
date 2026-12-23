import {
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  unique,
} from 'drizzle-orm/pg-core';
import { memories } from './memories';

// Private memories the weekly clean-up thinks are worth sharing with everyone,
// put to the owner in one DM with buttons (owner's call 2026-12-23: he can't
// read every new one). A memory is suggested once, whatever he answers.
export const memorySuggestions = pgTable(
  'memory_suggestions',
  {
    id: serial('id').primaryKey(),
    memoryId: integer('memory_id')
      .notNull()
      .references(() => memories.id, { onDelete: 'cascade' }),
    reason: text('reason').notNull(),
    // The memory's `updated_at` when the owner was last shown its text: only
    // that version may be promoted, or its author could swap the text after.
    shownVersion: timestamp('shown_version', { withTimezone: true }).notNull(),
    status: text('status').notNull().default('pending'),
    // The DM the suggestion is in, to update it once decided.
    messageChannel: text('message_channel'),
    messageTs: text('message_ts'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique('memory_suggestions_memory_unique').on(table.memoryId),
    index('memory_suggestions_message_idx').on(table.messageTs),
  ]
);

export type MemorySuggestion = typeof memorySuggestions.$inferSelect;
