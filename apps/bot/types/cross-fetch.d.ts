// exa-js's types import cross-fetch, whose own types load the browser's
// `lib.dom` and break the typecheck of Bun's `WebSocket` and `fetch`. The
// tsconfig `paths` entry points the typecheck here instead.
declare const crossFetch: typeof fetch;
export default crossFetch;
