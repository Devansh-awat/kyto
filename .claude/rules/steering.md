---
paths:
  - "apps/bot/src/lib/agent/index.ts"
  - "apps/bot/src/lib/agent/addressed*.ts"
  - "apps/bot/src/lib/agent/steering*.ts"
  - "apps/bot/src/lib/agent/borrowed-access*.ts"
  - "apps/bot/src/lib/agent/progress*.ts"
  - "apps/bot/src/lib/agent/inflight*.ts"
  - "apps/bot/src/lib/ai/toolset.ts"
---

# A message that lands mid-turn: interrupt, fold in, hand over

Part of the project notes (`.claude/CLAUDE.md`); loaded when you work on these files. Keep it current in the same change as the feature. More in `GATING.md` ("A message that arrives mid-turn", "Another person's words", "An interrupt burst").

- **It interrupts only if it is for kyto** (`lib/agent/addressed.ts`, #27): a ping, a DM or a wake always does; anything else is put to Jev, which reads the thread's newest 12 messages (kyto's replies included) around it (≥0.3, fails OPEN, never a `!secret` text); a "no" only means don't interrupt: the latest such message gets its own turn when the running one ends by itself, as if kyto had been idle.
- **It is FOLDED IN on the next tool result** (`steerTurn`), anyone's (owner's call 2026-12-23, #337), and kyto finishes both; only the asker can cancel their task. The author's own interrupts if no tool result came in 30s, never while a tool call runs (#287); nobody else's ever does.
- **Once another person's words are in a turn, a call using the asker's access must be what the ASKER wanted** (`borrowed-access.ts`, Jev or a small model, fails closed).
- **An interrupt hands the cut turn's tool calls and results to its follow-up** as real calls (`priorCheckpoint`, like a restart; #286), minus anything private when the follow-up is someone else's; never `!secret`.
- **Progress lines** (`lib/agent/progress.ts`, #359, #379): after about 3, 6, 12, then every 15 min of tool cards with no text, a tool result asks kyto to say what it's doing; ignored for a minute, the harness writes the line itself.
