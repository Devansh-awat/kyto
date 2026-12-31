// The shared-cap notice is ephemeral, so it only reaches the person it was
// posted for. A turn with background subagents wakes the thread once per
// finished subagent; once the person is past the cap, every one of those wake
// turns started by posting the same notice again. One notice per person
// per conversation per UTC day is enough.
const lastNoticeDay = new Map<string, number>();

/** Whether this turn should post the shared-cap notice, claiming it if so. */
export function claimSharedCapNotice({
  threadId,
  userId,
  now = new Date(),
}: {
  threadId: string;
  userId: string;
  now?: Date;
}): boolean {
  const day = new Date(now).setUTCHours(0, 0, 0, 0);
  const key = `${threadId}:${userId}`;
  if (lastNoticeDay.get(key) === day) {
    return false;
  }
  if (lastNoticeDay.size > 1000) {
    for (const [existing, existingDay] of lastNoticeDay) {
      if (existingDay !== day) {
        lastNoticeDay.delete(existing);
      }
    }
  }
  lastNoticeDay.set(key, day);
  return true;
}
