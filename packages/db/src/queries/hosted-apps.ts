import { asc, eq } from 'drizzle-orm';
import { db } from '../client';
import type { HostedApp, NewHostedApp } from '../schema';
import { hostedApps } from '../schema';

export type { HostedApp } from '../schema';

export async function listHostedApps(): Promise<HostedApp[]> {
  return await db.select().from(hostedApps).orderBy(asc(hostedApps.name));
}

export async function getHostedApp(
  where: { bundleKey: string } | { id: number } | { name: string }
): Promise<HostedApp | undefined> {
  const matches = () => {
    if ('id' in where) {
      return eq(hostedApps.id, where.id);
    }
    return 'name' in where
      ? eq(hostedApps.name, where.name)
      : eq(hostedApps.bundleKey, where.bundleKey);
  };
  const [row] = await db.select().from(hostedApps).where(matches());
  return row;
}

/** Undefined when the name is taken. */
export async function createHostedApp(
  app: NewHostedApp
): Promise<HostedApp | undefined> {
  const [row] = await db
    .insert(hostedApps)
    .values(app)
    .onConflictDoNothing()
    .returning();
  return row;
}

export async function updateHostedApp({
  id,
  ...change
}: { id: number } & Partial<NewHostedApp>): Promise<HostedApp | undefined> {
  const [row] = await db
    .update(hostedApps)
    .set(change)
    .where(eq(hostedApps.id, id))
    .returning();
  return row;
}

export async function deleteHostedApp(id: number): Promise<void> {
  await db.delete(hostedApps).where(eq(hostedApps.id, id));
}
