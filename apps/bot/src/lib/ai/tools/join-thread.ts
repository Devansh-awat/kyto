import { tool } from 'ai';
import { z } from 'zod';
import type { ThreadHandle as Thread } from '@/harness/thread';
import { subscriptionRefusal } from '@/lib/slack/rule-tags';

export function joinThreadTool({ thread }: { thread: Thread }) {
  return tool({
    description:
      'Join the current thread: start auto-responding to its messages even without being @mentioned. Use this when asked to follow along, keep participating, or stay engaged in a thread. Use leaveThread to stop.',
    inputSchema: z.object({}),
    execute: async () => {
      // RFC 2i: a channel can forbid agents following its threads, even when
      // someone asks. kyto still answers whoever @mentions it there.
      const refusal = await subscriptionRefusal(thread.id);
      if (refusal) {
        return {
          error: refusal,
          joined: false,
          summary: `Can't follow this thread: ${refusal} Tell them the channel's topic or description blocks it.`,
        };
      }
      await thread.setState({ respondOnThreadMessages: true });
      await thread.subscribe();
      return {
        joined: true,
        summary:
          'Joined the thread. I will keep responding to new messages here without needing an @mention.',
      };
    },
  });
}
