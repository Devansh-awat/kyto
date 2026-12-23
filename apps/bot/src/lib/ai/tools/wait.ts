import type { SandboxContext } from '@repo/ai';
import { tool } from 'ai';
import { z } from 'zod';

// A mid-turn pause: the model calls this to be "alerted back" after a delay
// (e.g. to space out a sequence of checks, or wait out an external process)
// instead of ending the turn. It tells the attempt watchdog (agent/index.ts,
// ATTEMPT_TIMEOUT_MS) to hold off for the duration, so a long wait is never
// mistaken for a stalled attempt. 45 minutes (owner's call 2026-12-23): a full
// hour ran a sandbox into E2B's hour limit, jobs and all (#396).
export const MAX_WAIT_SECONDS = 45 * 60;
const MESSAGE_CHECK_MS = 2000;
// Below this, pausing the sandbox costs more (a resume is ~0.5s plus the risk of
// losing a running process) than the compute it saves.
const PAUSE_WORTHWHILE_SECONDS = 120;

export function waitTool({
  extendAttemptDeadline,
  getSandboxContext,
  messageWaiting,
}: {
  /** Push the attempt watchdog out by this many ms, so a long wait can't trip it. */
  extendAttemptDeadline?: (extraMs: number) => () => void;
  getSandboxContext?: () => SandboxContext;
  /** Whether someone wrote while the turn was busy: that ends the wait (#391). */
  messageWaiting?: () => boolean;
}) {
  return tool({
    description: `Pause for a duration, then continue the turn. Use to space out steps or wait out an external delay (a build, a deploy, a rate-limit window). Up to 45 minutes per call. A new message in the thread ends it early and comes with the result. Set pauseSandbox to suspend your sandbox while you wait (it costs nothing while paused and the next sandbox command transparently resumes it with the same filesystem). Do NOT pause the sandbox if a background process must keep running during the wait (pausing suspends it). When the person names a duration ("wait 5 minutes"), make ONE call for exactly that long (don't split it into several or count it against some other deadline). Before a long wait, post anything they need now (a link, a status line): they see nothing while you wait. NOT for your own background job: getProcessOutput with waitSeconds waits for exactly as long as the job takes, or finish your reply and you're woken with its result.`,
    inputSchema: z.object({
      seconds: z
        .number()
        .int()
        .min(1)
        .max(MAX_WAIT_SECONDS)
        .describe(
          `How long to wait, in seconds (max ${MAX_WAIT_SECONDS} = 45 minutes).`
        ),
      pauseSandbox: z
        .boolean()
        .optional()
        .describe(
          'Suspend the sandbox for the duration to save cost. Only for a long wait with nothing running in the sandbox: it suspends any background process too. Default false.'
        ),
    }),
    execute: async ({ seconds, pauseSandbox }, { abortSignal }) => {
      const ms = seconds * 1000;
      // The attempt watchdog would otherwise abort a wait longer than its own
      // timeout as a stall. Tell it this pause is deliberate.
      const releaseDeadline = extendAttemptDeadline?.(ms);

      const shouldPause =
        pauseSandbox === true && seconds >= PAUSE_WORTHWHILE_SECONDS;
      let paused = false;
      if (shouldPause && getSandboxContext) {
        // destroy() PAUSES a persistent (per-thread) sandbox — its filesystem
        // survives and the next command auto-resumes it. It's a no-op if the
        // sandbox was never materialized this turn.
        paused = await Promise.resolve(getSandboxContext().session.destroy())
          .then(() => true)
          .catch(() => false);
      }

      if (!paused) {
        // Best effort: the wait itself matters more than a sandbox that may
        // have nothing running in it.
        await Promise.resolve(
          getSandboxContext?.().session.keepAlive?.({ ms })
        ).catch(() => undefined);
      }

      const start = Date.now();
      let newMessage = false;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          clearInterval(check);
          abortSignal?.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, ms);
        const check = setInterval(() => {
          if (messageWaiting?.()) {
            newMessage = true;
            finish();
          }
        }, MESSAGE_CHECK_MS);
        abortSignal?.addEventListener('abort', finish);
      });
      releaseDeadline?.();
      const waitedSeconds = Math.round((Date.now() - start) / 1000);

      return {
        interrupted: Boolean(abortSignal?.aborted),
        ...(newMessage
          ? {
              endedEarly: `Someone wrote, so the wait stopped after ${waitedSeconds} of ${seconds} seconds. Read their message, then wait out the rest (${seconds - waitedSeconds}s) if it is still needed.`,
            }
          : {}),
        // An absolute clock, so a chain of waits against a deadline is
        // computed rather than guessed from summed durations.
        resumedAt: new Date().toISOString(),
        sandboxPaused: paused,
        summary: paused
          ? `Waited ${waitedSeconds}s with the sandbox paused. Your next sandbox command resumes it with the same filesystem.`
          : `Waited ${waitedSeconds}s.`,
        waitedSeconds,
      };
    },
  });
}
