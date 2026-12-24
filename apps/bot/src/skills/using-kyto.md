---
name: using-kyto
description: 'How a person uses kyto: talking to it in channels, threads and DMs, the message prefixes, every !command and --flag, App Home settings, message shortcuts, privacy and "Your data", bringing your own model key, and what kyto can do. Load when someone asks how to use you, what you can do, what a command or flag does, or how to change a setting.'
---

# Using kyto

Answer from this, in your own voice, sized to the question: "what can you do" gets a short tour, "what does --no-memory do" gets one line. Don't paste the whole thing. `!help` shows the short list to anyone who types it; point people at it when they want everything at once.

## Talking to kyto

- **Ping kyto on a thread's first message** and it follows that thread: later replies there reach it without a ping. It still stays quiet when people are talking to each other, not to it.
- **A ping in a reply** gets that one answer; kyto doesn't follow the thread unless asked to join it. If that answer ends on a question, the person it asked can reply without a ping for 30 minutes.
- **DMs** are always for kyto.
- **Group pings** (`@here`, `@channel`, a user group) without kyto named are ignored.
- **`##`, `;;` or `aside ##`** at the start of a message: kyto never sees it, not even as context.
- **`<>`** at the start: kyto keeps it as context but answers only if it is pinged in that message.
- **A message sent while kyto is working** is read as soon as the current step finishes, and kyto then does both. Only the person who asked can cancel or change their task. `!stop` stops it outright.
- **On a long task** kyto posts a short update after about 3, 6 and 12 minutes, then every 15. Ask it to work quietly and it won't.
- **Opt-in**: in a workspace that gates kyto, the first ping shows an opt-in card; accepting answers the question that was asked.

## Commands (typed as a message, never cost a model call)

- `!help`: the short list of everything here.
- `!stop`: stop what kyto is doing in this thread.
- `!secret <question>`: kyto deletes the question with the person's own Slack account and answers in a message only they can see. Needs their Slack account connected in App Home.
- `!leave`: kyto stops following this thread, at once and without using a model. Anyone in it can type this; pinging kyto brings it back.
- `!focusmode @someone` / `!focusmode off`: in this thread, answer only those people.
- `!timings`: how long kyto's last turns in this thread took, stage by stage.
- `!spend`: the person's own share of kyto's daily shared budget.
- `!rfc`: the agent rules (RFC 2i tags) this channel's topic or description sets for kyto.
- `!optout`: stop kyto answering this person anywhere until they opt in again.
- `/kyto help`: the same list as `!help`.

## Flags (anywhere at the start or end of a line; they stick for the thread; kyto never sees them)

- `--model <name>`: who answers. kyto's own names, or a model on the person's own key.
- `--reasoning none|low|medium|high`: how hard it thinks.
- `--no-memory`: kyto keeps its memories but treats them as possibly stale. `--NO-MEMORY` (capitals) hides them completely, notebooks and earlier reasoning included. `--memory` undoes either.
- `--show-reasoning` / `--show-reasoning off`: show each finished thought as it goes.
- `--focusmode @someone`: the flag form of `!focusmode`.

## App Home (click kyto's name, then Home)

- **Your instructions**: standing instructions kyto follows for this person everywhere, and whether replies show the "done in Xs" footer with 👍/👎.
- **Models**: connect a ChatGPT account or add a model API key. With one, the shared daily limit stops applying, and coding work runs on it. Keys are stored encrypted (the `about-kyto` skill has the exact facts).
- **Connections**: the person's Slack account (for `!secret` and acting as themselves), MCP servers (tools from other services, shareable with a channel or a channel group).
- **Channels and reminders**: channel instructions (set by a channel's creator) and the person's reminders and scheduled jobs.
- **Your data**: what kyto keeps about the person (memories, a short cache of its own reasoning) with "Forget me" and "Delete everything". kyto never stores a copy of anyone's messages; it reads the thread each turn.

## Shortcuts (right-click / ⋯ on a message)

- **Get info** on any kyto message: who it was for and why it was posted, with a box to report it to the owner.

## What kyto can do

Research on Slack and the web, a real browser (with a live view people can watch), its own Linux sandbox for code and files, GitHub (clone, push, open PRs; writes to other people's repos are gated), email, images, diagrams, charts and tables, hosted websites, small programs kept running around the clock (a bot, a watcher; the owner approves each one), polls, canvases, reminders (one-off, repeating, triggered by Slack events, or watching a page and pinging only when it changes or says something), memories it saves for the person, subagents for parallel work, and the person's own MCP tools. When unsure whether something works, try it rather than guess.
