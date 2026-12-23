import { getHostedApp } from '@repo/db/queries';
import { mrkdwn } from '@/harness/views';
import { bot, slack } from '@/lib/chat';
import { mayControl, RENEW_ACTION, renewApp } from '@/lib/hosting';

// "Keep it 7 more days", under the DM that says a hosted app is about to stop.
bot.onAction(RENEW_ACTION, async (event) => {
  const app = await getHostedApp({ id: Number(event.value) });
  const userId = event.user.userId;
  if (!(app && event.messageId && mayControl({ app, userId }))) {
    return;
  }
  const text =
    app.status === 'running'
      ? `:white_check_mark: *${app.name}* keeps running until ${(await renewApp(app)).toISOString().slice(0, 10)}.`
      : `*${app.name}* isn't running any more. ask me to start it again.`;
  await slack.webClient.chat.update({
    blocks: [{ text: mrkdwn(text), type: 'section' }],
    channel: slack.decodeThreadId(event.threadId).channel,
    text,
    ts: event.messageId,
  });
});
