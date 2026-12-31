import type {
  Reminder,
  ReminderWatch,
  ReminderWatchState,
} from '@repo/db/queries';
import { saveWatchCheck } from '@repo/db/queries';
import { fetchPageText } from '@/lib/ai/tools/url';
import logger from '@/lib/logger';
import { runReminderCommand } from '@/lib/reminders/bash';
import { errorMessage } from '@/lib/utils/error';

// "Ping me when it's in stock" (#427): a recurring reminder that looks every
// few minutes and posts only when what it looks at says so. A page is read on
// kyto's own host. A command needs its thread's sandbox, which is paused again
// after every check, and all checks of one watch together get an hour of sandbox
// time (owner's call 2026-12-24): then it stops and says so.

export const WATCH_SANDBOX_MS = 60 * 60 * 1000;
const WATCH_COMMAND_SECONDS = 60;
// One failed check is a hiccup; its creator hears about the third in a row.
const FAILS_BEFORE_TELLING = 3;
const TIMED_OUT = 124;
const MAX_DETAIL_CHARS = 500;
const MAX_OUTPUT_CHARS = 3000;

/** The watch has stopped for good; the message says why. */
export class WatchEndedError extends Error {}

const flat = (text: string) => text.replace(/\s+/gu, ' ').trim().toLowerCase();

const linesWith = ({ output, text }: { output: string; text: string }) =>
  output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => flat(line).includes(flat(text)));

/** Whether this check is news, and what to remember for the next one. */
export function judgeWatch({
  output,
  state,
  watch,
}: {
  output: string;
  state: ReminderWatchState;
  watch: ReminderWatch;
}): { detail?: string; fire: boolean; state: ReminderWatchState } {
  const kept = { ...state, fails: 0 };
  // Nothing came back: that is no evidence of anything being gone or changed.
  if (!output.trim()) {
    return { fire: false, state: kept };
  }
  if (watch.is === 'changed') {
    const part = watch.text
      ? linesWith({ output, text: watch.text }).join('\n')
      : output;
    const seen = Bun.hash(flat(part)).toString(16);
    return {
      fire: state.seen !== undefined && state.seen !== seen,
      state: { ...kept, seen },
      ...(watch.text ? { detail: part.slice(0, MAX_DETAIL_CHARS) } : {}),
    };
  }
  const has = flat(output).includes(flat(watch.text ?? ''));
  const held = watch.is === 'contains' ? has : !has;
  // Only when it BECOMES true: a page that stays in stock is one ping.
  return { fire: held && !state.held, state: { ...kept, held } };
}

async function look(
  reminder: Reminder
): Promise<{ output: string; sandboxMs: number }> {
  if (reminder.kind === 'script') {
    return {
      output: await fetchPageText({ url: reminder.url ?? '' }),
      sandboxMs: 0,
    };
  }
  const { exitCode, ms, stderr, stdout } = await runReminderCommand({
    limitSeconds: WATCH_COMMAND_SECONDS,
    reminder,
  });
  // 1 is how grep says "no match", so it is an answer; anything above is not.
  if (exitCode > 1) {
    throw new WatchCheckError(
      ms,
      exitCode === TIMED_OUT
        ? `the command took over ${WATCH_COMMAND_SECONDS}s`
        : `the command failed (exit code ${exitCode}): ${stderr.trim().slice(0, 200)}`
    );
  }
  return { output: stdout, sandboxMs: ms };
}

class WatchCheckError extends Error {
  readonly sandboxMs: number;
  constructor(sandboxMs: number, message: string) {
    super(message);
    this.sandboxMs = sandboxMs;
  }
}

/** One check of a watch: what to post, or null when there is nothing to say. */
export async function checkWatch({
  reminder,
  watch,
}: {
  reminder: Reminder;
  watch: ReminderWatch;
}): Promise<string | null> {
  const before = reminder.watchState ?? {};
  const spent = before.sandboxMs ?? 0;
  if (spent >= WATCH_SANDBOX_MS) {
    await saveWatchCheck({ end: true, fired: false, reminder, state: before });
    throw new WatchEndedError(
      `it has used its hour of sandbox time, so i stopped checking. ask me to resume it if you still need it${reminder.runCount > 0 ? '' : ' (it never came true so far)'}`
    );
  }
  let seen: { output: string; sandboxMs: number };
  try {
    seen = await look(reminder);
  } catch (error) {
    const fails = (before.fails ?? 0) + 1;
    const used = error instanceof WatchCheckError ? error.sandboxMs : 0;
    await saveWatchCheck({
      fired: false,
      reminder,
      state: { ...before, fails, sandboxMs: spent + used },
    });
    if (fails === FAILS_BEFORE_TELLING) {
      throw new Error(
        `${fails} checks in a row failed, the last one with: ${errorMessage(error)}`,
        { cause: error }
      );
    }
    logger.info(
      { err: errorMessage(error), fails, reminderId: reminder.id },
      '[reminders] a watch could not check'
    );
    return null;
  }
  const { detail, fire, state } = judgeWatch({
    output: seen.output,
    state: { ...before, sandboxMs: spent + seen.sandboxMs },
    watch,
  });
  await saveWatchCheck({ fired: fire, reminder, state });
  if (!fire) {
    return null;
  }
  const shown =
    reminder.kind === 'bash'
      ? `\`\`\`\n${seen.output.trim().slice(0, MAX_OUTPUT_CHARS)}\n\`\`\``
      : [
          detail,
          reminder.url && !reminder.text.includes(reminder.url)
            ? reminder.url
            : undefined,
        ]
          .filter(Boolean)
          .join('\n');
  return [reminder.text, shown].filter(Boolean).join('\n\n');
}

/**
 * The first look, when a page watch is set up: the state it starts from, and
 * what to tell the model. Throws when the page can't be read at all.
 */
export async function startPageWatch({
  url,
  watch,
}: {
  url: string;
  watch: ReminderWatch;
}): Promise<{ note: string; state: ReminderWatchState }> {
  const output = await fetchPageText({ url });
  const { state } = judgeWatch({ output, state: {}, watch });
  const start = flat(output).slice(0, MAX_DETAIL_CHARS);
  const now = state.held
    ? 'ALREADY TRUE right now, so tell them; it only posts after it stops being true and becomes true again.'
    : 'not true yet.';
  return {
    note: `Checked it just now: ${watch.is === 'changed' ? 'this is what later checks are compared with.' : now} The page as kyto reads it begins: "${start}". If that isn't the real content (a loading or sign-in page), this watch won't work: cancel it and use kind 'bash' or 'agent'.`,
    state,
  };
}
