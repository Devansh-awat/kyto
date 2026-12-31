import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import { db } from '../client';
import type { Memory, MemorySuggestion } from '../schema';
import { memories, memoryFiles, memorySuggestions } from '../schema';

export interface SuggestedMemory {
  memory: Memory;
  suggestion: MemorySuggestion;
}

/**
 * Private memories never suggested before, newest first. One with a folder is
 * left out: its files need the dashboard's listing before anyone shares it.
 */
export async function listUnsuggestedMemories(): Promise<Memory[]> {
  const rows = await db
    .select({ memory: memories })
    .from(memories)
    .leftJoin(memorySuggestions, eq(memorySuggestions.memoryId, memories.id))
    .leftJoin(memoryFiles, eq(memoryFiles.memoryId, memories.id))
    .where(
      and(
        eq(memories.isGlobal, false),
        isNull(memories.scopeKind),
        isNull(memorySuggestions.id),
        isNull(memoryFiles.memoryId)
      )
    )
    .orderBy(desc(memories.updatedAt));
  return rows.map(({ memory }) => memory);
}

export async function createMemorySuggestions(
  picks: { memory: Memory; reason: string }[]
): Promise<MemorySuggestion[]> {
  return await db
    .insert(memorySuggestions)
    .values(
      picks.map(({ memory, reason }) => ({
        memoryId: memory.id,
        reason,
        shownVersion: memory.updatedAt,
      }))
    )
    .onConflictDoNothing()
    .returning();
}

export async function setMemorySuggestion({
  id,
  ...change
}: Pick<MemorySuggestion, 'id'> &
  Partial<
    Pick<
      MemorySuggestion,
      'messageChannel' | 'messageTs' | 'shownVersion' | 'status'
    >
  >): Promise<void> {
  await db
    .update(memorySuggestions)
    .set(change)
    .where(eq(memorySuggestions.id, id));
}

const joined = () =>
  db
    .select({ memory: memories, suggestion: memorySuggestions })
    .from(memorySuggestions)
    .innerJoin(memories, eq(memories.id, memorySuggestions.memoryId));

export async function getMemorySuggestion(
  id: number
): Promise<SuggestedMemory | undefined> {
  const [row] = await joined().where(eq(memorySuggestions.id, id));
  return row;
}

/** Every suggestion in one DM, in the order it lists them. */
export async function listMemorySuggestions(
  messageTs: string
): Promise<SuggestedMemory[]> {
  return await joined()
    .where(eq(memorySuggestions.messageTs, messageTs))
    .orderBy(asc(memorySuggestions.id));
}
