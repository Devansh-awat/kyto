---
paths:
  - "apps/bot/src/lib/anti-coding/**"
  - "apps/bot/src/lib/agent/prompt.ts"
  - "apps/bot/src/lib/agent/index.ts"
  - "apps/bot/src/lib/agent/attempt-router.ts"
  - "apps/bot/src/lib/ai/tools/subagent.ts"
---

# Anti-coding and where code work runs

Part of the project notes (`.claude/CLAUDE.md`); loaded when you work on these files. Keep it current in the same change as the feature.

- **There is no separate coding agent** (owner's call 2026-12-15). The `codingAgent` tool (pi on the owner's OmniRoute, Crush and OpenCode before it), its host-side model proxy (`/_codemodel`) and the Slack-proxy suspension it needed are DELETED. kyto does code work itself, in its own shell, on a model that may code.
- **Hack Club's terms: no coding-agent work on its shared key.** So code work runs only OFF Hack Club: the person's own key, or the owner's **Vercel AI Gateway key** (`gatewayAttempt`, `AI_GATEWAY_API_KEY`, the SAME model as the primary, `deepseek/deepseek-v4.1-flash-1214`; owner's call 2026-12-15 "deepseek only, for everything"). Gemini/mebbo may code too (not Hack Club), but they are reached only through the normal walk.
- **Jev judges the WORK** (`lib/anti-coding/`, threshold 0.75 in `decide.ts` (0.9 until 2026-12-15, when a bot rewrite at 0.87 ran on Hack Club), fails OPEN, every score logged `[anti-coding] judged`): at turn START on the thread as of kyto's last answer plus the new message (`jevContexts`, in memory, never `!secret`), and before every `CODE_TOOLS` call MADE ON HACK CLUB on the full thread with what the turn has done (a call on any other model is not judged at all — no Jev cost, no wait). A provably read-only or PUBLISHING shell command skips it (`not-coding.ts`, tested; READ-ONLY WORK IS NEVER GATED, owner's call 2026-11-06; a document and committing/PRing it is not coding, owner's call 2026-10-15; `git clone`/`fetch` of an https repo too; stopping processes, moving and packing files, and WRITING a document or data file (`isDocument`: .md, .csv, .json…, but not package.json and the like), by `writeFile`, a redirect or a quoted heredoc, owner's call 2026-12-23, #339 #26: late in a long turn these scored 0.9+ on the thread's account, and one catch re-sent the whole turn at full price). Two questions (`request` + `work`), flagged on the higher, both framed on what kyto DELIVERS — code as a TOOL (ffmpeg, whisper, an STL edit, a PDF) is not coding; tested numbers are in the `QUESTIONS` comment.
- **A flag moves the turn, silently** (`CodingMonitor.codingWork`, read by the attempt router at every step): the router serves the person's own attempts first, then the gateway (once, unless remembered dead), then carries on down the normal chain. Flagged at turn START, the turn simply begins there. Flagged MID-turn on Hack Club, the caught call returns a short "Not run … moving" note and `onCodingWork` aborts the running attempt with `SwitchToCodingModelError` (a `canContinue` error), so the next model gets exactly what the failed one last sent, like any fallback. The model's per-attempt `codingLine({ mayCode })` says "do it yourself" off Hack Club, and on Hack Club "work as usual; the turn moves itself"; never "I'm not a coding agent", never a word about switching.
- **No model that may code left** (no own key, gateway unset/failed/over its daily cap — `canCode` in `agent/index.ts`): a flagged turn's prompt gets `CODING_UNAVAILABLE_NOTE`, and a caught call says code work is unavailable right now (try later, or add an own key in App Home → Models) — the rest of the ask still gets done.
- **Subagents** share the parent's check, but tell it which model THEY are on (`subagentOnHackclub`): a subagent can't be moved, so a caught call there tells it to report the code part back for the parent turn to do (which then moves itself).
- **Model mode `coding`** (App Home, own key): shared-first, own attempts lead only once a turn is flagged. **`shared`**: their keys are ignored, so code goes to the gateway like anyone's.
