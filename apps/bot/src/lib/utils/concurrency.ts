/**
 * `run` over every item, at most `limit` at a time, with the results in the
 * items' order. A `run` that throws fails the whole call, like `Promise.all`.
 */
export async function mapConcurrent<T, R>({
  items,
  limit,
  run,
}: {
  items: readonly T[];
  limit: number;
  run: (item: T, index: number) => Promise<R>;
}): Promise<R[]> {
  const results: R[] = [];
  const queue = items.entries();
  const worker = async (): Promise<void> => {
    for (const [index, item] of queue) {
      // biome-ignore lint/performance/noAwaitInLoops: one at a time per worker is what holds the limit.
      results[index] = await run(item, index);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker)
  );
  return results;
}
