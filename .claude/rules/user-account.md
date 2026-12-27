---
paths:
  - "apps/bot/src/harness/**"
  - "apps/bot/src/lib/chat.ts"
  - "apps/bot/src/bot.ts"
  - "apps/bot/src/features/channel-pairing/**"
  - "apps/bot/slack-user-events-manifest.json"
  - "apps/bot/src/lib/slack-web-proxy/**"
  - "apps/bot/src/lib/emoji-upload.ts"
  - "apps/bot/src/lib/anchors.ts"
  - "apps/bot/src/lib/moderation.ts"
  - "apps/bot/src/features/thread-cleanup/**"
  - "apps/bot/src/lib/ai/tools/emoji.ts"
  - "apps/bot/src/lib/ai/tools/get-file.ts"
  - "apps/bot/src/lib/ai/tools/pins.ts"
  - "apps/bot/src/lib/ai/tools/post-message.ts"
  - "apps/bot/src/lib/ai/tools/read-*.ts"
  - "apps/bot/src/lib/ai/tools/search-slack.ts"
---

# kyto's user-account persona and channel pairing

Part of the project notes (`.claude/CLAUDE.md`); loaded when you work on these files. Keep it current in the same change as the feature.

- **The session** (`KYTO_USER_TOKEN`/`KYTO_USER_COOKIE`, an `xoxc-` + `d` cookie of kyto's own member account `U0BSJ6ZGNDQ`, not the owner's) is env only, never DB/sandbox/log. It can read every DM that account has, so it is reachable ONLY through (full text in GATING.md):
  - `addEmoji`/`removeEmoji`; `postMessage`'s `fromUserAccount` (EVERY postMessage gate first); `pinMessage`/`unpinMessage` with `as: 'account'`;
  - the user-account persona's own replies, files included, + reading back the conversation it was pinged in (the prompt, and `readConversationHistory` on THAT conversation only when the app can't read it, #355), and moderation's channel lookup for those turns;
  - its Slack client websocket (`harness/user-gateway.ts`: the typing indicator, and `message` events in non-DM channels only);
  - a read of a PUBLIC channel the app got `not_in_channel` for (`readPublicChannel`, below), never a private one;
  - `searchSlack` and `readUserActivity` (asker-membership filtered); `getFile` (a public channel's file, or one in the conversation it is answering);
  - a channel's Slack Channel Managers (`lib/anchors.ts`: read-only, fails closed, never shown to the model);
  - the owner-only thread-cleanup shortcuts (deleting the account's OWN messages only);
  - the owner-only `slackBrowser` through its loopback proxy (cookie added and token swapped outside the browser; the page only ever sees a dummy).
- **No general "call Slack as that account" helper** — `fetchMessages`'s `asUserAccount` is for the persona's own conversation only.
- **The harness marks that account's messages `isMe`**, or kyto answers its own posts — except the APP answers the account's explicit @mention of it, gated as a bot's ping (one way only, so no ping-pong).
- **The user-account persona** (`userBot` in `lib/chat.ts`, `KYTO_USER_APP_TOKEN`): an events-only Slack app installed BY kyto's user account (`apps/bot/slack-user-events-manifest.json`) delivers its DMs on a second Socket Mode connection — Slack sends it NO channel messages. Channel messages reach the account two ways, deduped by `firstTimeForAccount`: the APP's connection hands over every one that pings it or lands in a thread it follows (`answerAsAccount`), and the account's own Slack client websocket (`harness/user-gateway.ts` `listen`, held open for good, so the account shows active) covers channels the app isn't in or can't be invited to; DMs stay on the events app (only it says `channel_type: 'im'`); the same handlers and gates run (`listen` in `src/bot.ts`) and `runTurn({ asUserAccount })` answers AS that account through the session: short human replies (volatile-tail prompt line), no plan/thinking/status/footer/✅, a text-before-tools flushed as a status line, a skip posts NOTHING. One kyto per thread (`thread_subscriptions.respond_as`, last pinged wins); a message pinging only the OTHER kyto is left to it. Opt-in is a plain line (no buttons from a user). Resumed as the account after a restart (`inflight_turns.as_user_account`), silently. Its turns get their own slot (`#user` suffix in `lib/agent/turns`), so pinging both kytos runs BOTH (owner's call) instead of one interrupting the other; `stopTurn` stops both, and a subagent it started wakes it, not the app. In its turns `postMessage` defaults to `fromUserAccount` (one sender per conversation). Its posts go through the Web API `chat.postMessage` with the `xoxc-` + `d` cookie session and carry a `client_msg_id`, as the Slack client's own sends do. "kyto is typing…" is a `user_typing` frame on that websocket (GATING.md).
- **Channel pairing** (`features/channel-pairing`, `kyto_channels`): when either kyto (app or user account) lands in a channel, it invites the other unless the other is already there (it usually brought this one in; inviting the app back got `cant_invite_agent`); a PRIVATE channel is DM'd to the owner instead, once per channel, as plain-text name + id + who added it (owner's call 2026-10-16). The app's own `member_joined_channel` is the fast path, and so is a ping the ACCOUNT hears in a channel (`noteAccountInChannel`, else a person pinging the account then the app got Slack's "not in the channel" for up to 5 min); a 5-min poller (`users.conversations` for both) catches the account's joins, which no event reports. A channel tagged RFC 2i `!--no-agents-as-members--!` is LEFT instead of paired (both identities; `lib/slack/rule-tags.ts`). Acts only on a channel NEW to that identity, once — never re-invites someone who was removed; the first-ever pass only records. Private invites need the app's `groups:write.invites`. Every live join of either kyto is logged with its inviter and stamped on the row (`joined_at`, `inviter`; no inviter = kyto joined by itself), because a channel can hide its join messages (2026-10-30). **kyto never joins a channel just to READ it** (owner's call 2026-10-30): a read the app gets `not_in_channel` for is retried as kyto's USER ACCOUNT when `conversations.info` says the channel is PUBLIC (`readPublicChannel` in `harness/harness.ts`, covering thread, channel-history and thread-list reads, so Kevinton and every read tool, and the sandbox Slack proxy's content methods since 2026-12-22) — never for a private one, which the account may be in when the asker isn't. Join-to-read had put kyto back into channels that removed it every 30 min (Kevinton's review delay; #h-channel, the fortune channels). Writing tools (`canvasWrite`, `pinMessage`, the code channel tools) and `reply.ts`'s `not_in_channel` retry still join.
