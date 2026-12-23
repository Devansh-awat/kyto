# Streaming, the plan UI, and how a turn renders

Not loaded automatically (same convention as MODELS.md / TOOLS.md / OPS.md).
**Read it before touching `lib/agent/index.ts`'s streaming half, `lib/ai/stream/`,
`lib/agent/reply.ts`, or `harness.stream`.** Every rule here is one that broke in
a way users saw.

## Message layout — `streamSegmented`

`agent/index.ts` + `agent/segmentation.ts` (tested). Owner's call 2026-10-13:
**reply text OPENS a message, and the cards after it go into that same message,
under the text.** Visible text after a card ends the message and opens the
next. So a turn reads `[Thinking]`, `update [cards]`, `answer` + footer — one
message per thing said. It used to be a plan message, then the text posted as a
separate message PER PARAGRAPH (cut at every blank line as it streamed), then a
new plan, then a footer message: one answer became a pile of messages and a code
block landed in a message of its own (#78).

- **Text streams into the message** as `markdown_text` (`createReply.release`):
  whole lines, held until 900 chars or 1.5s idle with ≥280 — a degenerate loop
  and a bare `skip` are still dropped before Slack sees them. A card forces out
  the text written before it, so it sits above the card.
- **A message is only cut** at visible text after cards, at ~10k chars of text
  (`streamedFull`; Slack caps ~12k), at stream rotation/expiry, or for an owner
  broadcast (a `<!here>` only pings from a posted `mrkdwn` section, so that text
  is posted on its own). A cut inside a code block closes it (`endMessage`) and
  reopens it at the top of the next message.
- **The harness backstops that cut** (#106): `streamedFull` is only checked
  between releases, so one long run with no newline went out as a single 32k
  append and Slack's `msg_too_long` failed the turn. `stream()` now never gives
  a message more than `MESSAGE_TEXT_CHARS` (11k) of text — split at a newline,
  else a space — and a `msg_too_long` or expiry on text continues in a new
  message. Text the SDK buffered but Slack never took (`unflushedText`) is
  carried to the next message, not dropped with the dead streamer. This cut
  does not reopen code fences — it should almost never fire.
- **Fences are normalized on the way out and in** (`createFenceNormalizer`,
  `harness/markdown.ts`): text after an opening fence that isn't a known
  language goes on its own line, and a closing fence glued to a line gets its own.
  Slack's composer writes "```some text\nmore```"; a markdown block read "some
  text" as the language and dropped it, and the glued close left a stray "```".
  Outbound only (`slack: false`), outside code: an em dash becomes a comma (the
  prompt forbids them and models still write them), and a table row nested in a
  list goes to the top level with a blank line around the table (Slack drew a
  nested table as raw pipes). Inbound text is never rewritten.
- **Underline** (`harness/underline.ts`, owner's ask 2026-10-13): Slack markdown can't draw one, so a line the model writes with `<u>…</u>` (outside code) goes out as a `rich_text` block — a `blocks` chunk in a stream (verified: Slack keeps it in order between the markdown), a block between `markdown` blocks in a post. Its bold/italic/strike/code, links and mentions are converted too.
- **Only VISIBLE text splits** (`isVisibleText`): models emit `"\n"` between
  tool calls; counting it opened an empty message per stretch of tools.
- **An update to a card from an EARLIER message is dropped** (GLM writes "let me
  check" after the call, so its result lands after the split): that message
  already settled the card via `cards.endMessage`, and in the new one it would be
  a row Slack renders as failed.
- The attempt's **Thinking card completes at first visible reply text**, inside
  its own message.
- **No blank line beside a card** (`harness.stream` `pushText`/`pushCard`): a model ends a paragraph with `"\n\n"` before a tool call, and Slack drew it as an empty line between text and card. Trailing line breaks are held until more text follows and dropped when a card or the end comes instead; blank lines opening text after a card, or opening a message cut from a long one, are dropped too.
- **A failed turn says WHY in one plain line** (`agentErrorMessage`, `lib/errors.ts`; owner's ask 2026-12-18): budget, shared cap, broken prompt, cut mid-reply, out of credits, too big, timed out, rate-limited, or none answered. A throw from kyto's OWN code (`isKytoBug`: a runtime TypeError/ReferenceError/RangeError/SyntaxError that isn't a dropped connection) says "something broke on my side (TypeError)" instead of blaming the models, and **the owner is DM'd** (`lib/agent/failure-alert.ts`: bug or every-model-failed, not a spent budget, never a `!secret` turn; once per kind per 10 min, with the thread link and the stack).
- **The status line names the running step** (`showWorkingOn`, `lib/agent/utils.ts`; owner's call 2026-12-18, replacing rotating joke lines): each tool card that starts sets `assistant.threads.setStatus` to "is <card title, first letter lowercased>…", capped at Slack's 50 chars, at most every 1.5s (the newest wins), cleared at turn end.
- **The footer rides on the LAST message** (`finalBlocks` → `chat.stopStream`
  `blocks`, like coolton), with the "shaped by this user's instructions" note
  above it. Posted on its own only when that message had no content.
- **The user account cannot stream**: `flush` posts each run of text as ONE
  message (at the next tool, or the end), cut only past 11k with fences/tables
  carried over.
- **The Thinking card's title names WHY this attempt is running**: plain
  `Thinking` for the first, `Thinking · upgraded` when `upgradeModel` routed the
  turn onto a stronger rung, `Thinking · fallback` for an actual failure. They
  are not the same event and must not read the same — an escalation the model
  asked for is not kyto recovering from a broken provider. A fallback's title and the footer's weaker-model note also carry Hack Club AI's
  outage reason when `ai.hackclub.com/up` shows a part CHAT needs is broken: its
  database, OpenRouter, or a spent balance (`lib/ai/hackclub-status.ts`, cached 60s,
  only looked up once an attempt has failed). Its own `status` is ignored: "down"
  also covers Mistral, Exa and a Replicate credit scrape, and on 2026-11-21 it read
  503 "down" all day over Replicate alone. With no real outage the note says what
  the lead attempt did instead (an empty reply, an HTTP status, an error). **No
  note when luna answered** (owner's call 2026-11-21; luna is gone since
  2026-11-26, the experiment ended).
- **An MCP tool's card never shows its result** (`renderTask`): "Done." or
  "Something went wrong." — the plan is public and an MCP read returned a
  database password (#75).

## The visible-card budget is PER PLAN MESSAGE

`lib/ai/stream/cards.ts` (tested). **There is NO cap** (owner's call, 2026-08-09:
"i want ZERO budget") — every tool call and every thinking block gets its own row.
The machinery is kept because a caller can still pass a limit, and because the
per-message reset is what fixes the bug below; the DEFAULT is unlimited.

- The budget is counted **per plan message**, and the CALLER owns it because
  renderStream cannot see where a message ends — `streamSegmented` cuts one on
  every split, `harness.stream` cuts one every `STREAM_ROTATE_MS`. It used to
  live inside `renderStream` for the whole attempt with a cap of 45, so a long
  turn spent every slot in its FIRST message and each one after that could only
  render the overflow row: a Thinking card, no tool cards, and a bare "38 more
  tool calls". Reported for a MONTH. Both halves are fixed — the reset, and then
  the cap itself.
- `endMessage()` is called at both boundaries. It resets the counters **and**
  returns a `complete` for every card still mid-flight — a card id only exists
  inside the `chatStream` it was appended to, so one left `in_progress` can never
  be updated again and a collapsed plan renders it as broken.
  At a split, the card that CAUSED it (already claimed, not yet appended) is
  `carry`ed into the next message's budget instead — closing it sent a
  `complete` for a row the old message never had and dropped its result from
  the new one: "Something went wrong" rows on turns that succeeded (#28).
- **A skip that said nothing deletes its plan messages** (`slack.stream` returns
  the ts of each it posted; `reply.hasPosted()`): otherwise an unpinged turn
  that chose not to answer left a lone "Thinking completed" (#34). If any reply
  text went out this turn, the plan stays (owner's call 2026-10-08).
- Two overflow rows, never one: a shared counter mixed hidden tool calls with
  hidden thinking blocks, which read as kyto narrating step counts.

## Tool-call markup never reaches the reply

`lib/ai/stream/tool-markup.ts` (tested). When a provider fails to parse a model's
tool calls, the model writes its NATIVE markup into the text channel instead —
a real turn ended with screens of `<｜DSML｜invoke name="postMessage">` repeated
six times, because the harness never answered a call it never saw. The tell is
**U+FF5C right after `<`**, which no reply should ever contain; from there on the
attempt's text is dropped (not trimmed tag by tag — the arguments are the bulk of
it) and a warning names the cause, since those calls never executed.

A bare action NAME the model wrote instead of calling it (`canvasRead` at the
end of a message, #123) is cut from the
end of the text RIGHT BEFORE a tool card (`release({ beforeCard })`,
`lib/agent/leaked-tool-name.ts`, tested): camelCase names only — family
actions plus every tool a turn registered (`codeMode` leaked too) — on their own
line or glued to a sentence with no space. A reply that ENDS on a tool name, a
bulleted list or "tools: codeMode" is never touched (owner: listing tools must
work).

## "no tools loaded" never reaches the reply

`lib/ai/stream/tool-complaints.ts` (tested). kyto has three PROSE-ONLY recovery
calls — finish the sentence you were cut off mid-way through
(`continueTruncatedReply`), write the report you skipped (an agent reminder's
nudge, a subagent's). Those used to be made with `tools: {}`, which contradicted
the system prompt sitting right above them (it describes fifty tools and says to
call `loadTools`), and weak models resolved the contradiction by narrating it:
"no tools loaded", or the observed "getFile isn't available… loadTools isn't
available either… No tools available? That's strange".

**The contradiction itself is now gone (owner's call 2026-08-22, "NEVER LAUNCH
MODELS WITHOUT tools"): every one of those calls carries the REAL toolset**, and
its prompt asks for prose without ever naming tools — naming the thing you forbid
is how it kept ending up in the output. The one deliberate exception is
compaction (`SUMMARY_SYSTEM`), whose standalone summarizer prompt never mentions a
toolset, so there is nothing to narrate; handing IT tools would invite a
background digest job to start calling them.

**And on top of that, a DROP, because three rounds of prompt fixes kept
regressing** (a notice saying tools are off deliberately; keeping tools ON for
`synthesizeFinalAnswer` — commit `ea22baf`; prose-only wording). Wording cannot
guarantee a weak model's output, and each fix only covered the call site that
happened to be hot that week — `continueTruncatedReply` was near-dormant until a
cut-off Zen stream started routing into it, at which point the same sentence
reappeared from a path nobody had touched.

- **Scope is what makes it safe**: it runs ONLY where the CALLER declares the call
  prose-only (`dropToolComplaints` on `renderStream`, or `stripToolComplaints`
  over collected text). There such a sentence cannot be a legitimate answer — and
  now that tools are always registered, it is also simply false. A normal turn
  filters nothing, so "which tools do you have?" still gets an honest answer.
- Sentence-level, and a complaint must be **short** (≤200 chars) — a real
  paragraph that happens to pair "tool" with absence language is left alone. The
  filter holds the tail after the last sentence boundary so a complaint is never
  half-posted and then retracted, and a reply with no complaint passes through
  byte-for-byte.
- Two shapes are matched: the word tool/tools/toolset alongside absence language,
  and a **camelCase identifier** plus absence (`getFile isn't available`) — the
  latter never says "tool", which is exactly how the observed spiral slipped past
  a tool-word-only check. Curly apostrophes count.
- **The identifier rule is CASE-SENSITIVE, and must stay that way.** An `i` flag
  makes `[a-z]` match capitals too, which degrades "a camelCase identifier" into
  "any capital-letter word near the word available" — the first draft shipped that
  way and, checked against real persisted reasoning, it ate `slack:
  'admin.emoji.remove' is not available`, `Search token expired or not
  available`, `Chat Not available in this workspace`, and `If Porkbun says not
  available and the registry says taken`. Deleting a real answer is a far worse
  bug than leaving a complaint in, so those four are pinned as tests. The
  identifier→absence gap is capped at 24 chars for the same reason: the absence
  has to be ABOUT the identifier, not merely in the same sentence.
- It **logs** what it dropped. If that line is frequent, whatever made the model
  say it is what to fix — the drop must not become the new invisible bug.
- `stripToolComplaints` applies the same rule to collected (non-streamed) text:
  the reminder and subagent report nudges, and compaction's digest.
- The prose-only wording stays as belt (`PROSE_ONLY_NOTICE`, `REPORT_NUDGE`). The
  old wording ANNOUNCED an empty toolset ("every tool has been switched off
  deliberately… if something is genuinely missing, say so in one short sentence")
  — naming the thing it forbade, then inviting exactly the complaint.

## Reasoning rows

`Reasoning` renders under `Thinking`, one row per BLOCK, and **every block that
opens must close** (`stream/reasoning-tracker.ts`, tested).

- Providers label every block `reasoning-0`, so keying the card on `part.id`
  collapsed a whole turn's thinking into one pinned row; the tracker mints its
  own id per block instead.
- Providers emit `reasoning-end` only from the stream's flush, so a stream that
  dies or is aborted mid-thought (proxy 504, stall watchdog, degenerate guard,
  user stop) sends none. The card then stuck on `in_progress`, which is what made
  a **collapsed plan render that row as "something went wrong"**, and the
  thinking never reached `onReasoning` for the next turn. `renderStream` closes
  what is open on the normal end AND in a `catch` before rethrowing, and
  reopening a live id closes the orphan first.

## Card rotation

**Long turns rotate the stream card** (`harness.stream`, `STREAM_ROTATE_MS` =
4.5 min): Slack drops appends after ~5 min on a single `chatStream`, so
`stream()` stops it and opens a fresh plan message before the limit. The
rotation runs on a DEADLINE (raced against the next chunk), not on chunk
arrival: a 10-min opencode call sends nothing, so the stream used to expire
under its in-flight card and render "Something went wrong" (issue #30). A
`message_not_in_streaming_state` on a card append opens a new message instead of
latching text-only for the rest of the turn. **The attempt's model card is
tracked by the card budget** (`cards.track`, 2026-10-17): it stays open until the
first reply text, so a tool-only stretch past 4.5 min (a 3-min OpenCode run) left
it `in_progress` in the rotated-out message, which Slack drew as "Something went
wrong" on a turn that worked. A rotation also tells the segmenter
(`segmenter.newMessage()`), so a later update for a card the old message closed is
dropped instead of landing in the new one as a stray row.
A single card too big even for an empty message (`msg_too_long`) is re-sent
with its title/details/output cut, else dropped alone — only reply TEXT still
latches text-only (cutting it would lose words).
A full message's STOP carries `onRotate`'s card completions (`chat.stopStream`
takes `chunks`): dropped, its open cards rendered "Something went wrong" over a
reply that carried on (#123).

**A stream Slack refuses outright** (`channel_type_not_supported` on a threaded
reply in a private channel, #126) no longer loses the reply: the rest of the
text, plus what the refused flush held, goes out as ordinary `markdown`-block
messages (`postRefusedText`, one per message-size cut), cards dropped. The
failure note no longer claims a "reply above" that may not exist.

## Skips

- **A `skip` ENDS the attempt** (`SKIP_TOOL_NAME` + `hasToolCall` in
  `streamAttempt`'s `stopWhen`): its tool result used to feed back into the loop,
  so a model that declined to answer was asked again about the same message — 5+
  Thinking→skip→Thinking cycles, budget spent on a message already ignored. The
  stop lives in `streamAttempt`, not per call site, so a new caller can't re-open
  it; the toolset registers the tool under that constant.
- **A bare `skip` written as TEXT is treated as a skip** (`isBareSkipText`): a
  model meaning to stay quiet should call the `skip` tool but some write the
  word. Only a reply that is NOTHING but the token counts (so "skip the first
  step" still posts), retracted via `reply.dropTail` — not `drop()`, which would
  discard a previous attempt's real answer too.

## Odds and ends

- **Hallucinated tool calls are hidden.** Weak models sometimes call an
  unregistered tool; `renderStream`'s `knownTools` drops any such call (and its
  result/error) instead of surfacing "Tool X not found".
- **Reply footer** (`replyFooter`, `lib/feedback/footer.ts`, tested): blocks on
  the reply's last message — `_done in 12.3s_` (the whole turn, not the model's
  tokens/sec: owner's call 2026-09-29, tok/s measured the provider and read as
  noise) plus Slack's native `feedback_buttons` in a `context_actions` block —
  two small thumb icons, like Coolton's; the old full-size `actions` buttons
  dwarfed short replies (owner's call 2026-09-30). One action id
  (`reply_feedback`), value `up:<model>`/`down:<model>`; the old per-thumb ids
  stay registered for footers already posted. Per-user opt-out via
  `user_customizations.show_usage_footer` (App Home "Reply footer").
  - **The weaker-model note ignores that opt-out**: an answer from anything but
    the primary on kyto's own chain says which model wrote it and that it is
    weaker. Not for a person's own key, and not for an upgrade (a step UP).
  - **Feedback** (`features/feedback`, `reply_feedback`): the rating is saved on
    the CLICK, so dismissing the comment modal loses nothing; a comment updates
    the same row (one per person per reply). The owner is DM'd on the rating
    and again on a comment. The reply's text is NOT copied into the table — the
    row points at the Slack message, so feedback never becomes a second
    transcript.
- **Channel names are linked on the way out** (`lib/slack/channel-links.ts`): the
  model writes `#some-channel` because that is how a channel reads everywhere
  else, and Slack renders that as plain text. Resolved off a cached name→id
  index; an unknown name is left exactly as written. Channels only — a person or
  a user group is never auto-resolved, because guessing which `@name` is whom is
  how you ping the wrong person or a whole group nobody asked for.

- **"Compacting context" card** (`compaction-card.ts`, `side-chunks.ts`): the main turn's and a subagent's mid-turn compaction (`@repo/ai/context-trim.ts`) shows a card with the measured saving, pushed from inside `prepareStep` through the side-chunk queue the plan renderer drains. Kevinton only logs it.

## Cards (rich output, 2026-12-18)

- The model may put ONE ` ```spec ` fence anywhere in a reply holding a JSON card (`Card`, `Section`, `Text`, `Fields`/`Field`, `Table`, `Chart`, `Image`, `Divider`, `Actions` with `Button`/`LinkButton`; the format is taught in `prompts/slack.ts`). `createCardExtractor` (`lib/cards.ts`) takes the fence out of the streamed text as it arrives, so it never shows; `renderCard` validates it with Zod and builds Slack's native blocks (`table`, `data_visualization` for charts, so nothing is drawn outside Slack). The card is STREAMED into the reply message as a `blocks` chunk at the fence's position, the text before it released first (owner's ask 2026-12-18: posted after the turn, it landed below the footer as its own message). If Slack refuses the blocks (or the stream is latched text-only), its plain-text summary is streamed instead. Only a card cut off by an owner broadcast reply (posted, not streamed) is posted after it. An invalid card is logged and dropped.
- Slack's limits are clamped, not refused: one table per message (≤100 rows, ≤20 columns), ≤2 charts, ≤20 categories, ≤12 series, labels ≤20 chars; a series short of a category gets 0 there (Slack refuses a chart whose series miss a label).
- A `Button` is a follow-up: clicking it posts "<@clicker>: label" as kyto (a real mention, not the name as text) and runs the label as a ping FROM THE CLICKER through `answerMention`, so every gate (ban, opt-in, focus, rule tags) applies. The button's value is exactly the visible (clipped) label, so a click can't ask anything the clicker didn't read. Not posted under the clicker's name or face: identity override stays owner-only.
- `!secret` and user-account turns drop the fence: a card is public, and the account speaks as a person.
- **What a card costs** (`chunkCost`, measured against Slack 2026-12-23): a message with ANY text holds about 12,000, and a card takes ~160 plus its text, where each line break counts 50-58 and each non-ASCII character 6. Counted per card id, since an update replaces its card's size. JSON length undercounted a log's card threefold, which is where the `msg_too_long` refusals came from (the warning now logs the sizes). A cards-only message took 144k.
- **No message is left with only cards after a rotation** (`wordless`, owner's call 2026-12-23, #359, #242): cut by time or size, it reads as an empty "Thinking completed", so it is deleted once the next one shows something, its cards with it. A lone cards-only message above an answer stays, and so does a failed or cut turn's.
- **Progress lines** (`lib/agent/progress.ts`, tested; owner's calls 2026-12-23): a person sees words after about 3, 6 and 12 minutes, then every 15. The model is asked once per gap on a tool result; silent for a minute, a small model turns the latest card titles into one line and the harness posts it as a `markdown_text` chunk (not a string: it is no answer, and must not split like one). `QUIET` from that model (they asked for no updates) stops them until the person writes again. Not on `!secret`, `outputOnly`, or while `askQuestion` waits.
- **A reply cut mid-sentence says so** (`cut-note.ts`, #231): on a stop, interrupt or restart the held-back text goes into its own message with "(cut off here)", instead of a stray half sentence posted after it.
- **A message holds 50 cards, and the 50th is a counter** (owner's call 2026-12-22). Slack keeps the first 50 unique cards of a streamed message and silently drops the rest (measured 2026-12-22: 60 sent, 50 kept, no error; 2026-12-18 had only tried 48). Cutting a new message every 45 cards showed one long turn as three "Thinking completed" messages, read as three separate thoughts, so now the 50th slot is ONE card left open (`kyto-more-steps`, "N more steps", spinning) and later cards are not shown; their updates are dropped (`unshownCards`), and the stop closes the counter. Card size still only counts once the message holds reply text (Slack took 48 cards of ~3k chars with no text, refused text plus ~12k of cards). The 4.5-min rotation still opens a new message (Slack's stream limit), with a fresh 50. A posted (refused-stream) plan keeps 45 per message (`PLAIN_MAX_CARDS`).
