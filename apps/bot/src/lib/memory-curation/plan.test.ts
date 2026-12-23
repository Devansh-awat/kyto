import { describe, expect, test } from 'bun:test';
import { checkPlan, mergedBody } from '@/lib/memory-curation/plan';

const now = new Date('2026-10-08T00:00:00Z');
const old = new Date('2026-08-01T00:00:00Z');
const recent = new Date('2026-10-05T00:00:00Z');
const memories = Array.from({ length: 10 }, (_, index) => ({
  body: `Note ${index + 1}. The program is still open.`,
  id: index + 1,
  updatedAt: index < 8 ? old : recent,
}));

describe('checkPlan', () => {
  test('corrects one exact passage, and only from a newer memory', () => {
    const fix = {
      new_text: 'It closed on Dec 10.',
      old_text: 'The program is still open.',
      reason: 'closed',
    };
    const fixes = (...entries: { id: number; newer: number }[]) =>
      checkPlan({
        memories,
        now,
        plan: {
          fixes: entries.map((entry) => ({ ...fix, ...entry })),
          merges: [],
          remove: [],
        },
      }).fixes.map(({ id }) => id);
    expect(fixes({ id: 1, newer: 9 })).toEqual([1]);
    expect(fixes({ id: 9, newer: 1 }, { id: 2, newer: 3 })).toEqual([]);
    expect(fixes({ id: 1, newer: 99 }, { id: 99, newer: 1 })).toEqual([]);
    expect(fixes({ id: 1, newer: 9 }, { id: 1, newer: 10 })).toEqual([1]);
    expect(
      checkPlan({
        memories,
        now,
        plan: {
          fixes: [{ ...fix, id: 1, newer: 9, old_text: 'not in the note' }],
          merges: [],
          remove: [],
        },
      }).fixes
    ).toEqual([]);
  });

  test('drops merges naming unknown or repeated ids', () => {
    const plan = checkPlan({
      memories,
      now,
      plan: {
        fixes: [],
        merges: [
          { absorb: [2], keep: 1, reason: 'dup', summary: 's' },
          { absorb: [1], keep: 3, reason: 'reuses 1', summary: 's' },
          { absorb: [99], keep: 4, reason: 'unknown', summary: 's' },
          { absorb: [5, 5], keep: 6, reason: 'repeat', summary: 's' },
        ],
        remove: [],
      },
    });
    expect(plan.merges.map((merge) => merge.keep)).toEqual([1]);
  });

  test('removes only old memories, at most a fifth of them, never a merged one', () => {
    const plan = checkPlan({
      memories,
      now,
      plan: {
        fixes: [],
        merges: [{ absorb: [2], keep: 1, reason: 'dup', summary: 's' }],
        remove: [
          { id: 1, reason: 'merged already' },
          { id: 9, reason: 'too recent' },
          { id: 3, reason: 'stale' },
          { id: 4, reason: 'stale' },
          { id: 5, reason: 'over the cap' },
        ],
      },
    });
    expect(plan.remove.map((entry) => entry.id)).toEqual([3, 4]);
  });
});

describe('mergedBody', () => {
  test('keeps every body in full', () => {
    const body = mergedBody({
      absorbed: [{ body: 'B'.repeat(5000), title: 'second' }],
      kept: { body: 'first' },
    });
    expect(body).toContain('first');
    expect(body).toContain(`## second\n\n${'B'.repeat(5000)}`);
  });
});
