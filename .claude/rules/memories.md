---
paths:
  - "apps/bot/src/lib/memory-curation/**"
  - "apps/bot/src/lib/memory-log.ts"
  - "apps/bot/src/lib/ai/tools/memory*.ts"
  - "apps/bot/src/features/memory-suggestions/**"
  - "apps/bot/src/lib/dashboard/**"
  - "packages/db/src/**/*memor*"
---

# Saved memories: scope, curation, suggestions, folders

Part of the project notes (`.claude/CLAUDE.md`); loaded when you work on these files. Keep it current in the same change as the feature. Why saves are private, and how channel and group promotion works: `GATING.md` ("A saved memory is PRIVATE").

- **A saved memory is PRIVATE until the owner promotes it** (global, channel or group); promotion transfers custody; a caller that forgets the scope gets LESS. kyto saves memories proactively; the `<memories>` block renders even when empty.
- **Weekly curation** (`lib/memory-curation`, owner's ask 2026-10-08): one flex model call proposes corrections, merges and removals of someone's PRIVATE memories (≥8 changed); `checkPlan` keeps only safe ones (own ids, removals >30 days old, ≤20%, a correction only of one exact passage a really NEWER memory disproves); merges are joined by CODE. Every change is snapshotted in `memory_curations` (erased with "Your data"); `restoreMemory` brings one back; the person's `<memories>` block mentions the week's tidy-up — never a DM.
- **Suggestions**: once a week the OWNER gets one DM with ≤5 private memories worth sharing (`suggest.ts`, `memory_suggestions`, owner's call 2026-12-23): Read / Promote / Ignore, owner-checked, only the version he was shown can be promoted, each memory suggested once.
- **A memory may carry a folder** (`memory_files`, ≤5 MB gzipped, cascade-deleted with it; owner's call 2026-10-09): `attachMemoryFiles` / `restoreMemoryFiles` (unpack, into an EMPTY folder only) / `detachMemoryFiles`, same write rule as `edit`; `.git` and `node_modules` never stored or unpacked (a `.git` would be an unhardened repo); curation skips such memories (a merge would drop the folder); the dashboard lists the files before a promotion.
