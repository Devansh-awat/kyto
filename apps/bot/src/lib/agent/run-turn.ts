import type { runTurn as RunTurn } from '@/lib/agent';

// The agent builds the tools, and a few tools start a turn (a background job
// reporting back, a new code channel). They start it through here, so the two
// don't import each other.
let runner: typeof RunTurn | undefined;

/** Called once by lib/agent as it loads. */
export function setTurnRunner(run: typeof RunTurn): void {
  runner = run;
}

export function runTurn(input: Parameters<typeof RunTurn>[0]): Promise<void> {
  if (!runner) {
    return Promise.reject(
      new Error('A turn was started before the agent loaded.')
    );
  }
  return runner(input);
}
