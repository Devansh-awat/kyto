---
paths:
  - "apps/bot/src/lib/github/**"
  - "apps/bot/src/lib/github-proxy/**"
  - "apps/bot/src/lib/ai/tools/gh*.ts"
  - "apps/bot/src/lib/ai/tools/audit-github-repos.ts"
  - "packages/db/src/**/*github*"
---

# GitHub writes: ownership, trust, contributions, forks

Part of the project notes (`.claude/CLAUDE.md`); loaded when you work on these files. Keep it current in the same change as the feature. The reasons and exact numbers are in `GATING.md` ("NO GitHub credential enters a sandbox", "GitHub writes are gated on repo ownership", "Third-party GitHub writes"): read those before changing a gate.

- **Ownership** (`github_repos`): claimed repos writable by claimant/editors/owner only; detached commands checked at START; claims only on success, never for third-party repos.
- **Third-party writes need owner trust** (`github_trust`), except a repo that added `kyto-agent` as a push collaborator — and except contributions.
- **Contributions** (a PR, issue or comment; owner's call 2026-10-11): the PROXY vets them instead (`lib/github/contributions.ts`, `github_contributions`): per-user + global daily caps, per-repo open limits, a maintainer's `spam` label or a run of closed-unmerged PRs stops it, a model review against the repo's CONTRIBUTING/templates/AI policy refuses with reasons (counts toward the cap) and, in the same call, refuses UNCOUNTED one the asker never asked for (their own thread words; kyto asks first; owner's call 2026-12-22).
  - A host-side footer discloses the AI and ends "Requested by Slack user `U…`" — the id only, never a name or email (GitHub's AUP forbids posting personal info without consent).
  - Its asker may have kyto CLOSE it (never edit) with no trust (`own-close.ts`).
  - The input must come from `$input` with one top-level field (an inline second body would dodge the review).
- **kyto's forks are shared**: a non-claimant may push only `refs/heads/<slack id lowercased>/…` (refs read from the push's pkt-lines, `push-refs.ts`).
- **Forking (`POST /repos/{o}/{r}/forks`) is NOT gated** (owner's call 2026-10-08): the proxy classifies it as a self-create, and re-forking a repo whose shared fork already exists passes the shared-fork rule (it changes no refs); a fork redirected into another org (`organization` body) stays a normal third-party write.
