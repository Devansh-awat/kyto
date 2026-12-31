import type { SandboxContext } from '@repo/ai';
import { disarmFetchedRepos } from '@/lib/sandbox/git-safety';

// The background jobs of each thread, apart from the tools that start and read
// them (./background) so that stopping a turn can reach them too.

export interface BackgroundProcess {
  /** Set once the model has seen it finished, so no wake repeats it. */
  collected?: boolean;
  command: string;
  errPath: string;
  exitPath: string;
  /** Set while the command may have fetched a repo whose hooks aren't stripped yet. */
  fetchCommand?: string;
  /** Sandbox epoch seconds taken before the command started. */
  fetchSince?: number;
  /** Its turn was interrupted while waiting on it; the next turn is told. */
  orphaned?: boolean;
  outPath: string;
  pid: string;
  /** A host-side watcher is polling it (see startWatching). */
  watching?: boolean;
}

// Per THREAD, not per turn: a job outlives the turn that started it, and the
// next turn (a wake, or someone asking "is it done?") got "Unknown process id"
// for a job that was still running. In memory: a restart loses them, as it
// loses the sandbox's own process.
export interface ThreadProcesses {
  /**
   * The sandbox of the turn that registered it, so a stop can reach the jobs.
   * The VALUE, never the turn's `getSandboxContext` closure: a closure keeps
   * its whole defining scope alive in Bun, and these maps outlive the turn, so
   * every thread ever woken kept its last turn's toolset (~20-30k Functions)
   * until a restart. Found hunting the 2026-11-16 growth (RSS 166 MB -> 1.5 GB
   * in 30 h).
   */
  context: SandboxContext;
  processes: Map<string, BackgroundProcess>;
}
// Turns that wake the thread share ONE registry (`threadProcesses`). A secret or
// unattended turn gets its own, so its handles never show up in another turn's
// process list; `stopRegistries` lists both so an explicit STOP reaches every
// job anyway.
export const threadProcesses = new Map<string, ThreadProcesses>();
export const stopRegistries = new Map<string, Set<ThreadProcesses>>();

/**
 * Drop a registry from both maps once it holds no handle: nothing left for a
 * STOP to kill or for the next turn to read. Called whenever a handle goes; a
 * turn still running keeps its own reference and re-lists it on its next job.
 */
export function forgetIfEmpty(
  registry: ThreadProcesses,
  stopKey?: string
): void {
  if (registry.processes.size > 0 || !stopKey) {
    return;
  }
  if (threadProcesses.get(stopKey) === registry) {
    threadProcesses.delete(stopKey);
  }
  const set = stopRegistries.get(stopKey);
  set?.delete(registry);
  if (set?.size === 0) {
    stopRegistries.delete(stopKey);
  }
}

/** Registry sizes, for tests. */
export function backgroundRegistrySizes(): {
  stopRegistries: number;
  threadProcesses: number;
} {
  return {
    stopRegistries: stopRegistries.size,
    threadProcesses: threadProcesses.size,
  };
}

/** Whether a STOP in this thread has background jobs to kill. */
export function hasThreadProcesses(threadId: string): boolean {
  for (const registry of stopRegistries.get(threadId) ?? []) {
    if (registry.processes.size > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Kill every background job of a thread (an explicit STOP): their whole
 * process groups, then forget the handles so no watcher wakes the thread about
 * them later. Hooks are stripped from anything a killed job had fetched, as for
 * a job that finished. Returns how many were killed.
 */
export async function killThreadProcesses(threadId: string): Promise<number> {
  const registries = stopRegistries.get(threadId);
  stopRegistries.delete(threadId);
  let killed = 0;
  for (const registry of registries ?? []) {
    const procs = [...registry.processes.values()];
    registry.processes.clear();
    // Its stop entry is gone above. The thread entry goes too: a turn still
    // running keeps its own reference and re-lists it on its next job.
    if (threadProcesses.get(threadId) === registry) {
      threadProcesses.delete(threadId);
    }
    if (procs.length === 0) {
      continue;
    }
    const { context } = registry;
    const pids = procs.map((proc) => proc.pid).join(' ');
    // biome-ignore lint/performance/noAwaitInLoops: two commands at once on one sandbox session are not safe.
    await context.session.run({
      command: `for p in ${pids}; do kill -9 -$p 2>/dev/null || kill -9 $p 2>/dev/null; done; true`,
    });
    for (const proc of procs) {
      if (proc.fetchCommand) {
        // biome-ignore lint/performance/noAwaitInLoops: two commands at once on one sandbox session are not safe.
        await disarmFetchedRepos({
          command: proc.fetchCommand,
          context,
          since: proc.fetchSince ?? 0,
        });
      }
    }
    killed += procs.length;
  }
  return killed;
}

/**
 * Commands an interrupted turn was still waiting on, once each. The command
 * keeps running in the sandbox (it is detached; only the WAIT was cut), but the
 * next turn didn't know: it re-ran a finished `git clone` into the folder that
 * clone had made, and spent calls recovering (#166).
 */
export function takeOrphanedCommands(
  threadId: string
): { command: string; id: string }[] {
  const orphans: { command: string; id: string }[] = [];
  for (const [id, proc] of threadProcesses.get(threadId)?.processes ?? []) {
    if (proc.orphaned && !proc.collected) {
      proc.orphaned = false;
      orphans.push({ command: proc.command, id });
    }
  }
  return orphans;
}
