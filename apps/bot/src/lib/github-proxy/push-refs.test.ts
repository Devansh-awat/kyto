import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import { $ } from 'bun';
import {
  parsePushCommands,
  peekPushRefs,
  pushCapabilities,
  pushRefusalBody,
} from './push-refs';

const OLD = '0'.repeat(40);
const NEW = 'a'.repeat(40);
const pkt = (line: string) =>
  `${(line.length + 4).toString(16).padStart(4, '0')}${line}`;

describe('parsePushCommands', () => {
  test('reads every ref up to the flush', () => {
    const head = Buffer.from(
      `${pkt(`${OLD} ${NEW} refs/heads/u1/fix\0report-status side-band-64k\n`)}${pkt(`${NEW} ${OLD} refs/heads/u1/old\n`)}0000PACK…`
    );
    expect(parsePushCommands(head)).toEqual([
      'refs/heads/u1/fix',
      'refs/heads/u1/old',
    ]);
  });

  test('waits for more, and refuses what is not a command list', () => {
    expect(
      parsePushCommands(Buffer.from(pkt(`${OLD} ${NEW} refs/heads/x\n`)))
    ).toBeUndefined();
    expect(
      parsePushCommands(Buffer.from('\x1f\x8b\x08\x00garbage'))
    ).toBeNull();
    expect(
      parsePushCommands(Buffer.from(`${pkt('push-cert\0x\n')}0000`))
    ).toBeNull();
    expect(parsePushCommands(Buffer.from('0000'))).toEqual([]);
  });
});

describe('peekPushRefs', () => {
  test('replays every byte after peeking', async () => {
    const bytes = Buffer.from(
      `${pkt(`${OLD} ${NEW} refs/heads/u1/fix\0caps\n`)}0000PACKdata`
    );
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 10));
        controller.enqueue(bytes.subarray(10, 60));
        controller.enqueue(bytes.subarray(60));
        controller.close();
      },
    });
    const { body, refs } = await peekPushRefs(stream);
    expect(refs).toEqual(['refs/heads/u1/fix']);
    expect(Buffer.from(await new Response(body).arrayBuffer())).toEqual(bytes);
  });
});

// Real git against a real server: the point is what git PRINTS (#383).
test('a refused push tells the person why', async () => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), 'push-'));
  const reason = 'Refused: push to refs/heads/u1/… instead of main.';
  const server = Bun.serve({
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname.endsWith('/info/refs')) {
        const line = `${OLD} capabilities^{}\0report-status side-band-64k delete-refs\n`;
        return new Response(
          `${pkt('# service=git-receive-pack\n')}0000${pkt(line)}0000`,
          {
            headers: {
              'Content-Type': 'application/x-git-receive-pack-advertisement',
            },
          }
        );
      }
      const push = await peekPushRefs(
        request.body ?? new ReadableStream<Uint8Array>()
      );
      await push.body.pipeTo(new WritableStream());
      return new Response(
        new Uint8Array(
          pushRefusalBody({
            capabilities: push.capabilities,
            reason,
            refs: push.refs ?? [],
          }) ?? []
        ),
        { headers: { 'Content-Type': 'application/x-git-receive-pack-result' } }
      );
    },
    port: 0,
  });
  try {
    const pushed =
      await $`git init -q -b main . && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m x && git push http://localhost:${server.port}/a/b.git main`
        .cwd(dir)
        .nothrow()
        .quiet();
    const output = pushed.stderr.toString();
    expect(pushed.exitCode).not.toBe(0);
    expect(output).toContain(reason);
    expect(output).toContain('remote rejected');
  } finally {
    server.stop(true);
    await rm(dir, { force: true, recursive: true });
  }
});

test('a git that cannot be told gets no made-up answer', () => {
  expect(
    pushRefusalBody({
      capabilities: pushCapabilities(
        Buffer.from(pkt(`${OLD} ${NEW} refs/x\n`))
      ),
      reason: 'no',
      refs: ['refs/x'],
    })
  ).toBeUndefined();
});
