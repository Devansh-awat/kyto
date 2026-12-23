import type { SandboxContext } from '@repo/ai';
import {
  getHostedApp,
  type HostedApp,
  listHostedApps,
  updateHostedApp,
} from '@repo/db/queries';
import { tool } from 'ai';
import { z } from 'zod';
import { env } from '@/env';
import {
  appHost,
  hostFolder,
  MAX_RUNNING,
  mayControl,
  RUN_DAYS,
  removeApp,
  renewApp,
  startApp,
  stopApp,
} from '@/lib/hosting';
import { packFolder } from '@/lib/hosting/bundle';
import { APP_PORT, readDeployment } from '@/lib/hosting/orchard';
import { errorMessage } from '@/lib/utils/error';

const LOG_LINES = 100;
const MAX_LOG_LINES = 1000;
const MAX_EDITORS = 10;
// One DNS label, and nothing kyto's own host may want.
const NAME = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
const RESERVED_NAMES = new Set(['www', 'api', 'mail', 'admin', 'kyto']);
const runtimeSchema = z.enum(['bun', 'node', 'python']);
const nameSchema = z.string().min(1).describe("The app's name.");
const userIdSchema = z.string().regex(/^[UW][A-Z0-9]+$/, 'a Slack user id');

interface HostingActor {
  getSandboxContext: () => SandboxContext;
  threadId: string;
  userId: string;
}

function describeApp(app: HostedApp) {
  return {
    address: app.web ? `https://${appHost(app.name)}` : undefined,
    description: app.description,
    disk: app.keepData ? '1 GB at /data' : undefined,
    name: app.name,
    people: [app.ownerId, ...app.editors],
    runtime: app.runtime,
    startCommand: app.startCommand,
    status:
      app.status === 'waiting'
        ? "waiting for the owner's approval"
        : app.status,
    until: app.expiresAt?.toISOString().slice(0, 10),
    variables: app.envNames,
  };
}

/** The app, if this person may control it. Throws what to tell them if not. */
async function controlled({
  name,
  userId,
}: {
  name: string;
  userId: string;
}): Promise<HostedApp> {
  const app = await getHostedApp({ name });
  if (!app) {
    throw new Error(
      `There is no hosted app called "${name}". listHostedApps shows this person's.`
    );
  }
  if (!mayControl({ app, userId })) {
    throw new Error(
      `Only <@${app.ownerId}> and the people they added can see into or control "${name}".`
    );
  }
  return app;
}

/** Runs `act` on an app this person controls, errors told to the model. */
const onApp =
  <Input extends { name: string }>({
    act,
    userId,
  }: {
    act: (given: { app: HostedApp; input: Input }) => Promise<object>;
    userId: string;
  }) =>
  async (input: Input): Promise<object> => {
    try {
      const app = await controlled({ name: input.name, userId });
      return { ...(await act({ app, input })), success: true };
    } catch (error) {
      return { error: errorMessage(error), success: false };
    }
  };

export function hostingTools({
  getSandboxContext,
  threadId,
  userId,
}: HostingActor) {
  return {
    hostApp: tool({
      description: `Keep a small program running around the clock on kyto's own hosting, after this conversation and your sandbox have ended: a chat bot, a watcher, a small web server. Anyone may ask; the bot owner approves each new app once, and it stops after ${RUN_DAYS} days unless renewed. Only for something that must stay UP: a page of plain files is deploySite, something that runs now and then is a reminder, and a long job is runBackgroundProcess.

It takes a folder from your sandbox that already works there (run it first). Each app gets 0.25 CPU, 512 MB and outgoing internet; ${MAX_RUNNING} run at once for everyone together. At every start its code is unpacked in /app and its package.json or requirements.txt installed. Files it writes are lost on a restart unless \`keepData\` gives it a disk at /data. Secrets go in a \`.env\` file in the folder: they become environment variables and are not stored with the code. A web app must listen on 0.0.0.0:$PORT (${APP_PORT}) and is public at https://<name>.${env.SITES_PUBLIC_HOST}.

With the name of an app this person controls, it puts the new code live straight away, no approval; variables you don't mention are kept. Then check hostedAppLogs before you say it works.`,
      inputSchema: z.object({
        description: z
          .string()
          .min(10)
          .max(400)
          .describe('What it does and for whom, for the owner to decide on.'),
        folder: z.string().min(1).describe('The folder in the sandbox.'),
        keepData: z
          .boolean()
          .default(false)
          .describe('Give it a 1 GB disk at /data (a database, saved state).'),
        name: z
          .string()
          .regex(NAME, 'lowercase letters, digits and dashes, 3 to 40')
          .refine((name) => !RESERVED_NAMES.has(name), 'that name is reserved'),
        runtime: runtimeSchema,
        startCommand: z
          .string()
          .min(1)
          .max(500)
          .describe('Run in /app, e.g. "python bot.py" or "node server.js".'),
        web: z
          .boolean()
          .default(false)
          .describe('It serves HTTP and needs a public address.'),
      }),
      execute: async ({ folder, ...request }) => {
        try {
          const bundle = await packFolder({
            context: getSandboxContext(),
            folder,
          });
          return {
            files: bundle.files.length,
            success: true,
            summary: await hostFolder({ ...request, bundle, threadId, userId }),
            variables: bundle.variables.map(({ key }) => key),
          };
        } catch (error) {
          return { error: errorMessage(error), success: false };
        }
      },
    }),
    hostedAppLogs: tool({
      description:
        'What a hosted app wrote (its last lines, or the last try of one that keeps crashing), its state and how often it restarted. Look here first when someone says their app is down.',
      inputSchema: z.object({
        lines: z.number().int().min(1).max(MAX_LOG_LINES).default(LOG_LINES),
        name: nameSchema,
      }),
      execute: onApp({
        act: async ({
          app,
          input,
        }: {
          app: HostedApp;
          input: { lines: number; name: string };
        }) =>
          app.deploymentId
            ? {
                ...(await readDeployment({
                  id: app.deploymentId,
                  lines: input.lines,
                })),
                app: describeApp(app),
              }
            : { app: describeApp(app), log: 'It has never run yet.' },
        userId,
      }),
    }),
    listHostedApps: tool({
      description: `The apps this person can control (with addresses, people, days left), and how many of the ${MAX_RUNNING} places are in use.`,
      inputSchema: z.object({}),
      execute: async () => {
        const apps = await listHostedApps();
        return {
          apps: apps
            .filter((app) => mayControl({ app, userId }))
            .map(describeApp),
          placesTaken: `${apps.filter(({ status }) => status === 'running').length} of ${MAX_RUNNING}`,
        };
      },
    }),
    removeHostedApp: tool({
      description:
        'Delete a hosted app for good: its code, its address and everything on its disk. To pause one, use stopHostedApp. Only when the person asked for it to be deleted.',
      inputSchema: z.object({ name: nameSchema }),
      execute: onApp({
        act: async ({ app }) => {
          if (![app.ownerId, env.OWNER_USER_ID].includes(userId)) {
            throw new Error(`Only <@${app.ownerId}> can delete ${app.name}.`);
          }
          await removeApp(app);
          return { summary: `Deleted ${app.name}.` };
        },
        userId,
      }),
    }),
    setHostedAppPeople: tool({
      description:
        "Set who else may control a hosted app (update, stop, start, read its logs), as the full list. Only the app's owner can.",
      inputSchema: z.object({
        name: nameSchema,
        people: z.array(userIdSchema).max(MAX_EDITORS),
      }),
      execute: onApp({
        act: async ({
          app,
          input,
        }: {
          app: HostedApp;
          input: { name: string; people: string[] };
        }) => {
          if (![app.ownerId, env.OWNER_USER_ID].includes(userId)) {
            throw new Error(
              `Only <@${app.ownerId}> can change who controls ${app.name}.`
            );
          }
          const editors = [...new Set(input.people)].filter(
            (id) => id !== app.ownerId
          );
          await updateHostedApp({ editors, id: app.id });
          return { people: [app.ownerId, ...editors] };
        },
        userId,
      }),
    }),
    startHostedApp: tool({
      description: `Start a stopped app, or give a running one another ${RUN_DAYS} days (pass \`restart\` to restart it as well).`,
      inputSchema: z.object({
        name: nameSchema,
        restart: z.boolean().default(false),
      }),
      execute: onApp({
        act: async ({
          app,
          input,
        }: {
          app: HostedApp;
          input: { name: string; restart: boolean };
        }) => {
          if (app.status === 'waiting') {
            throw new Error(
              `${app.name} is still waiting for the owner's approval.`
            );
          }
          if (app.status === 'running' && !input.restart) {
            const until = await renewApp(app);
            return { until: until.toISOString().slice(0, 10) };
          }
          return { summary: await startApp(app) };
        },
        userId,
      }),
    }),
    stopHostedApp: tool({
      description:
        'Stop a hosted app. Its code and disk are kept for 30 days, and startHostedApp brings it back.',
      inputSchema: z.object({ name: nameSchema }),
      execute: onApp({
        act: async ({ app }) => {
          await stopApp(app);
          return { summary: `Stopped ${app.name}.` };
        },
        userId,
      }),
    }),
  };
}
