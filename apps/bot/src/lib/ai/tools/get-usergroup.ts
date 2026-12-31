import { tool } from 'ai';
import { z } from 'zod';
import { bot, slack } from '@/lib/chat';
import { errorMessage } from '@/lib/utils/error';

const MAX_MEMBERS = 200;
const LIST_TTL_MS = 10 * 60 * 1000;
const NEAR_MATCHES = 10;
const GROUP_ID = /\b(?<groupId>S[A-Z0-9]{8,})\b/u;

const groupSchema = z.looseObject({
  description: z.string().optional(),
  handle: z.string().optional(),
  id: z.string(),
  name: z.string().optional(),
  user_count: z.union([z.number(), z.string()]).optional(),
});
type Usergroup = z.infer<typeof groupSchema>;

let known: { at: number; groups: Usergroup[] } | undefined;

async function usergroups(): Promise<Usergroup[]> {
  if (known && Date.now() - known.at < LIST_TTL_MS) {
    return known.groups;
  }
  const { usergroups: listed } = await slack.webClient.usergroups.list({
    include_count: true,
  });
  const groups = z.array(groupSchema).parse(listed ?? []);
  known = { at: Date.now(), groups };
  return groups;
}

const plain = (text: string | undefined): string =>
  (text ?? '').toLowerCase().replace(/^@/u, '').trim();

/** A Slack user group (a ping group like @fraud-squad) and who is in it (#422). */
export function getUsergroupTool() {
  return tool({
    description:
      'Look up a Slack user group (a ping group like @fraud-squad, written <!subteam^S…> in a message): what it is for and who is in it, with their names. Takes the handle, the name, the id, or the mention as it appears in the message. A user group is not a channel: its members are the people that ping notifies.',
    inputSchema: z.object({
      group: z
        .string()
        .min(2)
        .max(100)
        .describe('Its handle, name, S… id, or <!subteam^S…> mention.'),
    }),
    execute: async ({ group }) => {
      try {
        const groups = await usergroups();
        const id = GROUP_ID.exec(group)?.[1];
        const wanted = plain(group);
        const found =
          groups.find((candidate) => candidate.id === id) ??
          groups.find(({ handle }) => plain(handle) === wanted) ??
          groups.find(({ name }) => plain(name) === wanted);
        if (!found) {
          const near = groups
            .filter(
              ({ handle, name }) =>
                plain(handle).includes(wanted) || plain(name).includes(wanted)
            )
            .slice(0, NEAR_MATCHES)
            .map(({ handle, name }) => `@${handle} (${name})`);
          return {
            error: `No user group ${group} among the ${groups.length} here.${near.length > 0 ? ` Close: ${near.join(', ')}.` : ''}`,
            success: false,
          };
        }
        const { users } = await slack.webClient.usergroups.users.list({
          usergroup: found.id,
        });
        const ids = users ?? [];
        const members = await Promise.all(
          ids.slice(0, MAX_MEMBERS).map(async (userId) => {
            const author = await bot.getUser(userId);
            return {
              displayName: author.userName,
              id: userId,
              realName: author.fullName,
              ...(author.title ? { title: author.title } : {}),
            };
          })
        );
        return {
          description: found.description,
          handle: found.handle,
          id: found.id,
          memberCount: ids.length,
          members,
          name: found.name,
          success: true,
          summary: `@${found.handle} (${found.name}) has ${ids.length} member${ids.length === 1 ? '' : 's'}${ids.length > members.length ? `; the first ${members.length} are listed` : ''}. Writing its mention pings all of them: name it without the mention unless a ping was asked for.`,
        };
      } catch (error) {
        return {
          error: `Couldn't read user groups: ${errorMessage(error)}`,
          success: false,
        };
      }
    },
  });
}
