# Operations

> Split out of `.claude/CLAUDE.md` to keep that file under its 40k character
> budget. **Keep this current the same way** — if you change how kyto is
> deployed, synced, debugged, or migrated, update it in the same change.

## The user-account events app

kyto's Slack USER account (`U0BSJ6ZGNDQ`) learns it was pinged or DMed from a separate, events-only Slack app created from `apps/bot/slack-user-events-manifest.json` and **installed while logged in as that account** (user-token events arrive for the installing user). Slack delivers only the account's DMs to it, never channel messages — the app's connection covers those (see CLAUDE.md). The manifest asks for every non-admin user scope except `users:read.email`, `links:read` and `links:write` (dropped 2026-10-01, owner's call; approved by HC admins and installed 2026-10-02). After a manifest change, re-run `slack app install --app A0C56SAATB5 --team E09V59WQY1E --org-workspace-grant T0266FRGM` from `~/kyto-user-events` (the CLI is logged in as the account). The resulting user token is not stored anywhere. Its app-level token (`xapp-`, scope `connections:write`) goes in Coolify as `KYTO_USER_APP_TOKEN`; nothing else of that app is used — replies go out through `KYTO_USER_TOKEN`/`KYTO_USER_COOKIE`. That session dies when the account logs out: re-copy both from devtools and update them in Coolify (`coolify app env update <kyto uuid> KYTO_USER_TOKEN --value … --is-literal`); a dead one logs `kyto user-account session rejected` at boot.

## Manifest sync

`bun run sync:manifest` (apps/bot) pushes `slack-manifest.json` via `apps.manifest.update`. Needs a Slack **app configuration token**, not the bot/user token: `SLACK_APP_ID`, `SLACK_CONFIG_ACCESS_TOKEN`, optional `SLACK_CONFIG_REFRESH_TOKEN`. Scopes live in `slack-manifest.json` — update it when a tool needs a new one; scope changes require reinstalling the app.

## Host / deployment

- **Runs as a Coolify-managed Docker container on the `oracle` server** (Oracle Linux 9, aarch64; migrated from bare systemd to Coolify 2026-08-15 — `kyto.service` is masked, not deleted, in case of rollback). Coolify itself lives at `coolify.devansh.dino.icu` on the same box.
- **Postgres is local to the host, no TLS.** Inside the container, `127.0.0.1` is the container itself, not the host — so `DATABASE_URL` (set in Coolify's app env, not in this repo) points at Coolify's Docker bridge gateway IP instead. Postgres was opened up for this via two host-level changes (neither lives in this repo, so a fresh host needs them redone): a `pg_hba.conf` rule scoped to the `gorkie` user, `gorkie` db, and Coolify's docker subnet only (not open beyond that), and `listen_addresses = '*'` in `postgresql.conf`. `packages/db/src/client.ts` keeps `ssl: false` — do not change.
- **Built from the root `Dockerfile`** (`FROM oven/bun:1.3.14` — pin this exactly, don't float it). This replaced an initial nixpacks attempt after a real incident (2026-08-15): nixpacks' `setup.nixPkgs: ["bun"]` resolved to Bun **1.3.0**, while the host this was developed/tested on runs **1.3.14** — the version gap caused every model provider to fail identically in production with `Invalid state: ReadableStream is locked` (a client-side fetch-streaming bug, not a provider issue). Pinning the exact version in the Dockerfile fixed it outright. **Lesson: never let build tooling float Bun's version for this repo — always pin explicitly and match whatever version local dev/testing actually used.**
- The root `prepare: lefthook install` script is `lefthook install || true` (not bare) specifically so a git-less Docker build (no `.git` dir in the image) doesn't fail the whole `bun install` step — this is a repo-level fix, not a build-tool flag, so `bun install` works unmodified in any environment, container or not. `bun install` runs at the Dockerfile's `WORKDIR /app` (repo root), so workspace packages resolve normally; start command is `bun run --cwd apps/bot start`.
- **The Dockerfile copies the workspace manifests, installs, THEN copies the source** (2026-10-16): with `COPY . .` first, every commit invalidated the `bun install` layer. **A new workspace package needs its `package.json` added to that COPY list**, or the install misses it. `.dockerignore` keeps `.git` and any `node_modules` out of the context (a local one would overwrite the installed tree).
- **Push to `main` auto-redeploys on Orchard only when it touches the image's files** (watch paths: `apps/**`, `packages/**`, `tooling/**`, `Dockerfile`, `.dockerignore`, `package.json`, `bun.lock`, `bunfig.toml`, `tsconfig.json`; set with `enable_auto_deploy`, 2026-11-11). Docs, `.agents`, `.claude`, CI and other root-level dev files no longer restart kyto. A new file outside these paths that the bot reads at runtime must be added to the list, or it ships without a rebuild.
- **`NODE_ENV=production` on the deployment (2026-11-17; it had been `development`).** The logger then writes each entry as one JSON line to stdout, which Orchard's log store parses for `level`; there is no pino-pretty and no per-boot file under `apps/bot/logs/`, so read logs with `get_deployment_logs`/`search_logs`, not inside the pod. In development, `Bun.serve` also answered `/bun:info` (Bun, OS and kernel versions) on the public sites host and served Bun's error page, error message and source included, when a handler threw. The build is unaffected: `bun install` keeps devDependencies unless given `--production`.
- **Published sites need the `kyto-sites` persistent volume at `/var/kytosites`** (`SITES_ROOT`; added 2026-10-03 with the `coolify` CLI on this box: `coolify app storage create <uuid> --type persistent --name kyto-sites --mount-path /var/kytosites`). Without it every redeploy wiped every site while its `sites` row survived. Anything else written to the container's disk is lost on deploy too.
- **`gh` is NOT in the Oracle Linux repos**; install it from GitHub's official RPM repo, or authenticate git pushes with a PAT credential instead.

## The proxy list (2026-12-23)

The host's crontab runs `tooling/host/push-proxies.py` at :50, after the scan in `~/proxy` (his own project, :05). It picks the 10 best and 100 random ones from outside the top 100, those that carry a login included (owner's call 2026-12-24), and writes `/var/kytosites/.proxies.json` in the pod through `kubectl exec` (a dotfile: the sites server never serves it). Log: `~/proxy/logs/kyto-push.log`. A scan that is still running leaves the previous list in place, and `getProxies` tells kyto when it was checked.

## The emoji index (2026-12-24)

`tooling/host/index-emoji.py` runs from the host's crontab at 04:20 IST with its own Python (`~/.cache/kyto-emoji/venv`, Pillow; the pod has no image library). It lists the emoji through the pod's bot token, looks only at new or changed ones, and writes `/var/kytosites/.emoji-index.tsv` in the pod for `matchEmoji`. A first run over all ~69k takes about 15 minutes. Log: `~/.cache/kyto-emoji/index.log`.

## Hosted apps: the server side (2026-12-24)

- **Project** "Kyto hosts stuff" on the self-hosted Orchard (`b85a4ba7-5e13-4503-9601-1dd69515ae87`, namespace `gmail-kyto-hosts-stuff-e71b8b`). kyto signs in as its OWN Orchard account, a member of that project only; its token (scope `deploy`, limited to the project) is `HOSTING_ORCHARD_TOKEN` on kyto's deployment, with `HOSTING_ORCHARD_PROJECT`. Orchard ends every token after 90 days at most (this one on 2027-03-23): kyto DMs the owner when it stops working. The account is `kyto@agentmail.to` with no password: Orchard emails a code, which lands in that inbox's spam folder. A project member, not an organization of its own: the caps and gVisor hang on this one project's namespace, and an organization would let kyto make projects without them.
- **`tooling/host/hosting.yaml`** (applied by hand with `kubectl apply -f`): RuntimeClass `gvisor`, the 1 CPU / 2 GB / 5 GB quota, and a small webhook in namespace `kyto-hosting` that puts gVisor on the project's pods and the `kyto-hosted` storage class on its volumes. Orchard's own switch (`tenantSandbox`) would move every app on the server to gVisor; the owner's stay on runc. The webhook fails closed: with it down, hosted apps don't start, nothing else is affected.
- **`tooling/host/hosted-disks.sh`**: five 1 GB file-backed volumes in `/var/lib/kyto-hosted`, because the cluster's own storage has no size limit. Installed as `/usr/local/sbin/kyto-hosted-disks`, in root's crontab at boot and every 15 minutes (it empties the disk of a deleted app). Changed the script? Install it again.
- **HTTPS**: `*.kyto.devanshx.com` is a name on the shared wildcard certificate `wildcard-devanshx` (namespace `traefik`).

## Debugging "kyto isn't responding"

- Runs as a **Coolify-managed Docker container** — there is no host process to `systemctl restart` anymore (`kyto.service` is masked). Logs: Coolify dashboard → kyto → Logs, or `docker logs <container-name>` on the oracle server (container name changes per deploy — `docker ps --filter name=kyto` or check the Coolify dashboard for the current one). Two unrelated Slack apps run alongside it as separate Coolify apps (`slack-ai-helper`, `hackclub-ai-status-bot`) — different tokens, no interference.
- **Never hand-launch a second copy, on the host or anywhere else.** Each process opens its own Socket Mode connection and Slack delivers each event to only ONE, so a stray instance silently steals ~half the mentions. Diagnose with the `hello` frame's `num_connections` (throwaway socket via `apps.connections.open`) — should be **1**.
- **Slash commands work but @mentions/DMs don't = Event Subscriptions are off.** Socket Mode routes slash commands, interactivity, and events independently; if the **Enable Events** master toggle is off (it silently turned off once), `slash_commands` still deliver while events deliver nothing. Re-enable it. Slack also turns it off ITSELF (and emails "There's an issue with kyto") when no Socket Mode client is connected for hours — so first check the container is actually running (Coolify status `exited`), redeploy, THEN re-enable.
- **Pushes reach Coolify through the GitHub App `devansh-github-coolify` ONLY — never add a repo webhook too.** Until 2026-10-14 the repo also had a manual webhook (`/webhooks/source/github/events/manual`), so every push arrived twice; Coolify's "already queued for this commit" check is read-then-insert with no lock, and when both arrived in the same second (2026-10-08, 2026-10-13) two deployments of one commit ran and each one's cleanup stopped the other's new container, leaving nothing running while both said "finished". The manual hook was deleted. After a push, confirm exactly one kyto container is up.
- **Coolify (4.3.23) never alerts when an app container stops, and never restarts one its own deploy stopped** — its "status change" toggle only covers the proxy and restart-limit events. A host watchdog fills the gap: `kyto-watchdog.timer` (every 2 min) runs `/usr/local/bin/kyto-watchdog.sh`, which posts to Coolify's own Slack webhook (decrypted via `artisan tinker`, never stored) when kyto has 0 or ≥2 running containers for 3 checks in a row, and once more on recovery. On 0 it also queues ONE redeploy per outage through `queue_application_deployment` in `artisan tinker` (no API token stored), skipped while a deployment is queued/in progress; the alert says whether it did. Duplicates are only alerted, never auto-stopped. State in `/var/lib/kyto-watchdog/` (`redeployed` marks the outage's attempt, cleared on recovery). Deploy-success Slack notifications are off (owner's call 2026-10-09); failures stay on.
- **Zombie socket**: a dropped WSS can stay TCP-`ESTAB` with a stuck send-queue (`ss -tnp | grep :443` shows non-zero Send-Q) while delivering nothing. Restarting the container fixes it — `rebuild_deployment` on Orchard (a no-op commit outside the watch paths no longer redeploys).

## Branches

**`main` is the branch actually deployed** (`kyto.service` tracks what's checked out here). `rebuild-on-upstream` is a dead Pi-era branch — `main` is a strict superset (audited 2026-07-09), except its `MAX_RECURRING_RUNS = 20` auto-cancel, deliberately NOT ported (it would silently kill existing "forever" reminders).

## Database notes

New tables/columns are pushed with one-off SQL — `drizzle-kit push` prompts interactively (a rename decision) and hangs in a non-TTY shell. Use `ALTER TABLE … ADD COLUMN IF NOT EXISTS` / `CREATE TABLE IF NOT EXISTS`; `db:generate`/`db:push` work for a human at the CLI. `authorization` is reserved — quote it in DDL. `sandbox_sessions` is **orphaned scaffolding**; `thread_sandboxes` is live.

Live as of 2026-08-21 (channel-scoped config): `channel_groups(id, name UNIQUE,
created_by, created_at)`, `channel_group_channels(group_id, channel_id, added_by,
added_at, PK(group_id, channel_id))` + an index on `channel_id`,
`mcp_server_shares(id, server_id, shared_by, scope_kind, scope_id, created_at)`
with `UNIQUE(server_id, scope_kind, scope_id)` + an index on
`(scope_kind, scope_id)`, and `memories.scope_kind` / `memories.scope_id` +
an index on the pair. A `UNIQUE` constraint has no `IF NOT EXISTS` form — re-run
the DDL and swallow "already exists".

## The `github_contributions` table (2026-10-11)

The ledger behind third-party PRs/issues/comments (`lib/github/contributions.ts`): one row per posted (`opened`, later `merged`/`closed`) or review-refused (`refused`, with `reason`) contribution. The daily caps count it; PR rows are re-checked on GitHub lazily to settle `merged`/`closed`. Created by hand:

```sql
CREATE TABLE IF NOT EXISTS github_contributions (id serial PRIMARY KEY, user_id text NOT NULL, repo text NOT NULL, kind text NOT NULL, outcome text NOT NULL, number integer, thread_id text, reason text, created_at timestamptz NOT NULL DEFAULT now(), resolved_at timestamptz);
CREATE INDEX IF NOT EXISTS github_contributions_user_idx ON github_contributions (user_id, created_at);
CREATE INDEX IF NOT EXISTS github_contributions_kind_idx ON github_contributions (kind, created_at);
ALTER TABLE github_contributions OWNER TO gorkie;
```

Not erased by "Your data", like `github_repos`/`github_trust`: it's an abuse ledger (erasing would reset a cap or a pause), and every row points at something already public on GitHub.

## The `nps_surveys` / `nps_responses` tables (2026-10-29)

Behind the NPS survey tools (TOOLS.md). Applied 2026-10-29 from the pod (no `psql` there: `bun` + the `postgres` client in `packages/db`), as the app's own role, which already owns every table — no `OWNER TO` needed:

```sql
CREATE TABLE IF NOT EXISTS nps_surveys (id serial PRIMARY KEY, channel_id text NOT NULL, message_ts text, question text NOT NULL, created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), closes_at timestamptz NOT NULL, closed_at timestamptz);
CREATE INDEX IF NOT EXISTS nps_surveys_channel_idx ON nps_surveys (channel_id);
CREATE TABLE IF NOT EXISTS nps_responses (survey_id integer NOT NULL REFERENCES nps_surveys(id) ON DELETE CASCADE, user_id text NOT NULL, score integer NOT NULL, comment text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (survey_id, user_id));
CREATE INDEX IF NOT EXISTS nps_responses_user_idx ON nps_responses (user_id);
```

`nps_responses` is erased per person by "Your data"; `nps_surveys` rows are a channel's, not a person's.

## The `channel_anchors` table (2026-10-30)

One anchored poll/survey per channel (TOOLS.md). Applied from the pod as the app's role:

```sql
CREATE TABLE IF NOT EXISTS channel_anchors (channel_id text PRIMARY KEY, kind text NOT NULL, message_ts text NOT NULL, survey_id integer, created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
```

## App Home layout (2026-12-18)

`buildHomeView` (`features/customizations/views.ts`) opens with what kyto can do, then FIVE groups, each a `divider` + `header` (`groupHeader`): **you** (instructions, reply footer), **models** (ChatGPT, keys, mode; only with BYOK on), **connections** (Slack account, MCP servers, channel groups), **channels & reminders**, **your data**, plus **owner** (identity) for the owner. A final filter drops every divider that doesn't open a group, so a section added anywhere inherits the grouping; put it in the group it belongs to rather than adding a new one (`home-shape.test.ts` pins the outline).

## Owner dashboard

`lib/dashboard/`, mounted on the **sites** Bun.serve at **`/_dashboard`** (shares `SITES_PUBLIC_HOST`; the sites name regex can't produce `_dashboard`, so no collision). Server-rendered HTML, no client framework or external assets.

- **Gated on `DASHBOARD_PASSWORD`** (min 12 chars). Unset = the route returns null and the sites server falls through, as if never mounted.
- One password stands between the public internet and a privilege grant: constant-time compare, **global lockout after 8 failures** (one legitimate user, so a global lock costs nothing and no per-IP bookkeeping can be spoofed), in-memory sessions (12h), `HttpOnly; Secure; SameSite=Strict` cookie, **per-session CSRF token on every mutation**.
- Two jobs: **promote a memory to global** (read the body first — it becomes prompt text on everyone's turns) and **grant/revoke GitHub trust**, incl. queued `github_requests`.
- **Approving a GitHub request grants trust and stops there** — it does NOT replay the command (composed by a model in a thread that has since moved on; re-running it blind turns a click into an action nobody reviewed). The person asks kyto again.

## The `coding_warnings` table (2026-09-26)

```sql
CREATE TABLE IF NOT EXISTS coding_warnings (
  user_id text PRIMARY KEY,
  warned_at timestamptz NOT NULL
);
ALTER TABLE coding_warnings ADD COLUMN IF NOT EXISTS count integer NOT NULL DEFAULT 1; -- 2026-09-29
ALTER TYPE reminder_recurrence ADD VALUE IF NOT EXISTS 'cron'; -- 2026-10-08
ALTER TABLE reminders ADD COLUMN IF NOT EXISTS cron_expression text; -- 2026-10-08
ALTER TABLE reminders ADD COLUMN IF NOT EXISTS timezone text; -- 2026-10-08
CREATE TABLE IF NOT EXISTS memory_curations (id serial PRIMARY KEY, author text NOT NULL, ran_at timestamptz NOT NULL DEFAULT now(), changes jsonb NOT NULL); -- 2026-10-08
CREATE INDEX IF NOT EXISTS memory_curations_author_idx ON memory_curations (author); -- 2026-10-08
CREATE TABLE IF NOT EXISTS site_views (site text NOT NULL, day date NOT NULL, path text NOT NULL, views integer NOT NULL DEFAULT 0, PRIMARY KEY (site, day, path)); -- 2026-10-08
CREATE TABLE IF NOT EXISTS site_hits (day date NOT NULL, ip text NOT NULL, site text NOT NULL, requests integer NOT NULL DEFAULT 0, PRIMARY KEY (day, ip, site)); -- 2026-10-08
CREATE TABLE IF NOT EXISTS thread_model_choices (thread_id text PRIMARY KEY, model text, reasoning_effort text, updated_by text NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()); -- 2026-10-10
ALTER TABLE thread_model_choices ADD COLUMN IF NOT EXISTS model_set_by text; -- 2026-10-10
CREATE TABLE IF NOT EXISTS message_revisions (id serial PRIMARY KEY, channel text NOT NULL, root_ts text NOT NULL, message_ts text NOT NULL, user_id text NOT NULL, kind text NOT NULL, text text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()); -- 2026-10-11
CREATE INDEX IF NOT EXISTS message_revisions_thread_idx ON message_revisions (channel, root_ts); -- 2026-10-11
CREATE TABLE IF NOT EXISTS turn_timings (id serial PRIMARY KEY, thread_id text NOT NULL, message_ts text NOT NULL, outcome text, total_ms integer NOT NULL, timing jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()); -- 2026-10-11
CREATE INDEX IF NOT EXISTS turn_timings_thread_idx ON turn_timings (thread_id, created_at); -- 2026-10-11
CREATE TABLE IF NOT EXISTS debug_snapshots (id text PRIMARY KEY, thread_id text NOT NULL, created_by text NOT NULL, body jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()); -- 2026-10-11
CREATE TABLE IF NOT EXISTS model_spend (id serial PRIMARY KEY, source text NOT NULL, provider text NOT NULL, model text NOT NULL, effort text, thread_id text, cost_usd double precision, input_tokens integer NOT NULL, cache_read_tokens integer NOT NULL, cache_write_tokens integer NOT NULL, output_tokens integer NOT NULL, created_at timestamptz NOT NULL DEFAULT now()); -- 2026-10-11, owned by gorkie
CREATE INDEX IF NOT EXISTS model_spend_created_idx ON model_spend (created_at); -- 2026-10-11
CREATE INDEX IF NOT EXISTS model_spend_thread_idx ON model_spend (thread_id); -- 2026-10-14, thread-scoped !spend
ALTER TABLE inflight_turns ADD COLUMN IF NOT EXISTS effects jsonb NOT NULL DEFAULT '[]'::jsonb; -- 2026-10-11
ALTER TYPE reminder_recurrence ADD VALUE IF NOT EXISTS 'event'; -- 2026-10-11
ALTER TYPE reminder_recurrence ADD VALUE IF NOT EXISTS 'once'; -- 2026-12-23, one-time reminders in kyto's own scheduler
ALTER TABLE user_model_credentials ADD COLUMN IF NOT EXISTS reasoning_effort text; -- 2026-10-17, a BYOK key's own effort (#95)
CREATE TABLE IF NOT EXISTS reminder_event_marks (reminder_id text NOT NULL REFERENCES reminders(id) ON DELETE CASCADE, key text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (reminder_id, key)); -- 2026-10-17, threshold reminders fire once per message/thread
ALTER TABLE reminders ADD COLUMN IF NOT EXISTS trigger jsonb; ALTER TABLE reminders ADD COLUMN IF NOT EXISTS webhook_secret text; ALTER TABLE reminders ADD COLUMN IF NOT EXISTS last_fired_at timestamptz; -- 2026-10-11
ALTER TABLE thread_model_choices ADD COLUMN IF NOT EXISTS memory_mode text; -- 2026-10-11
ALTER TABLE user_model_credentials ADD COLUMN IF NOT EXISTS max_output_tokens integer; -- 2026-10-12
ALTER TABLE user_mcp_servers ADD COLUMN IF NOT EXISTS oauth text; -- 2026-10-13 (applied)
```

The anti-coding gate's ledger: the last catch and how many in a row (each
within 24h of the previous; a longer gap resets to 1). Catches 1-3 are
warnings, the 4th and later a 1-hour ban. `recordCodingWarning` increments and
returns the count in one statement. A `Date` inside a raw `sql` fragment is NOT
serialized by the driver — pass `toISOString()` with a `::timestamptz` cast.

## The `inflight_turns` table (2026-09-29)

```sql
CREATE TABLE IF NOT EXISTS inflight_turns (
  thread_id text PRIMARY KEY, message_id text NOT NULL, user_id text NOT NULL,
  status text NOT NULL DEFAULT 'running', instance_id text NOT NULL,
  resumed boolean NOT NULL DEFAULT false,
  started_at timestamptz NOT NULL DEFAULT now(),
  heartbeat_at timestamptz NOT NULL DEFAULT now()
);
```

## `user_customizations.model_mode` (2026-09-29)

```sql
ALTER TABLE user_customizations ADD COLUMN IF NOT EXISTS model_mode text;
```

## The `opt_ins` table (2026-09-29)

```sql
CREATE TABLE IF NOT EXISTS opt_ins (
  user_id text PRIMARY KEY,
  accepted_at timestamptz NOT NULL DEFAULT now()
);
```

## The `reply_feedback` table (2026-09-29)

```sql
CREATE TABLE IF NOT EXISTS reply_feedback (
  channel_id text NOT NULL, message_ts text NOT NULL, user_id text NOT NULL,
  thread_id text NOT NULL, rating text NOT NULL, comment text, model text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, message_ts, user_id)
);
```

## The `banned_users` table (2026-08-14)

```sql
CREATE TABLE IF NOT EXISTS banned_users (
  user_id text PRIMARY KEY,
  reason text NOT NULL,
  expires_at timestamptz,
  banned_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
```

One row per banned user, replaced on a re-ban and deleted on an unban — a ban is
a current state, not a history, so there is deliberately no record of who has
ever been banned. `expires_at` null means indefinite; an expired row simply stops
applying (`listBans` filters on it), so nothing sweeps it.

## The `notebooks` table (2026-10-02)

```sql
CREATE TABLE IF NOT EXISTS notebooks (
  scope text PRIMARY KEY,               -- 'global' or a Slack channel id
  content text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);
```

kyto's notebooks, written only by kevinton (`lib/notebooks.ts`). "Your data"
erase deletes the person's DM-with-the-app notebook; shared-channel and global
ones are derived from everyone and stay.

## `code_channels`: native code channels (2026-10-10)

```sql
ALTER TABLE code_channels ADD COLUMN IF NOT EXISTS native boolean NOT NULL DEFAULT false;
ALTER TABLE code_channels ADD COLUMN IF NOT EXISTS origin_thread_id text;
ALTER TABLE code_channels ADD COLUMN IF NOT EXISTS canvas_views jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE user_slack_grants ADD COLUMN IF NOT EXISTS skip_confirm boolean NOT NULL DEFAULT false; -- 2026-11-03, a person waived the confirm click for acting as them
ALTER TABLE reminders ADD COLUMN IF NOT EXISTS as_user_approval text NOT NULL DEFAULT 'ask'; -- 2026-11-03, may a job act as its creator
CREATE TABLE IF NOT EXISTS as_user_requests (id text PRIMARY KEY, user_id text NOT NULL, reminder_id text, payload jsonb NOT NULL, summary text NOT NULL, status text NOT NULL DEFAULT 'pending', card_channel text, card_ts text, created_at timestamptz NOT NULL DEFAULT now(), decided_at timestamptz); CREATE INDEX IF NOT EXISTS as_user_requests_user_idx ON as_user_requests (user_id); -- 2026-11-03
```

Applied 2026-10-10 (`sudo -u postgres psql gorkie`). The four rows from before
are the old user-account/Datadog channels: Datadog is their agent, not kyto,
so they stay `native = false` (ordinary) — `agents.*` calls would be refused
there. Native code channels need the app's `code_channels:manage` scope and
`features.code_channels` in `slack-manifest.json`; until the app is
reinstalled with them, `create` reports Slack's `missing_scope` in words.

- **Kevinton's `git clone` works in production** (the GitHub proxy knows the token); the same clone from a script on another host fails, which is not a bug.
