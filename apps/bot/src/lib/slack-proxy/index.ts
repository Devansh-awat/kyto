import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { slack } from '@/lib/chat';
import logger from '@/lib/logger';
import {
  mayReadChannel,
  PRIVATE_CHANNEL_REFUSAL,
} from '@/lib/slack/channel-access';
import { searchChannelDirectory } from '@/lib/slack/channel-links';
import { readRefusal } from '@/lib/slack/rule-tags';
import { mapConcurrent } from '@/lib/utils/concurrency';

const CHECKS_AT_ONCE = 8;

// A host-side, READ-ONLY Slack proxy the sandbox can call so a script can batch
// Slack reads (e.g. "who is in the most channels") without N LLM round-trips —
// and without the bot token ever entering the sandbox. The sandbox authenticates
// with a per-turn secret; the proxy attaches the real token and forwards ONLY
// the allow-listed read methods. Even a leaked per-turn secret can therefore
// never post, delete, or mutate anything.

// Read-only Web API methods. Deliberately excludes every write/admin method
// (chat.*, conversations.invite/kick/archive, files upload, admin.*, etc.).
const READ_ONLY_METHODS = new Set<string>([
  'auth.test',
  'bookmarks.list',
  'conversations.history',
  'conversations.info',
  'conversations.members',
  'conversations.replies',
  'conversations.list',
  'emoji.list',
  'pins.list',
  'reactions.get',
  'reactions.list',
  'team.info',
  'team.profile.get',
  'usergroups.list',
  'usergroups.users.list',
  'users.conversations',
  'users.getPresence',
  'users.info',
  'users.list',
  'users.lookupByEmail',
  'users.profile.get',
]);

// Methods that return message content, gated by the channel's RFC 2i tags.
const CONTENT_METHODS = new Set<string>([
  'conversations.history',
  'conversations.replies',
  'pins.list',
  'reactions.get',
]);

// Not a Slack method: `slack channels` is answered from kyto's own directory
// of public channels (lib/slack/channel-links), with no Slack call (#132).
const DIRECTORY_METHOD = 'kyto.channels';
const DIRECTORY_DEFAULT_LIMIT = 500;
const DIRECTORY_MAX_LIMIT = 5000;
const directoryArgs = z.object({
  in_purpose: z.boolean().optional(),
  limit: z.number().int().positive().optional(),
  query: z.string().optional(),
});

// Where the proxy is mounted on the public sites server.
const SLACK_PROXY_PREFIX = '/_slackapi/';

// Twelve hours, like the GitHub proxy's: a backstop only, since every caller
// revokes its token at the end of its turn. At an hour a long build turn lost
// Slack access partway through (#366).
const PROXY_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

// Slack calls one turn's sandbox may make. A script paging every channel's
// history in a loop would otherwise run the app into Slack's rate limits, which
// are shared with every other turn and with kyto's own replies.
const SLACK_CALL_BUDGET = 300;
const BUDGET_METHOD = 'kyto.budget';

interface ProxyToken {
  calls: number;
  /** The turn's own channel: always readable. */
  channelId?: string;
  expiry: number;
  /** The turn's own thread: the one an RFC 2i `no-agent-reads` channel
   * still lets kyto read when invoked there. */
  threadTs?: string;
  /** Whom reads are made for — the private-channel rule is checked against them. */
  userId?: string;
}

// Per-turn secrets. In-memory only; a restart invalidates all (turns don't
// survive restarts anyway).
const tokens = new Map<string, ProxyToken>();

/** Mint a per-turn proxy secret valid for the turn (bounded by a TTL). */
export function registerProxyToken({
  channelId,
  threadTs,
  userId,
}: {
  channelId?: string;
  threadTs?: string;
  userId?: string;
}): string {
  const secret = randomBytes(24).toString('base64url');
  tokens.set(secret, {
    calls: 0,
    channelId,
    expiry: Date.now() + PROXY_TOKEN_TTL_MS,
    threadTs,
    userId,
  });
  return secret;
}

export function revokeProxyToken(secret: string | undefined): void {
  if (secret) {
    tokens.delete(secret);
  }
}

function liveToken(secret: string | undefined): ProxyToken | undefined {
  if (!secret) {
    return;
  }
  const token = tokens.get(secret);
  if (!token) {
    return;
  }
  if (Date.now() > token.expiry) {
    tokens.delete(secret);
    return;
  }
  return token;
}

// Methods whose result lists conversations or items from many conversations:
// entries the requester may not read are dropped from the answer.
const LISTING_METHODS = new Set(['conversations.list', 'users.conversations']);

const conversationSchema = z.looseObject({
  id: z.string().optional(),
  is_im: z.boolean().optional(),
  is_mpim: z.boolean().optional(),
  is_private: z.boolean().optional(),
});
const reactionItemSchema = z.looseObject({ channel: z.string().optional() });

function isPublicListing(entry: object): boolean {
  const parsed = conversationSchema.safeParse(entry);
  return (
    parsed.success &&
    parsed.data.is_private === false &&
    parsed.data.is_im !== true &&
    parsed.data.is_mpim !== true
  );
}

async function readableOnly<T extends { channel?: string; id?: string }>({
  entries,
  key,
  token,
}: {
  entries: T[];
  key: 'channel' | 'id';
  token: ProxyToken;
}): Promise<T[]> {
  const readable = async (entry: T): Promise<boolean> => {
    const channelId = entry[key];
    // A listing entry Slack itself marks public is readable by anyone in the
    // workspace. Probing each one with conversations.info, one at a time, made
    // `conversations.list` of public channels time out before it answered
    // (#132); only the rest still need the asker's membership checked.
    if (channelId && isPublicListing(entry)) {
      return true;
    }
    return Boolean(
      channelId &&
        (await mayReadChannel({
          askerUserId: token.userId,
          channelId,
          currentChannelId: token.channelId,
        }))
    );
  };
  const kept = await mapConcurrent({
    items: entries,
    limit: CHECKS_AT_ONCE,
    run: readable,
  });
  return entries.filter((_, index) => kept[index]);
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
    status,
  });
}

/**
 * Handle a request to the Slack proxy, or return null if the path isn't ours
 * (so the caller falls through to normal static-site serving). Only reachable
 * over the public sites host; every call is secret-gated and method-gated.
 */
export async function handleSlackProxy(
  request: Request,
  pathname: string
): Promise<Response | null> {
  if (!pathname.startsWith(SLACK_PROXY_PREFIX)) {
    return null;
  }
  if (request.method !== 'POST') {
    return json({ error: 'method_not_allowed', ok: false }, 405);
  }
  const auth = request.headers.get('authorization') ?? '';
  const secret = auth.replace(/^Bearer\s+/iu, '').trim();
  const token = liveToken(secret);
  if (!token) {
    return json({ error: 'unauthorized', ok: false }, 401);
  }
  let method: string;
  try {
    method = decodeURIComponent(pathname.slice(SLACK_PROXY_PREFIX.length));
  } catch {
    return json({ error: 'invalid_method', ok: false }, 400);
  }
  // What is left of the turn's call budget, so a long walk can plan to fit
  // it instead of being cut off by turn_budget_exceeded halfway (#284).
  if (method === BUDGET_METHOD) {
    return json(
      {
        left: Math.max(0, SLACK_CALL_BUDGET - token.calls),
        limit: SLACK_CALL_BUDGET,
        ok: true,
        used: token.calls,
      },
      200
    );
  }
  if (method === DIRECTORY_METHOD) {
    let raw: unknown;
    try {
      raw = JSON.parse((await request.text().catch(() => '')) || '{}');
    } catch {
      return json({ error: 'invalid_json_body', ok: false }, 400);
    }
    const parsed = directoryArgs.safeParse(raw);
    if (!parsed.success) {
      return json({ error: 'invalid_arguments', ok: false }, 400);
    }
    return json(
      {
        ok: true,
        ...searchChannelDirectory({
          inPurpose: parsed.data.in_purpose ?? false,
          limit: Math.min(
            parsed.data.limit ?? DIRECTORY_DEFAULT_LIMIT,
            DIRECTORY_MAX_LIMIT
          ),
          query: parsed.data.query ?? '',
        }),
      },
      200
    );
  }
  if (!READ_ONLY_METHODS.has(method)) {
    return json({ error: `method_not_allowed: ${method}`, ok: false }, 403);
  }
  token.calls += 1;
  if (token.calls > SLACK_CALL_BUDGET) {
    return json(
      {
        error: `turn_budget_exceeded: this turn already made ${SLACK_CALL_BUDGET} Slack calls. Narrow the query (in:#channel, a date range, fewer pages) instead of reading more.`,
        ok: false,
      },
      429
    );
  }
  let args: Record<string, unknown> = {};
  const rawBody = await request.text().catch(() => '');
  if (rawBody.trim()) {
    try {
      args = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return json({ error: 'invalid_json_body', ok: false }, 400);
    }
  }
  // The same rule the read tools apply: a private channel or DM other than the
  // turn's own is readable only for a member of it.
  const target = args.channel ?? args.channel_id;
  if (
    typeof target === 'string' &&
    !(await mayReadChannel({
      askerUserId: token.userId,
      channelId: target,
      currentChannelId: token.channelId,
    }))
  ) {
    return json({ error: PRIVATE_CHANNEL_REFUSAL, ok: false }, 403);
  }
  // RFC 2i `no-agent-reads`: no message content from a tagged channel (its
  // info, members and listing entries are metadata and stay readable).
  if (typeof target === 'string' && CONTENT_METHODS.has(method)) {
    const refusal = await readRefusal({
      channelId: target,
      currentChannelId: token.channelId,
      currentThreadTs: token.threadTs,
      threadTs:
        method === 'conversations.replies' && typeof args.ts === 'string'
          ? args.ts
          : undefined,
    });
    if (refusal) {
      return json({ error: refusal, ok: false }, 403);
    }
  }
  try {
    const result = z
      .looseObject({ channels: z.unknown(), items: z.unknown() })
      .partial()
      .parse(
        // A public channel the app isn't in answered `not_in_channel`, so a
        // sandbox script surveying help channels read only the few kyto had
        // joined (2026-12-19). Retried as kyto's user account, public only.
        await (typeof target === 'string' && CONTENT_METHODS.has(method)
          ? slack.readPublicChannel({
              channel: target,
              read: (client) => client.apiCall(method, args),
            })
          : slack.webClient.apiCall(method, args))
      );
    if (LISTING_METHODS.has(method) && Array.isArray(result.channels)) {
      result.channels = await readableOnly({
        entries: z.array(conversationSchema).parse(result.channels),
        key: 'id',
        token,
      });
    }
    if (method === 'reactions.list' && Array.isArray(result.items)) {
      result.items = await readableOnly({
        entries: z.array(reactionItemSchema).parse(result.items),
        key: 'channel',
        token,
      });
    }
    return json(result, 200);
  } catch (error) {
    logger.warn({ err: error, method }, '[slack-proxy] call failed');
    return json(
      {
        error: error instanceof Error ? error.message : 'call_failed',
        ok: false,
      },
      502
    );
  }
}

/** The allow-listed method names (for tool/prompt documentation). */
export const readOnlySlackMethods = (): string[] =>
  [...READ_ONLY_METHODS].sort();

/** Env that points a sandbox command at the proxy. Re-sent on every command, so
 * a resumed sandbox never carries a stale (revoked) token from an older turn. */
export function slackProxyEnv(
  secret: string,
  publicHost: string
): Record<string, string> {
  return {
    KYTO_SLACK_PROXY: `https://${publicHost}/_slackapi`,
    KYTO_SLACK_PROXY_TOKEN: secret,
  };
}

/**
 * Installs `slack <method> [jsonArgs]` as a real executable on PATH, with two
 * subcommands: `slack history` pages one channel's history into a local file
 * and prints only its coverage (#122: "index the whole channel" was a
 * hand-written paging script every time, and its 12k-char stdout cap hid the
 * messages), and `slack channels` searches kyto's public-channel directory
 * (#132). ANY
 * command in the sandbox can query Slack read-only — the plain `bash` tool and a
 * recurring `bash` reminder, not just the `slackScript` tool (which used to
 * prepend the helper as a shell function, making it invisible everywhere else).
 *
 * It reads the proxy URL and token from the environment at call time, which is
 * what lets a sandbox outlive any single turn's token: each command is handed a
 * fresh one. Idempotent — this reruns on every materialization.
 */
export function slackHelperInstall(): string {
  return `cat > /usr/local/bin/slack <<'KYTO_SLACK_HELPER'
#!/usr/bin/env bash
set -euo pipefail

# Every method the host-side proxy will forward. Checked here as well as there,
# so a wrong guess costs a local error naming the alternatives instead of a
# round trip that comes back as a bare 403.
METHODS="${readOnlySlackMethods().join(' ')}"

usage() {
  cat <<'KYTO_SLACK_USAGE'
slack — query the Slack Web API, READ-ONLY, through kyto's host-side proxy.

  usage:  slack <api.method> ['<json arguments>']
          slack channels [name substring] [--purpose] [--limit N]
          slack history <channel id> [--limit N | --all] [--since 5h|3d|YYYY-MM-DD] [--threads] [--max-threads N]

  channels  every PUBLIC channel in the workspace, from kyto's own directory
            (kept current from Slack's channel events; no Slack calls). Prints
            JSON: total (all public channels), matched, complete (false while
            the directory is still loading after a restart) and channels
            [{id,name,members,created,purpose}], first --limit (default 500)
            by name. --purpose also matches the substring in the purpose.
  history   pages one channel's history (and with --threads each thread's
            replies) into /tmp/slack-history/<channel>.jsonl, oldest first,
            and prints ONLY a coverage summary: count, oldest/newest, whether
            the channel was exhausted, and why it stopped. Search the file
            with python/grep/jq afterwards; don't print it all.

  Otherwise there are NO options. This is not curl and not the official Slack CLI: the
  only arguments are an API method name and, optionally, ONE single-quoted JSON
  object. It prints the raw JSON response on stdout.

  examples:
    slack auth.test
    slack conversations.replies '{"channel":"C0123","ts":"1710818631.730789"}'
    slack conversations.list '{"limit":1000,"types":"public_channel"}' | jq '.channels | length'
    slack users.info '{"user":"U0123"}' | jq -r '.user.profile.real_name'

  paging:   pass .response_metadata.next_cursor back as {"cursor":"..."}
  writing:  impossible. Posting, editing, deleting and every admin method are
            not proxied at all, and the Slack token is not in this sandbox.

  methods:
KYTO_SLACK_USAGE
  printf '    %s\\n' $METHODS
}

if [ "\${1:-}" = "history" ]; then
  shift
  exec python3 /usr/local/lib/kyto/slack-history "$@"
fi

if [ "\${1:-}" = "channels" ]; then
  shift
  query=""; limit=""; purpose=false
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --purpose) purpose=true ;;
      --limit) limit="\${2:-}"; shift ;;
      -*) echo "slack channels: unknown option '$1'" >&2; exit 2 ;;
      *) query="$1" ;;
    esac
    shift
  done
  case "$limit" in ''|*[!0-9]*) limit=500 ;; esac
  if [ -z "\${KYTO_SLACK_PROXY:-}" ] || [ -z "\${KYTO_SLACK_PROXY_TOKEN:-}" ]; then
    echo '{"ok":false,"error":"slack proxy is not available in this context"}' >&2
    exit 1
  fi
  body=$(QUERY="$query" LIMIT="$limit" PURPOSE="$purpose" python3 -c 'import json,os;print(json.dumps({"query":os.environ["QUERY"],"limit":int(os.environ["LIMIT"]),"in_purpose":os.environ["PURPOSE"]=="true"}))')
  curl -sS --max-time 60 -X POST "$KYTO_SLACK_PROXY/kyto.channels" \\
    -H "Authorization: Bearer $KYTO_SLACK_PROXY_TOKEN" \\
    -H 'Content-Type: application/json' \\
    -d "$body"
  printf '\\n'
  exit 0
fi

if [ "$#" -eq 0 ] || [ "\${1:-}" = "--help" ] || [ "\${1:-}" = "-h" ] || [ "\${1:-}" = "help" ]; then
  usage
  exit 0
fi

case "$1" in
  -*)
    echo "slack: '$1' is not an option — this command takes no flags." >&2
    usage >&2
    exit 2
    ;;
esac

method="$1"
case " $METHODS " in
  *" $method "*) ;;
  *)
    echo "slack: '$method' is not available (read-only proxy)." >&2
    echo "slack: available methods:" >&2
    printf '    %s\\n' $METHODS >&2
    exit 2
    ;;
esac

if [ "$#" -gt 2 ]; then
  echo "slack: expected at most 2 arguments, got $#. Wrap the JSON in SINGLE quotes so the shell passes it as one argument." >&2
  exit 2
fi

if [ "$#" -eq 2 ]; then body="$2"; else body='{}'; fi
case "$body" in
  '{'*'}') ;;
  *)
    echo "slack: the second argument must be a JSON object like '{\\"channel\\":\\"C0123\\"}' — got: $body" >&2
    exit 2
    ;;
esac
if command -v jq >/dev/null 2>&1 && ! printf '%s' "$body" | jq -e . >/dev/null 2>&1; then
  echo "slack: the second argument is not valid JSON: $body" >&2
  exit 2
fi

if [ -z "\${KYTO_SLACK_PROXY:-}" ] || [ -z "\${KYTO_SLACK_PROXY_TOKEN:-}" ]; then
  echo '{"ok":false,"error":"slack proxy is not available in this context"}' >&2
  exit 1
fi

# --max-time so a hung proxy fails the command instead of holding the whole turn.
curl -sS --max-time 60 -X POST "$KYTO_SLACK_PROXY/$method" \\
  -H "Authorization: Bearer $KYTO_SLACK_PROXY_TOKEN" \\
  -H 'Content-Type: application/json' \\
  -d "$body"
printf '\\n'
KYTO_SLACK_HELPER
chmod +x /usr/local/bin/slack
mkdir -p /usr/local/lib/kyto
cat > /usr/local/lib/kyto/slack-history <<'KYTO_SLACK_HISTORY'
#!/usr/bin/env python3
"""slack history - page a channel's history into a local file, read-only.

  usage:  slack history <channel id> [--limit N | --all] [--since WHEN]
                        [--threads] [--max-threads N] [--out FILE]

Writes one JSON object per message to FILE, default
/tmp/slack-history/<channel>.jsonl, as it arrives (a run cut short leaves
what it got), sorted oldest first once it finishes, and prints ONLY a
coverage summary: how many messages, the oldest/newest dates, whether the
history was exhausted, why it stopped, and per-sender counts (main messages
and thread replies, user ids). Search and summarise the FILE with
python/grep/jq afterwards instead of printing all of it.

  --limit N        newest N messages (default 1000)
  --all            page until the history is exhausted or the turn's Slack
                   call budget runs out (the summary says which)
  --since WHEN     everything since then: 5h, 3d, 2w, a UTC date, or a UTC
                   date and time (2026-12-13T15:00). No message limit
                   unless --limit is given too.
  --threads        also fetch thread replies (one call per thread). Planned
                   against the turn's call budget BEFORE it starts: when
                   there are more threads than calls left, the newest ones
                   are fetched and the summary says how many were not.
  --max-threads N  fetch at most the newest N threads
"""
import json, os, re, signal, sys, time, urllib.request, urllib.error
from concurrent.futures import ThreadPoolExecutor
from collections import Counter
from datetime import datetime, timezone

PAGE = 999
DEFAULT_LIMIT = 1000
# Calls kept back for whatever the turn does after this walk.
BUDGET_RESERVE = 10
TOP_SENDERS = 100
# Threads fetched at once: one at a time, 91 threads took 137s of round trips.
THREAD_WORKERS = 6


def usage(code):
    print(__doc__.strip(), file=sys.stderr if code else sys.stdout)
    sys.exit(code)


def call(method, args):
    proxy = os.environ.get("KYTO_SLACK_PROXY")
    token = os.environ.get("KYTO_SLACK_PROXY_TOKEN")
    if not (proxy and token):
        return {"ok": False, "error": "slack proxy is not available in this context"}
    request = urllib.request.Request(
        f"{proxy}/{method}",
        data=json.dumps(args).encode(),
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return json.loads(response.read() or b"{}")
    except urllib.error.HTTPError as error:
        try:
            return json.loads(error.read() or b"{}")
        except ValueError:
            return {"ok": False, "error": f"http {error.code}"}
    except Exception as error:  # a network blip ends the walk, reported below
        return {"ok": False, "error": str(error)}


SPAN_SECONDS = {"m": 60, "h": 3600, "d": 86400, "w": 604800}


def moment(value):
    span = re.fullmatch(r"(\\d+)(m|h|d|w)", value)
    if span:
        return time.time() - int(span[1]) * SPAN_SECONDS[span[2]]
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return (parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)).timestamp()


def day(ts):
    return datetime.fromtimestamp(float(ts), timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


def slim(message):
    out = {k: message[k] for k in ("ts", "user", "bot_id", "subtype", "thread_ts", "reply_count") if k in message}
    out["text"] = message.get("text", "")
    files = [f.get("name") for f in message.get("files", []) if f.get("name")]
    if files:
        out["files"] = files
    reactions = [{"name": r.get("name"), "count": r.get("count"), "users": r.get("users", [])} for r in message.get("reactions", [])]
    if reactions:
        out["reactions"] = reactions
    return out


state = {"messages": [], "replies": 0, "pages": 0, "threads": None, "main": Counter(), "inThreads": Counter()}


def summary(channel, out, since, exhausted, stopped, cut):
    messages = state["messages"]
    stamps = sorted(float(m["ts"]) for m in messages if m.get("ts"))
    senders = set(state["main"]) | set(state["inThreads"])
    ranked = sorted(senders, key=lambda s: -(state["main"][s] + state["inThreads"][s]))
    result = {
        "channel": channel,
        "file": out,
        "messages": len(messages),
        "threadReplies": state["replies"],
        "oldest": day(stamps[0]) if stamps else None,
        "newest": day(stamps[-1]) if stamps else None,
        "pages": state["pages"],
        "exhausted": exhausted,
        "complete": exhausted and not stopped and not (state["threads"] or {}).get("notFetched"),
        "stoppedBecause": cut or stopped,
        # user id (or bot id): main-channel messages, thread replies.
        "senders": {s: {"main": state["main"][s], "replies": state["inThreads"][s]} for s in ranked[:TOP_SENDERS]},
    }
    if len(ranked) > TOP_SENDERS:
        result["sendersNotListed"] = len(ranked) - TOP_SENDERS
    if since:
        result["since"] = day(since)
    if state["threads"] is not None:
        result["threads"] = state["threads"]
    print(json.dumps(result, indent=1))
    if not result["complete"]:
        print(
            "Not the whole channel: something was not fetched (see stoppedBecause / threads). Say so when you report on it.",
            file=sys.stderr,
        )


def sender(message):
    return message.get("user") or message.get("bot_id") or "unknown"


def main(argv):
    if not argv or argv[0] in ("-h", "--help", "help"):
        usage(0)
    channel, rest = argv[0], argv[1:]
    limit, every, since, threads, out, max_threads = None, False, None, False, None, None
    i = 0
    while i < len(rest):
        flag = rest[i]
        if flag == "--all":
            every = True
        elif flag == "--threads":
            threads = True
        elif flag in ("--limit", "--since", "--out", "--max-threads") and i + 1 < len(rest):
            value = rest[i + 1]
            i += 1
            if flag in ("--limit", "--max-threads"):
                if not value.isdigit() or int(value) < 1:
                    usage(2)
                if flag == "--limit":
                    limit = int(value)
                else:
                    max_threads = int(value)
                    threads = True
            elif flag == "--since":
                try:
                    since = moment(value)
                except ValueError:
                    usage(2)
            else:
                out = value
        else:
            print(f"slack history: unknown argument {flag!r}", file=sys.stderr)
            usage(2)
        i += 1
    # A --since window is its own limit: cut at 1000 as well, a busy channel's
    # last five hours came back short and without a single thread (#201).
    every = every or (since is not None and limit is None)
    limit = limit or DEFAULT_LIMIT
    out = out or f"/tmp/slack-history/{channel}.jsonl"
    os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
    handle = open(out, "w")

    # A bash timeout or a stop sends SIGTERM: what was fetched is on disk, and
    # the summary still says how far it got.
    def on_term(signum, frame):
        handle.flush()
        summary(channel, out, since, False, None, "killed before finishing (file is partial, unsorted)")
        sys.exit(124)

    signal.signal(signal.SIGTERM, on_term)

    messages = state["messages"]
    cursor, stopped, exhausted = None, None, False
    while True:
        args = {"channel": channel, "limit": PAGE}
        if cursor:
            args["cursor"] = cursor
        if since:
            args["oldest"] = f"{since:.6f}"
        page = call("conversations.history", args)
        if not page.get("ok"):
            stopped = page.get("error", "unknown error")
            break
        state["pages"] += 1
        for message in page.get("messages", []):
            if not every and len(messages) >= limit:
                stopped = f"reached --limit {limit}"
                break
            messages.append(message)
            state["main"][sender(message)] += 1
            handle.write(json.dumps(slim(message), ensure_ascii=False) + "\\n")
        handle.flush()
        if stopped:
            break
        cursor = (page.get("response_metadata") or {}).get("next_cursor")
        if not (page.get("has_more") and cursor):
            exhausted = True
            break
        if not every and len(messages) >= limit:
            stopped = f"reached --limit {limit}"
            break

    replies = {}
    # Whatever ended the walk, the threads of what WAS read are fetched.
    if threads:
        parents = sorted((m for m in messages if m.get("reply_count")), key=lambda m: -float(m["ts"]))
        budget = call("kyto.budget", {})
        left = budget.get("left") if budget.get("ok") else None
        plan = len(parents)
        if max_threads is not None:
            plan = min(plan, max_threads)
        if left is not None:
            plan = min(plan, max(0, left - BUDGET_RESERVE - THREAD_WORKERS))
        state["threads"] = {"withReplies": len(parents), "planned": plan, "fetched": 0, "notFetched": len(parents) - plan, "stoppedBecause": None}
        if plan < len(parents):
            why = "--max-threads" if max_threads is not None and plan == max_threads else f"the turn's Slack call budget ({left} calls left)"
            state["threads"]["stoppedBecause"] = f"{len(parents) - plan} older threads not fetched: {why}"
            print(f"threads: {len(parents)} with replies, fetching the newest {plan} ({why})", file=sys.stderr)
        elif not parents:
            print("threads: none of the messages read has replies", file=sys.stderr)
        def fetch_thread(parent):
            got, cursor = [], None
            while True:
                args = {"channel": channel, "ts": parent["ts"], "limit": PAGE}
                if cursor:
                    args["cursor"] = cursor
                page = call("conversations.replies", args)
                if not page.get("ok"):
                    return got, page.get("error", "unknown error")
                got.extend(m for m in page.get("messages", []) if m.get("ts") != parent["ts"])
                cursor = (page.get("response_metadata") or {}).get("next_cursor")
                if not (page.get("has_more") and cursor):
                    # Slack pages a thread newest first.
                    return sorted(got, key=lambda m: float(m.get("ts", 0))), None

        # Fetched in parallel (#347), written in the newest-first order as
        # before; the rewrite below sorts everything anyway.
        with ThreadPoolExecutor(max_workers=THREAD_WORKERS) as pool:
            for parent, (got, failed) in zip(parents[:plan], pool.map(fetch_thread, parents[:plan])):
                for reply in got:
                    state["inThreads"][sender(reply)] += 1
                    state["replies"] += 1
                    handle.write(json.dumps(slim(reply), ensure_ascii=False) + "\\n")
                handle.flush()
                replies[parent["ts"]] = got
                if failed:
                    state["threads"]["stoppedBecause"] = failed
                    state["threads"]["notFetched"] = len(parents) - state["threads"]["fetched"]
                    pool.shutdown(wait=False, cancel_futures=True)
                    break
                state["threads"]["fetched"] += 1
    handle.close()

    # Finished: rewrite the file oldest first, each thread's replies after
    # its starter.
    with open(out, "w") as sorted_handle:
        for message in sorted(messages, key=lambda m: float(m.get("ts", 0))):
            sorted_handle.write(json.dumps(slim(message), ensure_ascii=False) + "\\n")
            for reply in replies.get(message.get("ts"), []):
                sorted_handle.write(json.dumps(slim(reply), ensure_ascii=False) + "\\n")
    summary(channel, out, since, exhausted, stopped, None)


main(sys.argv[1:])
KYTO_SLACK_HISTORY
rm -f /usr/local/bin/slack-history`;
}
