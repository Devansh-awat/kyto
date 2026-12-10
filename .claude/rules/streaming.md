---
paths:
  - "apps/bot/src/lib/agent/**"
  - "apps/bot/src/harness/**"
  - "apps/bot/src/lib/ai/stream/**"
---

# Agent-loop modules, plan UI, message layout, reply footer

Part of the project notes (`.claude/CLAUDE.md`); loaded when you work on these files. Keep it current in the same change as the feature.

- **The pure halves of the agent loop live in tested modules** (`routing.ts`, `attempt-router.ts` — the per-turn model walk —, `segmentation.ts`, `carryover.ts`, `compaction-plan.ts`, `thinking-render.ts`, `reasoning-tracker.ts`, `fallback-cache.ts`), with the recovery passes in `recovery.ts` and the footer in `reply-footer.ts` — do NOT inline one back.
- **NOTHING in the plan is hidden** — any budget is per MESSAGE, owned by the caller (`endMessage()` at each boundary).
- **Tool-call markup** (`<｜DSML｜…`) and **"no tools loaded" sentences** are never a reply (`tool-markup.ts`, `tool-complaints.ts`). Recovery calls keep their REAL toolset; the sentence filter applies only where a call is declared prose-only. Do not replace it with another prompt tweak.
- **Message layout** (owner's call 2026-10-13, `streamSegmented`): reply text streams INTO a message and the cards after it join that message; visible text after TOOL cards opens the next one (after thinking cards it stays, #34); the footer rides on the last. Cut otherwise only at ~10k chars (code fences closed and reopened). Fences, em dashes, nested tables and MCP cards: `STREAMING.md`.
- **Reply footer**: time taken, Slack's native small 👍/👎 (`context_actions` + `feedback_buttons`, value `up:`/`down:<model>`; a click saves the rating, then an optional comment modal; `reply_feedback`, owner DM'd), and a note naming the weaker model when neither haiku nor luna answered, with the real reason (a Hack Club outage only when a part chat needs is down, else what the lead attempt did). Rendering detail in `STREAMING.md`.
- **`outputOnly` tool** (#218): the model calls it FIRST when asked for "nothing else"/"only X"; the turn then drops every card and thinking row, the "done in Xs" line, the feedback buttons and the instructions note, keeping only the reply (and a weaker-model note). A message left with no reply text is deleted.
- **"Something went wrong" is NEVER shown** (owner's order, #242): every stopped message settles its open cards as complete, provider error or not (`stopStreamer` has no failure mode; `showFailure`/`isProviderFailure` are deleted). A card closed after its message was rotated for length is not re-sent into the new one (#267: it re-opened a duplicate there), and a card is counted open only once Slack accepted it. Text a refused stop or a deleted thread (`invalid_thread_ts`/`thread_not_found`, `threadGoneCode`) could not deliver goes to the asker's DM with a note, never dropped (#152). A message is also rotated BEFORE its cards fill it (`currentCardChars`), not after Slack refuses.
- **No message is ever just a Thinking card** (#34): text after only THINKING cards (a reasoning block, the attempt's model card, the hidden-reasoning row: `isThinkingCard` in `segmentation.ts`, by title) stays in their message instead of opening a new one; only a TOOL card splits. A turn with no output at all (no reply text, no tool call other than `skip`) deletes its plan messages on EVERY ending — skipped, stopped, interrupted, failed or fallen back — not just skips and aborts. **`filterOutbound` strips `<your_previous_thinking>`** from everything sent to Slack, and the stream filter drops an echo of it like tool markup (#223).
