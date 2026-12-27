---
paths:
  - "apps/bot/src/lib/ai/tools/post-message*.ts"
  - "apps/bot/src/lib/ai/tools/send-as-user.ts"
  - "apps/bot/src/lib/ai/tools/pins.ts"
  - "apps/bot/src/lib/post-identity.ts"
  - "apps/bot/src/lib/confirm-post/**"
  - "apps/bot/src/features/confirm-post/**"
  - "packages/db/src/**/slack-grants.ts"
---

# Posting, pinning and acting as a person

Part of the project notes (`.claude/CLAUDE.md`); loaded when you work on these files. Keep it current in the same change as the feature. More in `GATING.md` ("Identity, gating, and etiquette").

- **`postMessage`**: optional Block Kit `blocks`; **identity override is OWNER-ONLY** (`lib/post-identity.ts`); **wearing a real person's face needs THAT PERSON's yes**, even same-channel.
- **Cross-channel posting is owner-gated** (a non-owner DM goes to the confirm gate — except a DM to the person who asked, sent at once, owner's call 2026-10-02).
- **Pins** name the actor: `app`, `account` (kyto's user account; the default in its own turns) or `owner` (owner-triggered turns only) — `'user'` once meant the owner and pinned under his name.
- **Acting AS a person** (`sendAsUser`/`editAsUser`/`deleteAsUser`, owner's call 2026-11-03): anyone with a connected Slack account (the owner also via `SLACK_USER_TOKEN`), ONLY as themselves — the token is always the asker's, never a parameter; it waits for THEIR click unless they turned confirmations off in App Home (`user_slack_grants.skip_confirm`).
  - A REMINDER run instead uses the job's `as_user_approval` (`ask`/`next`/`always`, set by its CREATOR only in App Home or the card's "Always") or saves the action for a 24h DM card (`as_user_requests`); any other unattended run refuses.
  - Broadcasts stripped for non-owners.
