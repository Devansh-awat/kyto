import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { HACKCLUB_PROVIDER } from '@repo/ai';
import { cachedDeadness, clearFallbackCache } from '@/lib/agent/fallback-cache';
import { askJev } from '@/lib/jev';

const ask = () =>
  askJev({ questions: {}, source: 'jev-test', state: 'hi', timeoutMs: 1000 });
const answering = (body: string) =>
  spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(() => Promise.resolve(new Response(body, { status: 402 })), {
      preconnect: fetch.preconnect,
    })
  );

beforeEach(() => clearFallbackCache());
afterEach(() => clearFallbackCache());

test("Jev's supplier out of credits: only Jev is skipped", async () => {
  const http = answering(
    '{"detail":{"error_type":"billing_error","message":"Your organization has no available TypeSafe API credits."}}'
  );
  expect(await ask()).toHaveProperty('refused');
  expect(cachedDeadness().providers).not.toContain(HACKCLUB_PROVIDER);
  expect(await ask()).toHaveProperty('refused');
  expect(http).toHaveBeenCalledTimes(1);
  http.mockRestore();
});

test("Hack Club's own spent cap still stops its models too", async () => {
  const http = answering('{"error":"Spending limit reached."}');
  await ask();
  expect(cachedDeadness().providers).toContain(HACKCLUB_PROVIDER);
  http.mockRestore();
});
