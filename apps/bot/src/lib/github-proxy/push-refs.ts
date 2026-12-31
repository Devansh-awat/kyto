// The refs a `git push` updates, read from the head of its receive-pack
// request: pkt-lines of `<old> <new> <ref>[\0caps]\n` up to a flush, then the
// pack. The shared-fork rule (guard.ts) needs them, and they exist nowhere
// else — the command text can say `git push origin HEAD:anything`.

/** Peek at most this much before giving up on finding the command list. */
const MAX_PEEK_BYTES = 64 * 1024;

const COMMAND = /^[0-9a-f]{40,64} [0-9a-f]{40,64} (?<ref>refs\/\S+)$/u;

/**
 * The refs, `undefined` while the command list isn't complete yet, or null when
 * it isn't one (malformed, a push certificate, a compressed body) — which the
 * caller must treat as "can't tell", never as "no refs".
 */
export function parsePushCommands(
  head: Uint8Array
): string[] | null | undefined {
  const buffer = Buffer.from(head);
  const refs: string[] = [];
  let offset = 0;
  while (offset + 4 <= buffer.length) {
    const size = Number.parseInt(
      buffer.toString('latin1', offset, offset + 4),
      16
    );
    if (Number.isNaN(size) || (size > 0 && size < 4)) {
      return null;
    }
    if (size === 0) {
      return refs;
    }
    if (offset + size > buffer.length) {
      return;
    }
    const line = buffer
      .toString('utf8', offset + 4, offset + size)
      .split('\0')[0]
      ?.replace(/\n$/u, '');
    offset += size;
    if (line?.startsWith('shallow ')) {
      continue;
    }
    const ref = COMMAND.exec(line ?? '')?.[1];
    if (!ref) {
      return null;
    }
    refs.push(ref);
  }
}

/** What the pushing git said it understands, from its first command line. */
export function pushCapabilities(head: Uint8Array): Set<string> {
  const buffer = Buffer.from(head);
  const size = Number.parseInt(buffer.toString('latin1', 0, 4), 16);
  const line = buffer.toString('utf8', 4, Number.isNaN(size) ? 4 : size);
  return new Set((line.split('\0')[1] ?? '').trim().split(' '));
}

const pktLine = (payload: Buffer): Buffer =>
  Buffer.concat([
    Buffer.from((payload.length + 4).toString(16).padStart(4, '0')),
    payload,
  ]);

const FLUSH = Buffer.from('0000');
// A pkt-line holds 65,520 bytes, one of which is the side-band number.
const MAX_REASON_CHARS = 8000;

/**
 * A push refused the way git itself reports one (`! [remote rejected] main ->
 * main (…)`), or undefined when this git can't be told. As an HTTP 403 it
 * printed "The requested URL returned error: 403" and dropped the body, and
 * kyto spent eight calls hunting for the reason (#383).
 */
export function pushRefusalBody({
  capabilities,
  reason,
  refs,
}: {
  capabilities: Set<string>;
  reason: string;
  refs: string[];
}): Buffer | undefined {
  const reports =
    capabilities.has('report-status') || capabilities.has('report-status-v2');
  if (!(reports && refs.length > 0)) {
    return;
  }
  const text = reason
    .replaceAll(/\s+/gu, ' ')
    .trim()
    .slice(0, MAX_REASON_CHARS);
  const sideBand = capabilities.has('side-band-64k');
  const report = Buffer.concat([
    pktLine(Buffer.from('unpack ok\n')),
    ...refs.map((ref) =>
      pktLine(
        Buffer.from(
          `ng ${ref} ${sideBand ? 'refused by kyto, see the remote message' : text}\n`
        )
      )
    ),
    FLUSH,
  ]);
  return sideBand
    ? Buffer.concat([
        pktLine(Buffer.concat([Buffer.from([2]), Buffer.from(`${text}\n`)])),
        pktLine(Buffer.concat([Buffer.from([1]), report])),
        FLUSH,
      ])
    : report;
}

/**
 * Read just far enough into a push to list its refs, and hand back a stream
 * that replays what was read followed by the rest, so the pack is still
 * streamed to GitHub rather than buffered whole.
 */
export async function peekPushRefs(
  stream: ReadableStream<Uint8Array>
): Promise<{
  body: ReadableStream<Uint8Array>;
  capabilities: Set<string>;
  refs: string[] | null;
}> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let refs: string[] | null | undefined;
  while (refs === undefined && size < MAX_PEEK_BYTES) {
    // biome-ignore lint/performance/noAwaitInLoops: a stream is read in order.
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    chunks.push(value);
    size += value.byteLength;
    refs = parsePushCommands(Buffer.concat(chunks));
  }
  const capabilities = pushCapabilities(Buffer.concat(chunks));
  const body = new ReadableStream<Uint8Array>({
    cancel: (reason) => reader.cancel(reason),
    async pull(controller) {
      const next = chunks.shift();
      if (next) {
        controller.enqueue(next);
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
      } else {
        controller.enqueue(value);
      }
    },
  });
  return { body, capabilities, refs: refs ?? null };
}
