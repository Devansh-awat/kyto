import { env } from '@/env';

/**
 * What `!help` and `/kyto help` show: everything a person can type or click,
 * in one ephemeral. The `using-kyto` skill is the long form kyto reads when
 * someone asks it how to use it.
 */
export function helpText({ userId }: { userId: string }): string {
  const isOwner = Boolean(env.OWNER_USER_ID) && userId === env.OWNER_USER_ID;
  const lines = [
    "*hey, i'm kyto.* ping me with anything: questions, research, code, files, sites, reminders. i can search slack and the web, drive a real browser, run code in my own linux box, and make images, charts and diagrams.",
    '',
    '*talking to me*',
    '• ping me at the top of a thread and i follow it: reply there and i keep up, no ping needed',
    '• a ping in a reply gets that one answer; ask me to join the thread if you want more',
    '• DM me for anything private. `!secret <question>` deletes your question and answers only you',
    "• start a message with `##`, `;;` or `aside ##` and i never see it; `<>` means answer only if i'm pinged in it",
    '',
    '*commands* (never cost a model call)',
    "• `!stop` stops what i'm doing in this thread",
    '• `!leave` makes me stop following this thread; ping me to bring me back',
    '• `!focusmode @someone` makes me answer only them here; `!focusmode off` clears it',
    '• `!timings` shows how long my last turns here took; `!spend` shows your share of my budget',
    '• `!rfc` shows the agent rules this channel sets in its topic',
    '• `!optout` stops me answering you anywhere',
    '',
    '*flags* (put them in your message, they stick for the thread)',
    '• `--model <name>` and `--reasoning none|low|medium|high` pick who answers and how hard it thinks',
    '• `--no-memory` tells me not to trust what i remember; `--NO-MEMORY` hides it all; `--memory` undoes either',
    '• `--show-reasoning` shows my thinking as i go',
    '',
    '*elsewhere*',
    '• my app home: your instructions for me, your own model key, connections, reminders, and your data',
    '• right-click any of my messages → *Get info* to see why i posted it, or report it',
    '',
    'want the long version? just ask me "how do i use you".',
  ];
  if (isOwner) {
    lines.push(
      '',
      '*owner only*: `!debug`, `!effort`, `/kyto ban|unban|bans`, `--no-redact`'
    );
  }
  return lines.join('\n');
}
