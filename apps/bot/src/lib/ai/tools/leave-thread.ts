import { tool } from 'ai';
import { z } from 'zod';
import type { ThreadHandle as Thread } from '@/harness/thread';
import { forgetAwaited } from '@/lib/agent/awaited-reply';

/** Stops following a thread. False when kyto wasn't following it. */
export async function leaveThread(thread: Thread): Promise<boolean> {
  const state = await thread.state;
  await thread.setState({ respondOnThreadMessages: false });
  await thread.unsubscribe();
  forgetAwaited(thread.id);
  return state?.respondOnThreadMessages === true;
}

export function leaveThreadTool({ thread }: { thread: Thread }) {
  return tool({
    description:
      'Leave the current thread: stop auto-responding to its messages. Use this when asked to stop following a thread, be quiet, or let people talk without you. You can still be pinged back with a direct @mention.',
    inputSchema: z.object({}),
    execute: async () => {
      await leaveThread(thread);
      return {
        left: true,
        summary:
          'Left the thread. I will stay quiet unless someone @mentions me directly.',
      };
    },
  });
}
