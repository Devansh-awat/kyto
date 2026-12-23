import { and, desc, eq, notInArray } from 'drizzle-orm';
import { db } from '../client';
import { skillRevisions, skills } from '../schema';

export type StoredSkill = typeof skills.$inferSelect;
export type SkillRevision = typeof skillRevisions.$inferSelect;

const REVISIONS_KEPT = 20;

export async function listStoredSkills(): Promise<StoredSkill[]> {
  return await db.select().from(skills);
}

/** Runs a change to one skill's row, keeping what the row said before it. */
async function withRevision<Result>({
  change,
  name,
}: {
  change: (
    tx: Parameters<Parameters<typeof db.transaction>[0]>[0]
  ) => Promise<Result>;
  name: string;
}): Promise<Result> {
  return await db.transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(skills)
      .where(eq(skills.name, name))
      .for('update');
    if (before) {
      await tx.insert(skillRevisions).values(before);
      const kept = await tx
        .select({ id: skillRevisions.id })
        .from(skillRevisions)
        .where(eq(skillRevisions.name, name))
        .orderBy(desc(skillRevisions.id))
        .limit(REVISIONS_KEPT);
      await tx.delete(skillRevisions).where(
        and(
          eq(skillRevisions.name, name),
          notInArray(
            skillRevisions.id,
            kept.map(({ id }) => id)
          )
        )
      );
    }
    return await change(tx);
  });
}

export async function saveSkill(
  skill: Omit<StoredSkill, 'updatedAt'>
): Promise<void> {
  const { name, ...rest } = skill;
  await withRevision({
    change: (tx) =>
      tx
        .insert(skills)
        .values(skill)
        .onConflictDoUpdate({
          set: { ...rest, updatedAt: new Date() },
          target: skills.name,
        }),
    name,
  });
}

/** True if there was one. */
export async function deleteSkill(name: string): Promise<boolean> {
  const rows = await withRevision({
    change: (tx) =>
      tx
        .delete(skills)
        .where(eq(skills.name, name))
        .returning({ name: skills.name }),
    name,
  });
  return rows.length > 0;
}

/** Newest first. */
export async function listSkillRevisions(
  name: string
): Promise<SkillRevision[]> {
  return await db
    .select()
    .from(skillRevisions)
    .where(eq(skillRevisions.name, name))
    .orderBy(desc(skillRevisions.id));
}
