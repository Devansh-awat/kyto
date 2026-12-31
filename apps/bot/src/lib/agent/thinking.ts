import type { StoredThinkingTurn } from '@repo/db/queries';
import {
  clearThreadThinking,
  getThreadThinking,
  saveThreadThinking,
} from '@repo/db/queries';
import type { RecalledTurn } from '@/lib/agent/thinking-render';
import {
  MAX_TURN_CHARS,
  renderThinking as renderThinkingBlock,
  tail,
} from '@/lib/agent/thinking-render';
import logger from '@/lib/logger';

// Kyto's memory of a conversation is the Slack thread itself (buildPrompt
// replays it). But Slack only records what was SAID — the reasoning that led to
// it, and what its tools returned, is otherwise gone when the turn ends. So
// every turn used to start cold, and a script kyto wrote two turns earlier was
// something it could only guess at (#140, #134).
//
// This keeps every turn's reasoning and tool calls/results since the thread's
// last compaction, persisted to Postgres (thread_thinking) so it survives a
// restart. There is no separate fold any more (owner's call 2026-12-18): when a
// request passes the limit, the model's mid-turn summary covers this block too
// and is saved as the thread's (compaction.ts), which empties it.

// thread_thinking is read-modify-written by a turn ending AND emptied by a
// compaction saved mid-turn: serialize per thread so neither overwrites the
// other's change. One process holds the Socket Mode
// connection, so an in-memory chain is enough.
const threadWrites = new Map<string, Promise<void>>();

function serialized(
  threadId: string,
  work: () => Promise<void>
): Promise<void> {
  const next = (threadWrites.get(threadId) ?? Promise.resolve())
    .then(work)
    .catch((error: unknown) => {
      logger.warn({ err: error, threadId }, '[thinking] write failed');
    });
  threadWrites.set(threadId, next);
  next.then(() => {
    if (threadWrites.get(threadId) === next) {
      threadWrites.delete(threadId);
    }
  });
  return next;
}

/**
 * Record one completed turn's reasoning AND what its tools observed. Called with
 * the reasoning blocks and tool observations of the attempt that actually
 * ANSWERED — a failed attempt's thinking is discarded with the attempt, so a
 * model that spiralled doesn't poison the next turn. A turn that compacted
 * passes only the work after its last summary: the summary covers the rest.
 *
 * Best-effort: a DB hiccup here must never fail the turn.
 */
export async function rememberThinking({
  blocks,
  messageTs,
  observations,
  threadId,
}: {
  blocks: string[];
  /** The Slack message this turn answered. */
  messageTs?: string;
  /** Pre-rendered record of the turn's tool calls and results. */
  observations?: string;
  threadId: string;
}): Promise<void> {
  const reasoning = blocks
    .map((block) => block.trim())
    .filter(Boolean)
    .join('\n\n');
  const tools = observations?.trim();
  if (!(reasoning || tools)) {
    return;
  }
  await serialized(threadId, async () => {
    const existing = await getThreadThinking(threadId);
    await saveThreadThinking(threadId, [
      // Entries the old separate fold left with only their action lines are
      // never replayed: drop them as the store is rewritten.
      ...existing.filter(
        (turn) => typeof turn === 'string' || turn.text || turn.tools
      ),
      {
        ...(messageTs ? { messageTs } : {}),
        text: tail(reasoning, MAX_TURN_CHARS),
        ...(tools ? { tools } : {}),
      },
    ]);
  });
}

/** Empty the store: a saved thread summary now covers everything in it. */
export function forgetThinking(threadId: string): Promise<void> {
  return serialized(threadId, () => clearThreadThinking(threadId));
}

/**
 * The stored reasoning and tool results of this thread's turns since its last
 * compaction, oldest first. Everyone in the thread sees all of it, a turn that
 * read someone's private data included (owner's call 2026-12-18: what kyto
 * was asked to read in a thread is part of that thread).
 */
export async function recallThinking(
  threadId: string
): Promise<RecalledTurn[]> {
  const turns: StoredThinkingTurn[] = await getThreadThinking(threadId).catch(
    () => []
  );
  return turns
    .filter((turn) => typeof turn === 'string' || turn.text || turn.tools)
    .map((turn) =>
      typeof turn === 'string'
        ? { reasoning: turn }
        : {
            reasoning: turn.text,
            ...(turn.summary ? { summary: true } : {}),
            tools: turn.tools,
          }
    );
}

/** The block buildPrompt injects (thinking-render.ts, pure and tested). */
export function renderThinking(turns: RecalledTurn[]): string {
  return renderThinkingBlock(turns);
}
