import { and, eq, lt } from 'drizzle-orm';
import { db } from '../client';
import type { MessageOrigin } from '../schema';
import { messageOrigins } from '../schema';

export type { MessageOrigin } from '../schema';

export async function recordMessageOrigin(
  origin: Omit<MessageOrigin, 'createdAt'>
): Promise<void> {
  await db.insert(messageOrigins).values(origin).onConflictDoNothing();
}

export async function getMessageOrigin({
  channel,
  ts,
}: {
  channel: string;
  ts: string;
}): Promise<MessageOrigin | undefined> {
  const [row] = await db
    .select()
    .from(messageOrigins)
    .where(and(eq(messageOrigins.channel, channel), eq(messageOrigins.ts, ts)))
    .limit(1);
  return row;
}

export async function pruneMessageOrigins(before: Date): Promise<void> {
  await db.delete(messageOrigins).where(lt(messageOrigins.createdAt, before));
}
