import { setDeadProviderCheck } from '@repo/ai';
import { bot } from '@/bot';
import { env } from '@/env';
import { startChannelPairing } from '@/features/channel-pairing';
import { setOutboundFilter } from '@/harness/outbound';
import { runTurn, stopAllTurns } from '@/lib/agent';
import { startSummaryReaper } from '@/lib/agent/compaction';
import { cachedDeadness } from '@/lib/agent/fallback-cache';
import {
  markShuttingDown,
  startResumingOrphanedTurns,
} from '@/lib/agent/inflight';
import { startThreadWakes } from '@/lib/agent/wakes';
import { buildAllowlist } from '@/lib/allowed-users';
import { slack, userBot } from '@/lib/chat';
import { loadCodeChannels } from '@/lib/code-channels';
import { startDebugSnapshotReaper } from '@/lib/debug-snapshot';
import { startKevinton } from '@/lib/kevinton';
import logger from '@/lib/logger';
import { startMemoryCuration } from '@/lib/memory-curation';
import { startMemoryLog } from '@/lib/memory-log';
import { startMessageOrigins } from '@/lib/message-origins';
import { startRevisionReaper } from '@/lib/message-revisions';
import { redactSecrets, setRedactionAlert } from '@/lib/redact';
import { startEventReminders } from '@/lib/reminders/events';
import { startReminderScheduler } from '@/lib/reminders/scheduler';
import { startSandboxReaper } from '@/lib/sandbox/store';
import { flushSiteViews, startSiteAnalytics } from '@/lib/sites/analytics';
import { startSitesServer } from '@/lib/sites/server';
import {
  applyChannelChange,
  ensureChannelIndex,
} from '@/lib/slack/channel-links';
import { startRuleTags } from '@/lib/slack/rule-tags';
import { startSpendLedger } from '@/lib/spend';
import { flushThreadLogs, startThreadLogs } from '@/lib/thread-logs';
import { startTimingsReaper } from '@/lib/turn-timings';
import { flushWhiteboards } from '@/lib/whiteboard/room';

let shuttingDown = false;
// Docker's default stop grace is 10s before SIGKILL; leave room for the rest.
const TURN_SETTLE_MS = 5000;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  // BEFORE the turns are stopped: stopping them would otherwise read as a
  // normal ending and forget them. The next instance resumes them.
  await markShuttingDown().catch((error: unknown) => {
    logger.error({ err: error }, '[bot] failed to mark turns for resume');
  });
  logger.info({ signal }, '[bot] shutting down');
  await stopAllTurns({ settleMs: TURN_SETTLE_MS });
  // Kyto restarts after every change; without this the last few seconds of
  // everyone's drawing (the save debounce) would go with it.
  await flushWhiteboards().catch((error: unknown) => {
    logger.error({ err: error }, '[bot] failed to save whiteboards');
  });
  await flushSiteViews();
  // The stopped turns' last lines — often exactly what shows why they died.
  await flushThreadLogs();
  await bot.shutdown().catch((error: unknown) => {
    logger.error({ err: error }, '[bot] error during shutdown');
  });
  await userBot?.shutdown().catch((error: unknown) => {
    logger.error({ err: error }, '[bot] user-account connection shutdown');
  });
  process.exit(0);
}

// Every text kyto sends to Slack passes the secret-value scrub, and a catch is
// reported to the owner by NAME only (lib/redact).
setOutboundFilter((text) => redactSecrets(text, 'a Slack post'));
// Before anything posts: every kyto message records why it was sent.
startMessageOrigins();
setRedactionAlert(({ context, fresh, labels }) => {
  logger.warn({ context, labels }, '[redact] a secret value was stripped');
  if (!env.OWNER_USER_ID || fresh.length === 0) {
    return;
  }
  bot
    .openDM(env.OWNER_USER_ID)
    .then((dm) =>
      dm.post({
        markdown: `:rotating_light: kyto stripped the value of ${fresh.join(', ')} out of ${context}. worth checking how it got there, and rotating it if it went anywhere.`,
      })
    )
    .catch((error: unknown) => {
      logger.warn({ err: error }, '[redact] could not alert the owner');
    });
});

// Before booting: deploys come in bursts, so a SIGTERM often lands mid-boot,
// and Bun's default handler exited without marking anything for resume.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    shutdown(signal).catch((error: unknown) => {
      logger.error({ err: error }, '[bot] shutdown failed');
      process.exit(1);
    });
  });
}

try {
  // BEFORE connecting: events start arriving the moment the socket is up, and
  // an empty allowlist answered everyone — the owner included — with the
  // opt-in prompt for the few seconds it took to build.
  await buildAllowlist();
  // Before the socket opens: native code channels shape how a message is built.
  await loadCodeChannels();
  await bot.initialize();
  // After the app's: it resolves the account id this connection's pings use.
  // A failure here must not take the app down with it.
  await userBot?.initialize().catch((error: unknown) => {
    logger.error({ err: error }, '[bot] user-account connection failed');
  });
  await startSitesServer();
  startSiteAnalytics();
  startReminderScheduler(bot);
  startEventReminders(bot);
  // Paused thread sandboxes keep costing storage; collect the idle ones.
  startSandboxReaper();
  // Earlier versions of edited messages and deleted ones, kept 30 days.
  startRevisionReaper();
  startTimingsReaper();
  startSpendLedger();
  // Background model calls start past a provider the turns found dead (#357).
  setDeadProviderCheck((provider) =>
    cachedDeadness().providers.includes(provider)
  );
  startDebugSnapshotReaper();
  startKevinton();
  startMemoryCuration();
  startChannelPairing();
  startRuleTags();
  startThreadLogs();
  startMemoryLog(slack.threadCache);
  // Compacted thread history is re-derivable from Slack: reaped after 30 days.
  startSummaryReaper();
  // Warm the channel name→id index so the FIRST reply after a restart can
  // already turn `#some-channel` into a real link (see lib/slack/channel-links).
  bot.onChannelChange((event) =>
    applyChannelChange(event).catch((error: unknown) => {
      logger.warn({ err: error, event }, '[slack] channel event not applied');
    })
  );
  await ensureChannelIndex();
  const botProfile = slack.botUserId
    ? await slack.webClient.users
        .info({ user: slack.botUserId })
        .catch(() => null)
    : null;
  // Turns a previous instance was in the middle of (lib/agent/inflight).
  startResumingOrphanedTurns({ bot, runTurn });
  startThreadWakes(runTurn);
  logger.info(
    `[bot] ${botProfile?.user?.profile?.display_name || botProfile?.user?.profile?.real_name || botProfile?.user?.name || 'kyto'} (${slack.botUserId ?? 'unknown id'}) is online`
  );
} catch (error) {
  logger.error({ err: error }, '[bot] failed to start');
  process.exit(1);
}
