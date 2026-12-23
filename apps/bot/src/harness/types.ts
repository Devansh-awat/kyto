// Core types for kyto's custom Slack harness. These deliberately mirror the
// shapes the old chat-sdk exposed (Message/Author/StreamChunk/ActionEvent) so
// the agent loop, tools, and features port with minimal churn.

export interface Author {
  fullName?: string;
  isBot?: boolean;
  isMe?: boolean;
  /** The user's Slack profile pronouns field, when they've set one. */
  pronouns?: string;
  /** Their Slack profile's IANA timezone. */
  timezone?: string;
  /** Their Slack profile's title line ("Fraud Squad", "Gap Year @ …"). */
  title?: string;
  userId: string;
  userName: string;
}

export interface MessageAttachment {
  /** Raw bytes, when already fetched. */
  data?: Uint8Array;
  /** Lazily download the file (url_private with the bot token). */
  fetchData?: () => Promise<Uint8Array | null>;
  /** Slack file id (`F…`), for getFile on a later turn. */
  id?: string;
  mimeType?: string;
  name?: string;
  /** Bytes, as Slack reports it; absent when it didn't. */
  size?: number;
  /** Coarse kind: 'image' | 'file'. */
  type: string;
  url?: string;
}

export interface Message {
  attachments: MessageAttachment[];
  author: Author;
  /** Message ts. */
  id: string;
  isMention: boolean;
  metadata: { dateSent?: Date; edited?: boolean };
  /** Raw Slack event this message was built from. */
  raw: Record<string, unknown>;
  /** Text with Slack mrkdwn converted to markdown. */
  text: string;
  /** Harness thread id: `slack:CHANNEL:THREAD_TS`. */
  threadId: string;
}

/**
 * Native Slack streaming chunks (`chat.appendStream` `chunks` payloads). The
 * `task_update` shape is exactly what the agent's renderStream emits today.
 */
export type StreamChunk =
  | {
      details?: string;
      id: string;
      output?: string;
      status: 'complete' | 'error' | 'in_progress';
      title: string;
      type: 'task_update';
    }
  | { text: string; type: 'markdown_text' }
  /**
   * Block Kit inside a streamed message (an underlined line's rich_text, a
   * card). `fallback` is streamed as text when Slack won't take the blocks.
   */
  | { blocks: unknown[]; fallback?: string; type: 'blocks' };

type PostFile =
  | { data: Uint8Array; filename: string }
  // A big file never passes through kyto: `send` puts its bytes to Slack's
  // presigned upload URL from wherever they are (the sandbox). Buffered here, a
  // few hundred MB OOM-killed the 2 GiB pod (2026-10-27).
  | {
      filename: string;
      send: (uploadUrl: string) => Promise<void>;
      size: number;
    };

/** Everything `thread.post` accepts. A plain string means markdown. */
export interface PostContent {
  /**
   * Let `<!channel>`/`<!here>`/`<!everyone>`/`<!subteam^…>` through as REAL
   * pings. Off by default: `ThreadHandle.post` strips them from every post
   * unless the caller says otherwise, so a path nobody thought of as "the model
   * talking" (a reminder body, an upload title) cannot notify a whole channel.
   * Set it only where the broadcast gate has already been checked — owner, and
   * in the channel kyto was invoked in.
   */
  allowBroadcast?: boolean;
  blocks?: unknown[];
  fallbackText?: string;
  files?: PostFile[];
  /** Send from kyto's own Slack USER account rather than the app. The caller
   * has already run the same gates as for an app post; this picks the sender. */
  fromUserAccount?: boolean;
  /** Per-message profile override (needs the chat:write.customize scope). */
  iconEmoji?: string;
  iconUrl?: string;
  markdown?: string;
  metadata?: { event_payload: Record<string, unknown>; event_type: string };
  username?: string;
}

export interface SentMessage {
  delete: () => Promise<void>;
  /** Message ts. */
  id: string;
  raw: unknown;
  threadId: string;
}

export interface ThreadState {
  /**
   * Focus mode: when set, kyto only responds to (and only sees) messages from
   * these Slack user ids in this thread. Null/undefined = focus off.
   */
  focusUserIds?: string[] | null;
  /** Which kyto follows the thread: the app, or kyto's Slack user account. */
  respondAs?: 'app' | 'user';
  respondOnThreadMessages?: boolean;
}

export interface ActionEvent {
  /** Which action fired — one handler may be registered for several. */
  actionId: string;
  /** Message ts of the message hosting the action, if any. */
  messageId?: string;
  raw: unknown;
  thread?: import('./thread').ThreadHandle;
  threadId: string;
  triggerId?: string;
  user: Author;
  value?: string;
}

/** A message shortcut (the ⋯ menu on a message) was used. */
export interface MessageShortcutEvent {
  callbackId: string;
  channelId: string;
  /** The message the shortcut was used on, as Slack sent it. */
  message: {
    botId?: string;
    threadTs?: string;
    ts: string;
    userId?: string;
  };
  /** Where an ephemeral answer to the person who used it goes. */
  responseUrl?: string;
  triggerId: string;
  user: Author;
}

export type ModalSubmitResult =
  | { action: 'clear' }
  | { action: 'errors'; errors: Record<string, string> }
  | undefined;

export interface ModalSubmitEvent {
  callbackId: string;
  /** Multi-select state by block_id — channels picked, options picked. */
  multiValues?: Record<string, string[]>;
  /**
   * The view's `private_metadata`, verbatim. Set by whoever built the modal, so a
   * handler must PARSE it — it is Slack-round-tripped text, not trusted state.
   * Never put a secret in it: it rides through the client.
   */
  privateMetadata?: string;
  raw: unknown;
  triggerId?: string;
  user: Author;
  /** View state values flattened by block_id (first action's value). */
  values: Record<string, string | undefined>;
}

export interface AssistantThreadEvent {
  channelId: string;
  threadTs: string;
}

/** Someone pressed stop on an agent session (a code channel's, or a thread's). */
export interface AgentSessionStoppedEvent {
  channelId: string;
  /** Set for a thread's session; absent for a code channel's. */
  threadTs?: string;
  userId?: string;
}

/** A public channel was created, renamed, archived, unarchived or deleted. */
export interface ChannelChangeEvent {
  channelId: string;
  /** When Slack sent it (created/renamed carry the new name). */
  kind: 'archived' | 'created' | 'deleted' | 'renamed' | 'unarchived';
  name?: string;
}

export interface MemberJoinedEvent {
  channelId: string;
  /**
   * The user who invited this member, when present. Absent on a programmatic
   * self-join (e.g. `conversations.join` to search a channel), which is how we
   * tell an intentional human add apart from a silent search-join.
   */
  inviter?: string;
  userId: string;
}

export interface AppHomeEvent {
  userId: string;
}

export interface ChannelMetadata {
  channelVisibility: 'external' | 'private' | 'workspace';
  /** Raw channel id (C123…). */
  id: string;
  isArchived?: boolean;
  isDM: boolean;
  /** Whether the bot is a member. Meaningful for external (Slack Connect)
   * channels, where membership — not workspace visibility — decides
   * readability. `conversations.info` only reports `is_member` for
   * public/private channels of the bot's own workspace, so it is left
   * undefined elsewhere. */
  isMember?: boolean;
  /** Not private, not a DM or group DM: the test `mayReadChannel` applies.
   * `channelVisibility` can't stand in for it — a private Slack Connect
   * channel reads as `external`. */
  isPublic?: boolean;
  memberCount?: number;
  name?: string;
  purpose?: string;
  topic?: string;
}
