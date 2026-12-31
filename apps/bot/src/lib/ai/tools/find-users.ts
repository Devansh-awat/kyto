import { tool } from 'ai';
import { z } from 'zod';
import { slack } from '@/lib/chat';
import { searchFlaronUsers } from '@/lib/flaron';
import { errorMessage } from '@/lib/utils/error';

const MAX_HITS = 10;

const plain = (name: string | undefined): string =>
  (name ?? '').toLowerCase().replace(/^@/u, '').trim();

/**
 * People by name. kyto had only a lookup by id, so "what does twa think" went
 * through message searches for a name that also matches everyone else's, and
 * sometimes settled on the wrong person (#344).
 */
export function findUsersTool() {
  return tool({
    description:
      'Find people in this Slack by name: handle, display name or real name, whole or part. Returns up to 10 with their ids, exact matches first. Use it whenever someone is named without an @mention or id, before getUser, `from:<@ID>` searches or a DM. If `ambiguous`, several people really have that name: say who you found and ask, or tell from the conversation, never just take the first.',
    inputSchema: z.object({
      name: z
        .string()
        .min(2)
        .max(80)
        .describe('The name as written, without the @.'),
    }),
    execute: async ({ name }) => {
      const wanted = plain(name);
      let from = 'the workspace directory';
      let people: Awaited<ReturnType<typeof searchFlaronUsers>>;
      try {
        people = await searchFlaronUsers(wanted);
      } catch (error) {
        // The directory is someone else's server. What kyto has already looked
        // up is a small part of the workspace, so it says so.
        people = slack.knownUsers(wanted);
        from = `only the people kyto has come across lately (the directory is down: ${errorMessage(error)})`;
      }
      const exact = people.filter((person) =>
        [person.userName, person.displayName, person.realName].some(
          (known) => plain(known) === wanted
        )
      );
      const users = [
        ...exact,
        ...people.filter((person) => !exact.includes(person)),
      ].slice(0, MAX_HITS);
      return {
        ambiguous: exact.length > 1 || (exact.length === 0 && users.length > 1),
        summary:
          users.length === 0
            ? `Nobody called "${name}" in ${from}. The name may be spelled differently; someone who wrote in this conversation is easier to find in its history.`
            : `${people.length > users.length ? `${users.length} of ${people.length}` : users.length} match${users.length === 1 ? '' : 'es'} for "${name}" in ${from}, ${exact.length} exact.`,
        users,
      };
    },
  });
}
