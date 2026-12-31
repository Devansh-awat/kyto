// kyto's thread ids: `slack:CHANNEL[:TS]`, no ts for a channel-level thread.

export function encodeThreadId({
  channel,
  threadTs,
}: {
  channel: string;
  threadTs: string;
}): string {
  return threadTs ? `slack:${channel}:${threadTs}` : `slack:${channel}`;
}

export function decodeThreadId(threadId: string): {
  channel: string;
  threadTs: string;
} {
  const [, channel = '', threadTs = ''] = threadId.split(':');
  return { channel, threadTs };
}

/** The channel-level thread id of the channel a thread is in. */
export function channelIdFromThreadId(threadId: string): string {
  return `slack:${decodeThreadId(threadId).channel}`;
}

export function isDM(threadId: string): boolean {
  return decodeThreadId(threadId).channel.startsWith('D');
}
