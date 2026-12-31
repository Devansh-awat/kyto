import { z } from 'zod';
import { bot, slack } from '@/lib/chat';
import type { UserProfile } from '@/types/names';

const profileFieldsSchema = z.record(
  z.string(),
  z.looseObject({
    label: z.string().optional(),
    value: z.string().optional(),
  })
);

export async function resolveUserProfile(
  userId: string
): Promise<UserProfile | undefined> {
  // v2: profiles cached before the avatar was kept have none.
  const key = `slack:user-profile:v2:${userId}`;
  const [user, cached] = await Promise.all([
    bot.getUser(userId),
    bot.getState().get<UserProfile>(key),
  ]);

  let profile = cached;
  if (!profile) {
    try {
      const { profile: raw } = await slack.webClient.users.profile.get({
        include_labels: true,
        user: userId,
      });
      if (!(raw || user)) {
        return;
      }
      const fields = profileFieldsSchema.parse(raw?.fields ?? {});
      profile = {
        avatarUrl:
          raw?.image_original ||
          raw?.image_1024 ||
          raw?.image_512 ||
          raw?.image_192 ||
          undefined,
        displayName: raw?.display_name || undefined,
        fields: Object.values(fields).flatMap((field) =>
          field.value && field.label
            ? [{ label: field.label, value: field.value }]
            : []
        ),
        pronouns: raw?.pronouns || undefined,
        realName: raw?.real_name || undefined,
        status: raw?.status_text || undefined,
        title: raw?.title || undefined,
      };
      await bot
        .getState()
        .set(key, profile, 86_400_000)
        .catch(() => undefined);
    } catch {
      if (!user) {
        return;
      }
      profile = {};
    }
  }

  return {
    ...profile,
    displayName: user?.userName ?? profile.displayName,
    realName: user?.fullName ?? profile.realName,
  };
}

/**
 * A human label for a Slack user id — real name, else display name, else the
 * raw id. For surfaces (the dashboard) that would otherwise show a bare `U…`.
 */
async function resolveUserName(userId: string): Promise<string> {
  const profile = await resolveUserProfile(userId).catch(() => undefined);
  return profile?.realName || profile?.displayName || userId;
}

/** Resolve many user ids to labels at once, as a `{ id → label }` map. */
export async function resolveUserNames(
  userIds: string[]
): Promise<Map<string, string>> {
  const unique = [...new Set(userIds)];
  const entries = await Promise.all(
    unique.map(async (id) => [id, await resolveUserName(id)] as const)
  );
  return new Map(entries);
}

export type ChannelKind = 'dm' | 'group_dm' | 'private' | 'public';

/** The conversation's name and kind, cached for a day (kind never changes). */
export async function resolveChannel(
  channelId: string
): Promise<{ kind?: ChannelKind; name?: string }> {
  const state = bot.getState();
  const cached = await state.get<{
    id?: string;
    kind?: ChannelKind;
    name?: string;
  }>(`slack:channel:${channelId}`);
  // Entries cached before `kind` or their channel id existed are read again
  // once. In particular, never render a cached name against a different id.
  if (cached?.kind && cached.id === channelId) {
    return cached;
  }
  try {
    const info = await slack.webClient.conversations.info({
      channel: channelId,
    });
    const conversation = info.channel;
    if (!conversation) {
      return {};
    }
    let kind: ChannelKind = 'public';
    if (conversation.is_im) {
      kind = 'dm';
    } else if (conversation.is_mpim) {
      kind = 'group_dm';
    } else if (conversation.is_private) {
      kind = 'private';
    }
    const resolved = { id: channelId, kind, name: conversation.name };
    await state
      .set(`slack:channel:${channelId}`, resolved, 86_400_000)
      .catch(() => undefined);
    return resolved;
  } catch {
    return {};
  }
}

export async function resolveWorkspaceName(): Promise<string | undefined> {
  const state = bot.getState();
  const cached = await state.get<{ name?: string }>('slack:workspace');
  if (cached?.name) {
    return cached.name;
  }
  try {
    const info = await slack.webClient.team.info();
    const name = info.team?.name;
    if (name) {
      await state
        .set('slack:workspace', { name }, 86_400_000)
        .catch(() => undefined);
    }
    return name;
  } catch {
    // The name is a nicety; go without it.
  }
}
