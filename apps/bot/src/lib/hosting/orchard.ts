import { z } from 'zod';
import { env } from '@/env';

// kyto's own account on the owner's Orchard: a member of one project and
// nothing else, so the worst this token can do is break the apps in it. The
// cluster puts gVisor, the 1 CPU / 2 GB total and the 1 GB disks on that
// project whatever is asked for here (tooling/host/hosting.yaml).

const TIMEOUT_MS = 60_000;
const NOT_FOUND = 404;
const UNAUTHORIZED = 401;
const CPU_MILLI = 250;
const MEMORY_BYTES = 512 * 1024 * 1024;
/** Where an app that serves HTTP must listen, given to it as $PORT. */
export const APP_PORT = 8080;

export interface EnvVar {
  key: string;
  /** Kept write-only by Orchard: nobody reads it back. */
  secret?: boolean;
  /** Left out: Orchard keeps the value it has. */
  value?: string;
}

const deploymentSchema = z.object({ id: z.string(), namespace: z.string() });
const podsSchema = z.array(
  z.object({
    name: z.string(),
    restartCount: z.number().default(0),
    status: z.string().nullish(),
  })
);
const logsSchema = z.object({ logs: z.string() });

export const hostingEnabled = () =>
  Boolean(env.HOSTING_ORCHARD_TOKEN && env.HOSTING_ORCHARD_PROJECT);

class OrchardError extends Error {
  readonly status: number;
  constructor({ message, status }: { message: string; status: number }) {
    super(message);
    this.status = status;
  }
}

async function call({
  body,
  method = 'GET',
  path,
}: {
  body?: unknown;
  method?: string;
  path: string;
}): Promise<unknown> {
  const response = await fetch(`${env.HOSTING_ORCHARD_URL}${path}`, {
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      authorization: `Bearer ${env.HOSTING_ORCHARD_TOKEN}`,
      'content-type': 'application/json',
    },
    method,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new OrchardError({
      message: `Orchard answered ${response.status}: ${text.slice(0, 300)}`,
      status: response.status,
    });
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** False only when Orchard says so: an outage is not an expired token. */
export async function tokenWorks(): Promise<boolean> {
  try {
    await call({ path: `/projects/${env.HOSTING_ORCHARD_PROJECT}` });
    return true;
  } catch (error) {
    return !(error instanceof OrchardError && error.status === UNAUTHORIZED);
  }
}

/** Makes the app and starts it. Returns its id on Orchard. */
export async function createDeployment({
  env: variables,
  host,
  image,
  keepData,
  name,
  startCommand,
}: {
  env: EnvVar[];
  /** Its public address; nothing is reachable from outside without one. */
  host?: string;
  image: string;
  keepData: boolean;
  name: string;
  startCommand: string;
}): Promise<string> {
  const { id } = deploymentSchema.parse(
    await call({
      body: {
        autoUrl: false,
        cpuRequestMilli: CPU_MILLI,
        env: variables,
        image,
        memoryRequestBytes: MEMORY_BYTES,
        name,
        port: APP_PORT,
        startCommand,
        ...(keepData
          ? {
              volumes: [
                {
                  mountPath: '/data',
                  name: 'data',
                  // The disk's name in the whole project, so not just "data".
                  pvcName: `${name}-data`,
                  storageSize: '1Gi',
                  type: 'pvc',
                },
              ],
            }
          : {}),
      },
      method: 'POST',
      path: `/projects/${env.HOSTING_ORCHARD_PROJECT}/deployments`,
    })
  );
  try {
    // Never two copies at once: a chat bot would answer everything twice.
    await call({
      body: { strategy: 'recreate' },
      method: 'PATCH',
      path: `/deployments/${id}/strategy`,
    });
    if (host) {
      await call({
        body: { host, path: '/', servicePort: APP_PORT, tlsEnabled: true },
        method: 'POST',
        path: `/deployments/${id}/ingresses`,
      });
    }
  } catch (error) {
    // Half an app would keep running with nobody able to see it.
    await deleteDeployment(id).catch(() => undefined);
    throw error;
  }
  return id;
}

/** Any change here restarts a running app. */
export async function setVariables({
  id,
  variables,
}: {
  id: string;
  variables: EnvVar[];
}): Promise<void> {
  await call({
    body: { env: variables },
    method: 'PUT',
    path: `/deployments/${id}/env`,
  });
}

export async function switchDeployment({
  id,
  to,
}: {
  id: string;
  to: 'restart' | 'start' | 'stop';
}): Promise<void> {
  await call({ body: {}, method: 'POST', path: `/deployments/${id}/${to}` });
}

/** Gone already counts as deleted. */
export async function deleteDeployment(id: string): Promise<void> {
  await call({ method: 'DELETE', path: `/deployments/${id}` }).catch(
    (error: unknown) => {
      if (!(error instanceof OrchardError && error.status === NOT_FOUND)) {
        throw error;
      }
    }
  );
}

/** What its copies are doing now, and the last lines they wrote. */
export async function readDeployment({
  id,
  lines,
}: {
  id: string;
  lines: number;
}): Promise<{ log: string; restarts: number; state: string }> {
  const [{ namespace }, pods] = await Promise.all([
    call({ path: `/deployments/${id}` }).then((found) =>
      deploymentSchema.parse(found)
    ),
    call({ path: `/deployments/${id}/pods?live=1` }).then((found) =>
      podsSchema.parse(found)
    ),
  ]);
  const newest = pods.at(-1);
  if (!newest) {
    return { log: '', restarts: 0, state: 'not running' };
  }
  const logOf = async (name: string, previous: boolean) => {
    const query = new URLSearchParams({
      namespace,
      previous: String(previous),
      tailLines: String(lines),
    });
    return logsSchema.parse(await call({ path: `/pods/${name}/logs?${query}` }))
      .logs;
  };
  const now = await logOf(newest.name, false).catch(() => '');
  // A crash loop has nothing to say yet in its newest try: the last one does.
  const log = now.trim() ? now : await logOf(newest.name, true).catch(() => '');
  return {
    log,
    restarts: newest.restartCount,
    state: newest.status ?? 'unknown',
  };
}
