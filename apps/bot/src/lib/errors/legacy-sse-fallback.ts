// A Streamable-HTTP probe that failed in the shape of an SSE-only server: the
// POST is refused (404/405) or answered with something that is not JSON. Only
// initialization acts on it — the SAME failure on a later call is a genuine
// error, not a signal to switch transports. Transport
// is decided in lib/ai/mcp, not by a caller.
export class LegacySseFallbackError extends Error {}
