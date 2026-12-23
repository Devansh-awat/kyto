import {
  boolean,
  index,
  pgTable,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

// Small programs kyto keeps running for people in its own project on the
// owner's Orchard (owner's call 2026-12-23). A sandbox sleeps between turns, so
// a bot or a watcher had nowhere to live (#406, #420).
export const hostedApps = pgTable(
  'hosted_apps',
  {
    id: serial('id').primaryKey(),
    /** Also its address: <name>.<SITES_PUBLIC_HOST>. */
    name: text('name').notNull().unique(),
    description: text('description').notNull(),
    runtime: text('runtime').notNull(),
    startCommand: text('start_command').notNull(),
    /** Serves HTTP at its address, on $PORT. */
    web: boolean('web').notNull(),
    /** Has a disk at /data that survives restarts and new versions. */
    keepData: boolean('keep_data').notNull(),
    ownerId: text('owner_id').notNull(),
    /** Slack ids of the people who may control it besides the owner. */
    editors: text('editors').array().notNull().default([]),
    /** Where it was asked for; news about it goes there or to a DM. */
    threadId: text('thread_id').notNull(),
    /** waiting (for the bot owner's yes), running, stopped. */
    status: text('status').notNull().default('waiting'),
    /** Its id on Orchard, once it has been deployed. */
    deploymentId: text('deployment_id'),
    /** The secret in the address its code is fetched from at every start. */
    bundleKey: text('bundle_key').notNull(),
    /** What the bot owner was shown: only this version may be approved. */
    bundleHash: text('bundle_hash').notNull(),
    envNames: text('env_names').array().notNull().default([]),
    /** Its variables until the first deploy; from then on Orchard has them. */
    envCiphertext: text('env_ciphertext'),
    /** Stopped at this time unless somebody renews it. */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    warnedAt: timestamp('warned_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [index('hosted_apps_owner_idx').on(table.ownerId)]
);

export type HostedApp = typeof hostedApps.$inferSelect;
export type NewHostedApp = typeof hostedApps.$inferInsert;
