/** The sandbox didn't answer in time. Whether the command ran is unknown. */
class SandboxSilentError extends Error {
  constructor(limitMs: number) {
    super(`The sandbox did not answer within ${limitMs / 1000}s.`);
    this.name = 'SandboxSilentError';
  }
}

export const isUnanswered = (error: unknown): boolean =>
  error instanceof SandboxSilentError;

/**
 * One short sandbox call with a limit of its own, given up on at once when
 * `abortSignal` fires. A dropped connection left such a call pending for 18
 * minutes with nothing able to end it, the turn's abort included (#432).
 *
 * Its own controller, not `AbortSignal.any`: these calls repeat every second or
 * two against one long-lived signal, and combined signals pile up on it.
 */
export async function answered<T>({
  abortSignal,
  limitMs,
  run,
}: {
  abortSignal?: AbortSignal;
  limitMs: number;
  run: (signal: AbortSignal) => PromiseLike<T>;
}): Promise<T> {
  abortSignal?.throwIfAborted();
  const controller = new AbortController();
  const { promise: given, reject } = Promise.withResolvers<never>();
  const giveUp = (reason: unknown) => {
    reject(reason);
    controller.abort(reason);
  };
  const onAbort = () => giveUp(abortSignal?.reason);
  const timer = setTimeout(
    () => giveUp(new SandboxSilentError(limitMs)),
    limitMs
  );
  abortSignal?.addEventListener('abort', onAbort, { once: true });
  const call = Promise.resolve(run(controller.signal));
  // It may still fail long after it was given up on.
  call.catch(() => undefined);
  try {
    return await Promise.race([call, given]);
  } finally {
    clearTimeout(timer);
    abortSignal?.removeEventListener('abort', onAbort);
  }
}
