import { jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

// A thread's reasoning and tool results since its last compaction, persisted
// so it survives a bot restart. Slack only records what kyto SAID; the
// reasoning behind it lived in the plan's Thinking cards and was otherwise
// gone, so a new turn re-derived the previous turn's conclusions and dead
// ends. A saved compaction (lib/agent/compaction) empties it.
/**
 * One turn's reasoning and tool observations. `actions`, `privateTo` and
 * `summary` were written by the old separate fold and private replay (gone
 * 2026-12-18); old rows may still carry them. Plain strings are older rows.
 */
export type StoredThinkingTurn =
  | string
  | {
      actions?: string;
      /** The Slack message the turn answered. */
      messageTs?: string;
      privateTo?: string;
      /** A summary of folded turns (text is the summary), not one turn. */
      summary?: boolean;
      /** The turn's reasoning. */
      text: string;
      /** Its tool calls and results. */
      tools?: string;
    };

export const threadThinking = pgTable('thread_thinking', {
  threadId: text('thread_id').primaryKey(),
  // Summaries first, then turns oldest first (reasoning tail-clamped).
  turns: jsonb('turns').$type<StoredThinkingTurn[]>().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

export type ThreadThinking = typeof threadThinking.$inferSelect;
