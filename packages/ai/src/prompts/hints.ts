export interface RequestHints {
  botUserId?: string;
  channel?: {
    id?: string;
    kind?: 'dm' | 'group_dm' | 'private' | 'public';
    name?: string;
  };
  /** Channel groups this channel belongs to — what a group-scoped memory or a
   *  shared MCP server is attached to. Ids only; the prompt names the group. */
  channelGroupIds?: string[];
  /** The channel's standing instructions (App Home), set by its creator or the owner. */
  channelInstructions?: string;
  customization?: { prompt: string; showUsageFooter?: boolean } | null;
  // kyto's own email address (AgentMail inbox), resolved once and cached — it
  // never changes, so it rides in every prompt without a per-turn lookup.
  email?: string;
  githubLogin?: string;
  // Every memory VISIBLE ON THIS TURN — the current person's own, plus the ones
  // the owner promoted to global or into this channel/group. Titles only, so
  // kyto knows what durable knowledge exists and can fetch the full body when
  // relevant.
  memories?: {
    title: string;
    createdBy?: string;
    isGlobal?: boolean;
    scopeId?: string | null;
    scopeKind?: string | null;
  }[];
  /**
   * What the weekly tidy-up (lib/memory-curation) changed in this person's
   * memories in the last week, so kyto can say so and offer to restore one —
   * kyto never DMs anyone about it unasked.
   */
  memoryCuration?: { fixed: string[]; merged: string[]; removed: string[] };
  /**
   * The thread's `--no-memory` (`stale`: listed but not to be relied on) or
   * `--NO-MEMORY` (`off`: no memories, notebooks or earlier reasoning at all).
   */
  memoryMode?: 'off' | 'stale';
  ownerUserId?: string;
  threadId: string;
  /** kyto's own Slack USER account, the second identity kyto answers as. */
  userAccountId?: string;
  workspace?: string;
}
