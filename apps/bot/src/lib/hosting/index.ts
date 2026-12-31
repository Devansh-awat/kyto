import { randomBytes } from 'node:crypto';
import type { HostedApp } from '@repo/db/queries';
import {
  createHostedApp,
  deleteHostedApp,
  getHostedApp,
  listHostedApps,
  updateHostedApp,
} from '@repo/db/queries';
import { z } from 'zod';
import { env } from '@/env';
import { requestApproval } from '@/lib/approvals/request';
import { decryptSecret, encryptSecret } from '@/lib/byok/crypto';
import { bot } from '@/lib/chat';
import logger from '@/lib/logger';
import { errorMessage, toLogError } from '@/lib/utils/error';
import type { Bundle } from './bundle';
import { codeUrl, deleteBundle, listFiles, saveBundle } from './bundle';
import type { EnvVar } from './orchard';
import {
  APP_PORT,
  createDeployment,
  deleteDeployment,
  hostingEnabled,
  setVariables,
  switchDeployment,
  tokenWorks,
} from './orchard';
import type { RuntimeName } from './runtimes';
import { bootCommand, isRuntime, RUNTIMES } from './runtimes';

// Programs kyto keeps running for people, on the owner's own server (owner's
// call 2026-12-23): anyone may ask, the owner approves each app once, only the
// person who asked and the people they add can control it, and it runs until
// one of them stops it (no time limit: owner's call 2026-12-24).

/** Four at 0.25 CPU and 512 MB each is the project's whole 1 CPU / 2 GB. */
export const MAX_RUNNING = 4;
const MAX_PER_PERSON = 2;
const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_STOPPED_DAYS = 30;
const CHECK_EVERY_MS = 60 * 60 * 1000;
const variablesSchema = z.array(
  z.object({ key: z.string(), value: z.string() })
);

const hostApprovalSchema = z.object({
  appId: z.number().int(),
  bundleHash: z.string(),
});

export const appHost = (name: string) => `${name}.${env.SITES_PUBLIC_HOST}`;

export const mayControl = ({
  app,
  userId,
}: {
  app: HostedApp;
  userId: string;
}): boolean =>
  userId === app.ownerId ||
  app.editors.includes(userId) ||
  (Boolean(env.OWNER_USER_ID) && userId === env.OWNER_USER_ID);

function kytoVariables(app: HostedApp): EnvVar[] {
  return [
    {
      key: 'APP_CODE_URL',
      value: codeUrl({ host: env.SITES_PUBLIC_HOST, key: app.bundleKey }),
    },
    { key: 'APP_START', value: app.startCommand },
    // Changes with the code, which is what makes Orchard restart the app.
    { key: 'APP_VERSION', value: app.bundleHash },
    { key: 'PORT', value: String(APP_PORT) },
    { key: 'PYTHONUNBUFFERED', value: '1' },
  ];
}

const seal = (variables: EnvVar[]) =>
  variables.length > 0 ? encryptSecret(JSON.stringify(variables)) : null;

const unseal = (app: HostedApp): EnvVar[] =>
  app.envCiphertext
    ? variablesSchema.parse(JSON.parse(decryptSecret(app.envCiphertext)))
    : [];

/** Why one more app can't run now, or undefined. */
async function noRoom(app: Pick<HostedApp, 'id'>): Promise<string | undefined> {
  const running = (await listHostedApps()).filter(
    ({ id, status }) => status === 'running' && id !== app.id
  );
  if (running.length < MAX_RUNNING) {
    return;
  }
  return `All ${MAX_RUNNING} places are taken: ${running.map(({ name, ownerId }) => `${name} (<@${ownerId}>)`).join(', ')}. One of them has to be stopped first.`;
}

/** Puts an approved or stopped app to work, or restarts a running one. */
export async function startApp(app: HostedApp): Promise<string> {
  const full = await noRoom(app);
  if (full) {
    throw new Error(full);
  }
  if (app.deploymentId) {
    await switchDeployment({
      id: app.deploymentId,
      to: app.status === 'running' ? 'restart' : 'start',
    });
  } else {
    if (!isRuntime(app.runtime)) {
      throw new Error(`Unknown runtime "${app.runtime}".`);
    }
    const id = await createDeployment({
      env: [
        ...unseal(app).map((entry) => ({ ...entry, secret: true })),
        ...kytoVariables(app),
      ],
      image: RUNTIMES[app.runtime].image,
      keepData: app.keepData,
      name: app.name,
      startCommand: bootCommand(app.runtime),
      ...(app.web ? { host: appHost(app.name) } : {}),
    });
    await updateHostedApp({
      deploymentId: id,
      envCiphertext: null,
      id: app.id,
    });
  }
  await updateHostedApp({ id: app.id, status: 'running' });
  logger.info({ app: app.name }, '[hosting] started');
  return `${app.name} is starting${app.web ? ` at https://${appHost(app.name)}` : ''}. It runs until somebody stops it.`;
}

export async function stopApp(app: HostedApp): Promise<void> {
  if (app.deploymentId) {
    await switchDeployment({ id: app.deploymentId, to: 'stop' });
  }
  await updateHostedApp({ id: app.id, status: 'stopped' });
  logger.info({ app: app.name }, '[hosting] stopped');
}

/** Everything of it, its /data included. */
export async function removeApp(app: HostedApp): Promise<void> {
  if (app.deploymentId) {
    await deleteDeployment(app.deploymentId);
  }
  await deleteBundle(app.id);
  await deleteHostedApp(app.id);
  logger.info({ app: app.name }, '[hosting] removed');
}

export interface AppRequest {
  bundle: Bundle;
  description: string;
  keepData: boolean;
  name: string;
  runtime: RuntimeName;
  startCommand: string;
  threadId: string;
  userId: string;
  web: boolean;
}

/** A new version of an app that was approved: live at once. */
async function updateApp({
  app,
  request: { bundle, startCommand },
}: {
  app: HostedApp;
  request: AppRequest;
}): Promise<string> {
  await saveBundle({ bytes: bundle.bytes, id: app.id });
  const names = [
    ...new Set([...app.envNames, ...bundle.variables.map(({ key }) => key)]),
  ];
  const updated = await updateHostedApp({
    bundleHash: bundle.hash,
    envNames: names,
    id: app.id,
    startCommand,
  });
  if (!app.deploymentId) {
    // Approved, but it never got to run: the variables are still here.
    const kept = new Map(unseal(app).map((entry) => [entry.key, entry]));
    for (const entry of bundle.variables) {
      kept.set(entry.key, entry);
    }
    await updateHostedApp({
      envCiphertext: seal([...kept.values()]),
      id: app.id,
    });
  } else if (updated) {
    const given = new Map(bundle.variables.map((entry) => [entry.key, entry]));
    await setVariables({
      id: app.deploymentId,
      variables: [
        ...names.map((key) => {
          const entry = given.get(key);
          return entry ? { ...entry, secret: true } : { key };
        }),
        ...kytoVariables(updated),
      ],
    });
  }
  return app.status === 'running'
    ? `Updated ${app.name}; it is restarting with the new code.`
    : `Updated ${app.name}. It is stopped: startHostedApp runs it.`;
}

/**
 * Hosts a folder under a name, or gives an app the person controls new code.
 * A new app waits for the bot owner's yes unless they asked for it themselves.
 */
export async function hostFolder(request: AppRequest): Promise<string> {
  const { bundle, name, threadId, userId } = request;
  const existing = await getHostedApp({ name });
  if (existing && !mayControl({ app: existing, userId })) {
    throw new Error(
      `"${name}" is somebody else's app. Pick another name, or ask <@${existing.ownerId}> to add this person to it.`
    );
  }
  if (existing && existing.status !== 'waiting') {
    if (
      existing.runtime !== request.runtime ||
      existing.web !== request.web ||
      existing.keepData !== request.keepData
    ) {
      throw new Error(
        `${name} was approved as ${existing.runtime}${existing.web ? ', with a web address' : ''}${existing.keepData ? ', with a disk' : ''}. To change that, host it under a new name or remove it first.`
      );
    }
    return await updateApp({ app: existing, request });
  }
  const isBotOwner = userId === env.OWNER_USER_ID;
  if (!(existing || isBotOwner)) {
    const mine = (await listHostedApps()).filter(
      ({ ownerId }) => ownerId === userId
    );
    if (mine.length >= MAX_PER_PERSON) {
      throw new Error(
        `This person already has ${mine.length} apps (${mine.map((owned) => owned.name).join(', ')}), which is the limit. One has to be removed first.`
      );
    }
  }
  const details = {
    bundleHash: bundle.hash,
    description: request.description,
    envCiphertext: seal(bundle.variables),
    envNames: bundle.variables.map(({ key }) => key),
    keepData: request.keepData,
    runtime: request.runtime,
    startCommand: request.startCommand,
    threadId,
    web: request.web,
  };
  const app = existing
    ? await updateHostedApp({ id: existing.id, ...details })
    : await createHostedApp({
        ...details,
        bundleKey: randomBytes(32).toString('hex'),
        name,
        ownerId: userId,
      });
  if (!app) {
    throw new Error(`The name "${name}" was taken just now. Pick another.`);
  }
  await saveBundle({ bytes: bundle.bytes, id: app.id });
  if (isBotOwner) {
    return await startApp(app);
  }
  const { message } = await requestApproval({
    detail: `${app.description}\n\nruns: ${app.runtime}, \`${app.startCommand}\`\nfiles: ${listFiles(bundle.files)}\nsecrets and settings: ${app.envNames.join(', ') || 'none'}\ndisk: ${app.keepData ? '1 GB at /data' : 'none'}`,
    kind: 'host',
    payload: { appId: app.id, bundleHash: app.bundleHash },
    requestedBy: userId,
    summary: `keep an app called *${name}* running on your server${app.web ? ` at https://${appHost(name)}` : ''}`,
    threadId,
  });
  return message;
}

/** The bot owner said yes to exactly the version they were shown. */
export async function startApprovedApp(
  payload: unknown
): Promise<{ detail: string; ok: boolean }> {
  const { appId, bundleHash } = hostApprovalSchema.parse(payload);
  const app = await getHostedApp({ id: appId });
  if (app?.status !== 'waiting' || app.bundleHash !== bundleHash) {
    return {
      detail:
        'The app was removed or changed since this was asked, so it was not started.',
      ok: false,
    };
  }
  try {
    return { detail: await startApp(app), ok: true };
  } catch (error) {
    // The yes stands: whoever controls it can try again without asking twice.
    await updateHostedApp({ id: app.id, status: 'stopped' });
    return {
      detail: `${errorMessage(error)} It stays approved: ask me to start ${app.name} later.`,
      ok: false,
    };
  }
}

/** A stopped app is deleted, disk and all, once nobody has wanted it back. */
export const isAbandoned = ({
  app,
  now,
}: {
  app: Pick<HostedApp, 'status' | 'updatedAt'>;
  now: number;
}): boolean =>
  app.status === 'stopped' &&
  now - app.updatedAt.getTime() > KEEP_STOPPED_DAYS * DAY_MS;

let tokenReportedAt = 0;

/** Orchard ends every token after 90 days at most, and only he can renew it. */
async function checkToken(): Promise<void> {
  if (
    !env.OWNER_USER_ID ||
    Date.now() - tokenReportedAt < DAY_MS ||
    (await tokenWorks())
  ) {
    return;
  }
  tokenReportedAt = Date.now();
  const dm = await bot.openDM(env.OWNER_USER_ID);
  await dm.post({
    markdown:
      'Orchard doesn\'t accept my hosting token any more (they last 90 days at most), so I can\'t update, stop or start the apps I host. Sign in to Orchard as `kyto@agentmail.to` (the code comes to that inbox, in its spam folder), make a new token for the "Kyto hosts stuff" project with the `deploy` scope, and put it in `HOSTING_ORCHARD_TOKEN`.',
  });
}

async function checkApps(): Promise<void> {
  await checkToken();
  for (const app of await listHostedApps()) {
    if (!isAbandoned({ app, now: Date.now() })) {
      continue;
    }
    try {
      // biome-ignore lint/performance/noAwaitInLoops: background clean-up; no hurry, and Orchard deletes one at a time.
      await removeApp(app);
    } catch (error) {
      logger.warn(
        { app: app.name, err: errorMessage(error) },
        '[hosting] could not delete an app stopped long ago'
      );
    }
  }
}

export function startHosting(): void {
  if (!hostingEnabled()) {
    return;
  }
  const check = () =>
    checkApps().catch((error: unknown) => {
      logger.warn(toLogError(error), '[hosting] check failed');
    });
  setInterval(check, CHECK_EVERY_MS).unref();
  check();
}
