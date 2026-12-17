import { z } from 'zod';

/**
 * The actions that can be held for the owner's approval.
 *
 * Deliberately a CLOSED set. The executor (lib/approvals/execute) switches on
 * this, and the payload it reads was written by a model — so anything not
 * listed here simply cannot be made to run, no matter what a request row says.
 *
 * `sendAsUser` / `editAsUser` are NOT here and must never be added. Posting as
 * the owner has no approval path at all: only the owner can ask for it, and it
 * still goes through the synchronous confirm-post click. An approval queue that
 * could speak as a person is a different and much worse thing than one that can
 * post as a bot.
 */
export type ApprovalKind =
  | 'post'
  | 'broadcast'
  | 'github'
  | 'skill'
  | 'reminderPost';

const APPROVAL_KINDS: readonly ApprovalKind[] = [
  'post',
  'broadcast',
  'github',
  'skill',
  'reminderPost',
];

export function isApprovalKind(value: string): value is ApprovalKind {
  return (APPROVAL_KINDS as readonly string[]).includes(value);
}

/** A post held for approval: the same shape `executePostMessage` takes. */
export interface PostApprovalPayload {
  /** Whether the approved post may carry a real @channel/@here ping. */
  allowBroadcast?: boolean;
  blocks?: unknown[];
  body: string;
  /** Sent from kyto's own Slack user account rather than the app. */
  fromUserAccount?: boolean;
  targetId: string;
  targetType: 'thread' | 'channel' | 'user';
}

/** A GitHub write held for approval. Approving grants trust; see execute.ts. */
export interface GithubApprovalPayload {
  command: string;
  repo: string;
}

/**
 * A skill kevinton proposes (lib/kevinton). Approving saves exactly this text:
 * a skill is prompt text every user's turn may load, so it goes live only on
 * the owner's click, never on kevinton's say-so.
 */
export interface SkillApprovalPayload {
  markdown: string;
}

/**
 * An `agent` reminder asks to post somewhere other than its own channel on
 * every run (lib/reminders/post-grants). Approving writes the grant and sends
 * `held`, the post the run that asked was stopped on, if there is one.
 * Model-written, so execute.ts parses it with this schema.
 */
export const reminderPostPayloadSchema = z.object({
  held: z
    .object({
      blocks: z.array(z.unknown()).optional(),
      body: z.string().min(1),
      fromUserAccount: z.boolean().optional(),
      targetId: z.string().min(1),
      targetType: z.enum(['thread', 'channel', 'user']),
    })
    .optional(),
  reminderId: z.string().min(1),
  targetId: z.string().min(1),
  targetType: z.enum(['channel', 'user']),
});

export type ReminderPostPayload = z.infer<typeof reminderPostPayloadSchema>;
