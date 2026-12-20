---
paths:
  - "apps/bot/src/lib/ai/mcp*.ts"
  - "apps/bot/src/features/mcp-permissions/**"
  - "apps/bot/src/features/customizations/**"
  - "apps/bot/src/lib/public-url.ts"
  - "packages/db/src/**/*mcp*"
  - "packages/db/src/**/*group*"
---

# Per-user MCP servers and channel groups

Part of the project notes (`.claude/CLAUDE.md`); loaded when you work on these files. Keep it current in the same change as the feature.

- **Per-user MCP servers** (`lib/ai/mcp.ts`, App Home), deferred, namespaced `mcp_<server>_<tool>`. Load-bearing:
  - **The URL must be PUBLIC, checked at save AND at connect with a DNS resolve** (`lib/public-url.ts`, which also guards `fetchUrl` and BYOK base URLs) — else `169.254.169.254` or a neighbouring container is readable from Slack.
  - **Shareable with a channel or channel group**; the credential is not copied. The SPEAKER approves an `ask`; a STANDING rule stays with the credential's owner.
  - **Namespaces resolved deterministically** (`resolveTurnMcpServers`): own names win, a colliding share gets `_2`, order stable (else the prompt cache reshuffles).
  - **OAuth sign-in** (`lib/ai/mcp-oauth.ts`, owner's ask 2026-10-13): App Home "Sign in (OAuth)" on the owner's own server → protected-resource metadata → auth-server metadata → dynamic client registration → PKCE link shown ONLY in their modal (encrypted `state`, no public start route) → `/_mcpauth/callback` stores client + tokens as one encrypted blob (`user_mcp_servers.oauth`, needs `BYOK_ENCRYPTION_KEY`). Refreshed 5 min before expiry at turn start (one refresh per server at a time), wins over a pasted token, ignored once the URL is edited; a share runs on the owner's sign-in. Every discovered URL goes through `publicFetch`.
  - Bare token → `Bearer <token>` at save; a failed listing is RECORDED (App Home shows it, doubles as a 60s negative cache); listing cache keyed by URL **and** credential.
  - **Per-tool rules** (`mcp-permissions.ts`): `read`/`sensitive`/`write`/`unknown` × `allow`/`ask`/`never`, per-tool pins; corrupt rules fall back to the SAFE shape. **`never` = not registered.** **`ask` = threaded ephemeral on every call, only the approver may click, no DM fallback**, unattended runs refuse. **The rule is re-read from the row before each prompt** (the turn's toolset snapshots it at build time, so an "Always allow" clicked mid-turn kept asking), and a saved Always/Never settles that tool's other open prompts too (parallel calls). **The reviewer** (`lib/mcp-permissions/review.ts`, owner's call 2026-12-19, per-server `rules.review`, default ON, App Home select): the first CATEGORY `ask` call on a server in a thread always prompts, with an "Allow in this thread" button (`mcp_thread_grants`, keyed thread+server+CLICKER, no expiry, deleted with the server and with "Your data"; a grant also sends that person's other open prompts there to the reviewer). Under a grant, Jev scores each later call `related` and `safe` (`related` ≥0.8 AND (`safe` ≥0.8 OR `explicit` ≥0.8 — the person named that action on that target in their own words, owner's call 2026-12-19) runs it unasked, else the normal prompt); it fails CLOSED (timeout, Hack Club down, no messages → prompt). Load-bearing: its intent comes ONLY from the APPROVER's own messages in the thread, never kyto's replies, tool results or other people (an injection there would vouch for its own call), and the args/description are framed as untrusted data. A per-tool `ask` pin and the built-ins skip it. **Unattended runs** (reminders, subagents; owner's call 2026-12-19) have the reviewer ALONE decide, no grant needed: approved runs, else refused; a reminder is judged against its instructions (`mcpIntent`, creator/owner-only to change), a subagent against the asker's thread messages; Kevinton gets no MCP `ask` at all.
  - **Built-ins for everyone** (`mcp-builtin.ts`, appended last so a user's own name wins): **Context7** (two read tools pinned, rest `never`) and **AgentMail on kyto's inbox** — all 38 tools (owner's call; GATING.md has the accepted holes); every RESULT still goes through `lib/email/redact` (`redactEmailResult`, per message by sender).
- **Channel groups** (`channel_groups`): a named set of channels sharing MCP servers and promoted memories. Anyone may create one; only its creator (and the owner) may change it, checked at modal OPEN and SUBMIT. A share follows the group (the App Home copy says so). Deleting a group drops its shares and demotes its memories — an orphan would be invisible and unrevocable. Resolved once per turn in `buildTools`.
