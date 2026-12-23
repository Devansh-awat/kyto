import { randomBytes } from 'node:crypto';
import {
  createHostedApp,
  deleteHostedApp,
  getHostedApp,
  type HostedApp,
  listHostedApps,
  updateHostedApp,
} from '@repo/db/queries';
import { z } from 'zod';
import { env } from '@/env';
import { mrkdwn, plainText } from '@/harness/views';
import { requestApproval } from '@/lib/approvals/request';
import { decryptSecret, encryptSecret } from '@/lib/byok/crypto';
import { bot } from '@/lib/chat';
import logger from '@/lib/logger';
import { errorMessage, toLogError } from '@/lib/utils/error';
import {
  type Bundle,
  codeUrl,
  deleteBundle,
  listFiles,
  saveBundle,
} from './bundle';
import {
  APP_PORT,
  createDeployment,
  deleteDeployment,
  type EnvVar,
  hostingEnabled,
  setVariables,
  switchDeployment,
  tokenWorks,
} from './orchard';
import { bootCommand, isRuntime, RUNTIMES, type RuntimeName } from './runtimes';

// Programs kyto keeps running for people, on the owner's own server (owner's
// call 2026-12-23): anyone may ask, the owner approves each app once, only the
// person who asked and the people they add can control it, and it stops after a
// week unless one of them renews it.

/** Four at 0.25 CPU and 512 MB each is the project's whole 1 CPU / 2 GB. */
export const MAX_RUNNING = 4;
const MAX_PER_PERSON = 2;
export const RENEW_ACTION = 'hosted_app_renew';
const DAY_MS = 24 * 60 * 60 * 1000;
export const RUN_DAYS = 7;
const KEEP_STOPPED_DAYS = 30;
const CHECK_EVERY_MS = 60 * 60 * 1000;
const variablesSchema = z.array(
  z.object({ key: z.string(), value: z.string() })
);

const hostApprovalSchema = z.object({
  appId: z.number().int(),
  bundleHash: z.string(),
});

const nextExpiry = () => new Date(Date.now() + RUN_DAYS * DAY_MS);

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
  const next = running
    .flatMap(({ expiresAt }) => expiresAt ?? [])
    .sort((a, b) => a.getTime() - b.getTime())[0];
  return `All ${MAX_RUNNING} places are taken (${running.map(({ name }) => name).join(', ')}).${next ? ` The next one frees up on ${next.toISOString().slice(0, 10)} unless it is renewed.` : ''}`;
}

/** Puts an approved or stopped app to work, with a fresh week. */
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
  const expiresAt = nextExpiry();
  await updateHostedApp({
    expiresAt,
    id: app.id,
    status: 'running',
    warnedAt: null,
  });
  logger.info({ app: app.name }, '[hosting] started');
  return `${app.name} is starting${app.web ? ` at https://${appHost(app.name)}` : ''}. It runs until ${expiresAt.toISOString().slice(0, 10)} unless it is renewed.`;
}

export async function renewApp(app: HostedApp): Promise<Date> {
  const expiresAt = nextExpiry();
  await updateHostedApp({ expiresAt, id: app.id, warnedAt: null });
  return expiresAt;
}

export async function stopApp(app: HostedApp): Promise<void> {
  if (app.deploymentId) {
    await switchDeployment({ id: app.deploymentId, to: 'stop' });
  }
  await updateHostedApp({ expiresAt: null, id: app.id, status: 'stopped' });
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

/** A new version of an app that was approved: live at once, same week. */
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
        `This person already has ${mine.length} apps (${mine.map((app) => app.name).join(', ')}), which is the limit. One has to be removed first.`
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
  if (!app || app.status !== 'waiting' || app.bundleHash !== bundleHash) {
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

async function tell({
  app,
  renew,
  text,
}: {
  app: HostedApp;
  renew: boolean;
  text: string;
}): Promise<void> {
  for (const userId of [app.ownerId, ...app.editors]) {
    try {
      const dm = await bot.openDM(userId);
      await dm.post({
        blocks: [
          { text: mrkdwn(text), type: 'section' },
          ...(renew
            ? [
                {
                  elements: [
                    {
                      action_id: RENEW_ACTION,
                      style: 'primary',
                      text: plainText(`Keep it ${RUN_DAYS} more days`),
                      type: 'button',
                      value: String(app.id),
                    },
                  ],
                  type: 'actions',
                },
              ]
            : []),
        ],
        fallbackText: text,
      });
    } catch (error) {
      logger.warn(
        { ...toLogError(error), app: app.name },
        '[hosting] could not DM about an app'
      );
    }
  }
}

/** What is due for one app at `now`. */
export function dueAction({
  app,
  now,
}: {
  app: Pick<HostedApp, 'expiresAt' | 'status' | 'updatedAt' | 'warnedAt'>;
  now: number;
}): 'remove' | 'stop' | 'warn' | undefined {
  if (app.status === 'stopped') {
    return now - app.updatedAt.getTime() > KEEP_STOPPED_DAYS * DAY_MS
      ? 'remove'
      : undefined;
  }
  if (app.status !== 'running' || !app.expiresAt) {
    return;
  }
  const left = app.expiresAt.getTime() - now;
  if (left <= 0) {
    return 'stop';
  }
  return left < DAY_MS && !app.warnedAt ? 'warn' : undefined;
}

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
      'Orchard doesn\'t accept my hosting token any more (they last 90 days at most), so I can\'t update, stop or start the apps I host. Sign in to Orchard with my account, make a new token for the "Kyto hosts stuff" project with the `deploy` scope, and put it in `HOSTING_ORCHARD_TOKEN`.',
  });
}

async function checkApps(): Promise<void> {
  await checkToken();
  for (const app of await listHostedApps()) {
    const due = dueAction({ app, now: Date.now() });
    try {
      if (due === 'warn') {
        await updateHostedApp({ id: app.id, warnedAt: new Date() });
        await tell({
          app,
          renew: true,
          text: `*${app.name}*, the app i run for you, stops within a day. press the button if you still need it.`,
        });
      } else if (due === 'stop') {
        await stopApp(app);
        await tell({
          app,
          renew: false,
          text: `i stopped *${app.name}* because its ${RUN_DAYS} days were up. ask me to start it again if you need it; otherwise it's deleted in ${KEEP_STOPPED_DAYS} days${app.keepData ? ', its data too' : ''}.`,
        });
      } else if (due === 'remove') {
        await removeApp(app);
      }
    } catch (error) {
      logger.warn(
        { app: app.name, due, err: errorMessage(error) },
        '[hosting] could not do what was due'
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
