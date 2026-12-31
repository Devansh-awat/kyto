import { describe, expect, test } from 'bun:test';

import { mapConcurrent } from './concurrency';

describe('mapConcurrent', () => {
  test('runs every item once, in order, never more than the limit', async () => {
    let running = 0;
    let most = 0;
    const seen: number[] = [];
    const out = await mapConcurrent({
      items: [5, 1, 4, 2, 3],
      limit: 2,
      run: async (item, index) => {
        running += 1;
        most = Math.max(most, running);
        seen.push(item);
        await Bun.sleep(item);
        running -= 1;
        return `${index}:${item}`;
      },
    });
    expect(out).toEqual(['0:5', '1:1', '2:4', '3:2', '4:3']);
    expect(seen.toSorted()).toEqual([1, 2, 3, 4, 5]);
    expect(most).toBe(2);
  });

  test('nothing to do is an empty list', async () => {
    expect(
      await mapConcurrent({ items: [], limit: 3, run: () => Promise.resolve() })
    ).toEqual([]);
  });

  test('a failure fails the call', async () => {
    const failing = mapConcurrent({
      items: [1, 2],
      limit: 1,
      run: () => Promise.reject(new Error('no')),
    });
    await expect(failing).rejects.toThrow('no');
  });
});
