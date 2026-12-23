import {
  index,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

// Skills the owner installed or wrote (owner's ask, 2026-09-29), and the ones
// kevinton added (2026-12-23). The built-in ones ship in the repo
// (apps/bot/src/skills). A row of the owner's with the same name replaces one;
// kevinton's adds notes to the end of it. A skill is prompt text every user's
// turn can load, so nothing else writes here: see apps/bot/src/lib/skills.
export const skills = pgTable('skills', {
  name: text('name').primaryKey(),
  description: text('description').notNull(),
  body: text('body').notNull(),
  // Extra reference files the skill points at, by relative path.
  files: jsonb('files').$type<Record<string, string>>().notNull().default({}),
  // Where it was installed from, or `kevinton`. Null: the owner wrote it here.
  source: text('source'),
  updatedBy: text('updated_by').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// What a skill's row said before each change. Kevinton's edits go live with
// nobody looking first (owner's call 2026-12-23), so any of them can be undone.
export const skillRevisions = pgTable(
  'skill_revisions',
  {
    id: serial('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description').notNull(),
    body: text('body').notNull(),
    files: jsonb('files').$type<Record<string, string>>().notNull(),
    source: text('source'),
    updatedBy: text('updated_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [index('skill_revisions_name_idx').on(table.name)]
);
