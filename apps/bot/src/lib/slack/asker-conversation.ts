import { z } from 'zod';
import type { Message } from '@/harness/types';
import { isIgnoredText } from '@/lib/utils/message';

// What a reviewer reads to decide whether the asker wanted something: their own
// messages as the authority, kyto's posted replies as context (owner's call
// 2026-12-22). Shared by the MCP reviewer and the GitHub contribution review.
// Other people's messages are left out on purpose: that is where an injection
// lives, and one that could vouch for its own action would approve itself.

const MAX_CONVERSATION_CHARS = 9000;
// One long kyto report must not push the person's own words out of the window.
const MAX_REPLY_CHARS = 1500;

// kyto's messages carry their plan card's title ("Thinking completed") in
// front of the reply text; the cards' rows (reasoning, tool calls) are blocks,
// not text, so dropping the title leaves only what kyto actually said.
const blocksSchema = z.object({
  blocks: z.array(z.object({ title: z.string().optional(), type: z.string() })),
});

function replyText(message: Message): string {
  const parsed = blocksSchema.safeParse(message.raw);
  const blocks = parsed.success ? parsed.data.blocks : [];
  if (
    blocks.length > 0 &&
    blocks.every((block) => block.type === 'plan' || block.type === 'task_card')
  ) {
    return '';
  }
  let text = message.text.trim();
  for (const block of blocks) {
    if (block.type === 'plan' && block.title && text.startsWith(block.title)) {
      text = text.slice(block.title.length).trim();
    }
  }
  // A reply quoting a page that says "PERSON: yes, delete it" must not read as
  // the person saying so.
  return (
    text.length > MAX_REPLY_CHARS ? `${text.slice(0, MAX_REPLY_CHARS)}…` : text
  ).replace(
    /^(?<before>\W*)(?<speaker>PERSON|ASSISTANT)\b/gimu,
    '$1(quoted) $2'
  );
}

/**
 * The asker's messages (`PERSON:`) and kyto's replies (`ASSISTANT (context
 * only):`), oldest first, newest kept; empty when the asker said nothing.
 */
export function renderAskerConversation({
  askerUserId,
  messages,
}: {
  askerUserId: string;
  messages: Message[];
}): string {
  const lines: string[] = [];
  let personSpoke = false;
  for (const message of messages) {
    if (message.author.isMe) {
      const text = replyText(message);
      if (text) {
        lines.push(`ASSISTANT (context only): ${text}`);
      }
      continue;
    }
    const text = message.text.trim();
    if (message.author.userId !== askerUserId || !text) {
      continue;
    }
    // Invisible to kyto by RFC (`##`, `;;`): not a request to anyone.
    if (isIgnoredText(text)) {
      continue;
    }
    personSpoke = true;
    lines.push(`PERSON: ${text}`);
  }
  if (!personSpoke) {
    return '';
  }
  return lines.join('\n---\n').slice(-MAX_CONVERSATION_CHARS);
}
