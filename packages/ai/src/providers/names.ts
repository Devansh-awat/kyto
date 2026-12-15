// Provider identity strings, in their own module so reading one does NOT drag in
// `keys()` and its env validation. `providers/attempts.ts` calls `keys()` at
// module scope, so anything importing a constant from there needed a full,
// valid environment — which is why routing logic that only needs to compare a
// provider name could not be unit-tested. Import these from
// `@repo/ai/providers/names` in code (and tests) that has no business holding an
// API key.
//
// These strings are also the `failedKeys` namespace (`provider:model`), so they
// must stay stable and must not collide with a BYOK provider id (see
// providers/byok, which namespaces its own).

export const GEMINI_PROVIDER = 'gemini';
export const HACKCLUB_PROVIDER = 'hackclub';
// A friend's self-hosted OpenWebUI (chat.mebbo.cloud), re-exposing free
// upstream endpoints on ONE key shared with everyone he gave it to.
export const MEBBO_PROVIDER = 'mebbo';
// The owner's Vercel AI Gateway key: kyto's models when Hack Club is spent or
// down, and the model every coding turn runs on (Hack Club's terms forbid
// coding-agent work on its shared key).
export const VERCEL_PROVIDER = 'vercel';
