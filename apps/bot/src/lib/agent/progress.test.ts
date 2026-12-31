import { describe, expect, test } from 'bun:test';
import type { StatusLineInput } from './progress';
import { createProgress } from './progress';

const MINUTE = 60_000;

function setup({ line = 'still reading' }: { line?: string | undefined } = {}) {
  let time = 0;
  const posted: { at: number; line: string }[] = [];
  const inputs: StatusLineInput[] = [];
  const asked = ['build it'];
  let answer: string | undefined = line;
  const progress = createProgress({
    asked: () => asked,
    now: () => time,
    post: (text) => {
      posted.push({ at: time / MINUTE, line: text });
      return true;
    },
    write: (input) => {
      inputs.push(input);
      return Promise.resolve(answer);
    },
  });
  // The turn's own timer, every 15 seconds.
  const run = async (minutes: number) => {
    const end = time + minutes * MINUTE;
    while (time < end) {
      time += MINUTE / 4;
      // biome-ignore lint/performance/noAwaitInLoops: the clock moves one tick at a time.
      await progress.tick();
    }
  };
  return {
    asked,
    inputs,
    posted,
    progress,
    run,
    say: (next: string | undefined) => {
      answer = next;
    },
  };
}

describe('progress updates', () => {
  test('a silent turn is spoken for, less and less often', async () => {
    const { posted, run } = setup();
    await run(75);
    // 3, 3, 6, 15… minutes of silence, each with the model's minute to speak.
    expect(posted.map(({ at }) => at)).toEqual([4, 8, 15, 31, 47, 63]);
  });

  test('the model is asked once per gap, and its own line counts', async () => {
    const { posted, progress, run } = setup();
    expect(progress.takeReminder()).toBeUndefined();
    await run(3);
    expect(progress.takeReminder()).toContain('3 minutes');
    expect(progress.takeReminder()).toBeUndefined();
    await run(0.5);
    progress.spoke();
    await run(3.5);
    expect(posted).toEqual([]);
    await run(1);
    expect(posted).toHaveLength(1);
  });

  test('a turn that keeps talking is left alone', async () => {
    const { posted, progress, run } = setup();
    for (let round = 0; round < 10; round += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: the clock moves one tick at a time.
      await run(2);
      progress.spoke();
    }
    expect(posted).toEqual([]);
  });

  test('asked for quiet, it stays quiet until they write again', async () => {
    const { asked, inputs, posted, progress, run, say } = setup();
    say(undefined);
    await run(40);
    expect(posted).toEqual([]);
    expect(inputs).toHaveLength(1);
    expect(progress.takeReminder()).toBeUndefined();
    asked.push('how is it going?');
    say('nearly there');
    await run(2);
    expect(posted).toHaveLength(1);
  });

  test('waiting for the asker to answer is not silence', async () => {
    const { posted, progress, run } = setup();
    const answered = progress.waitForPerson();
    await run(30);
    expect(posted).toEqual([]);
    answered();
    await run(3);
    expect(posted).toEqual([]);
    await run(1);
    expect(posted).toHaveLength(1);
  });

  test('the line is written from the latest steps', async () => {
    const { inputs, progress, run } = setup();
    progress.step('Reading a.ts');
    progress.step('Reading a.ts');
    progress.step('Running the tests');
    await run(4);
    expect(inputs[0]?.steps).toEqual(['Reading a.ts', 'Running the tests']);
  });
});
