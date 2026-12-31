import { describe, expect, test } from 'bun:test';
import { renderCompactedBlock, renderUnreadableBlock } from './compaction-plan';

describe('renderCompactedBlock', () => {
  test('always states the count, even with no summary', () => {
    const block = renderCompactedBlock({ count: 42 });
    expect(block).toContain('42 earlier message(s)');
    expect(block).toContain('<earlier_in_this_thread>');
    expect(block).toContain('</earlier_in_this_thread>');
  });

  test('does not claim a digest it does not have', () => {
    const block = renderCompactedBlock({ count: 5 });
    expect(block).not.toContain('compacted summary');
    expect(block).toContain('There is no summary of them');
  });

  test('includes the summary and labels it as a digest', () => {
    const block = renderCompactedBlock({
      count: 5,
      summary: 'devansh asked for X; it was delivered',
    });
    expect(block).toContain('devansh asked for X');
    expect(block).toContain('compacted summary, not a transcript');
  });

  test('an unreadable thread claims no count and no completeness', () => {
    const block = renderUnreadableBlock({ summary: 'what happened in 2024' });
    expect(block).toContain('far too long to read in full');
    expect(block).toContain('what happened in 2024');
    // Inventing a number for history it never read would be worse than saying so.
    expect(block).not.toMatch(/\d+ earlier message/u);
  });

  test('tells the model the replay is not the start of the conversation', () => {
    // The bug being fixed was the model treating the replay window as the whole
    // thread, so this sentence is load-bearing.
    expect(renderCompactedBlock({ count: 1 })).toContain(
      'do not treat the replayed history as its beginning'
    );
  });
});
