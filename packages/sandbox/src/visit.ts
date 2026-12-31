import { CommandExitError, Sandbox } from '@e2b/code-interpreter';
import { sandboxConfig as config } from './config';

const VISIT_TIMEOUT_MS = 10 * 60 * 1000;

export interface SandboxVisit {
  /** A link to one file that stops working after `seconds`. */
  fileLink: (input: { path: string; seconds: number }) => Promise<string>;
  run: (
    command: string
  ) => Promise<{ exitCode: number; stderr: string; stdout: string }>;
}

/**
 * Look into a sandbox that already exists, without creating one or changing
 * whose it is, and leave it paused if that is how it was found. Undefined when
 * it is gone. The caller holds the thread's sandbox lock.
 */
export async function visitSandbox<T>({
  apiKey,
  sandboxId,
  visit,
}: {
  apiKey: string;
  sandboxId: string;
  visit: (sandbox: SandboxVisit) => Promise<T>;
}): Promise<T | undefined> {
  const info = await Sandbox.getInfo(sandboxId, { apiKey }).catch(
    () => undefined
  );
  if (!info) {
    return;
  }
  const sandbox = await Sandbox.connect(sandboxId, {
    apiKey,
    timeoutMs: VISIT_TIMEOUT_MS,
  });
  try {
    return await visit({
      fileLink: ({ path, seconds }) =>
        sandbox.downloadUrl(path, { useSignatureExpiration: seconds }),
      run: async (command) => {
        try {
          return await sandbox.commands.run(command, {
            cwd: config.workdir,
            timeoutMs: VISIT_TIMEOUT_MS,
          });
        } catch (error) {
          if (error instanceof CommandExitError) {
            return error;
          }
          throw error;
        }
      },
    });
  } finally {
    if (info.state === 'paused') {
      await sandbox.pause().catch(() => undefined);
    }
  }
}
