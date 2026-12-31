import { randomBytes } from 'node:crypto';
import { hasOpenedGithubContribution } from '@repo/db/queries';
import { z } from 'zod';
import { forgetRepoAccess } from '@/lib/github/collaborator';
import { vetContribution } from '@/lib/github/contributions';
import { GITHUB_LOGIN, guardGithubTargets } from '@/lib/github/guard';
import { brokerableGithubToken } from '@/lib/github/token';
import type { Contribution } from '@/lib/github-proxy/contribution';
import { classifyContribution } from '@/lib/github-proxy/contribution';
import type { NodeInfo } from '@/lib/github-proxy/graphql';
import { graphqlTarget } from '@/lib/github-proxy/graphql';
import { mayCarryPat } from '@/lib/github-proxy/host';
import { closeTarget } from '@/lib/github-proxy/own-close';
import { peekPushRefs, pushRefusalBody } from '@/lib/github-proxy/push-refs';
import logger from '@/lib/logger';

/**
 * A host-side GitHub proxy: the sandbox's `gh` and `git` talk to THIS, and the
 * real PAT never leaves the host.
 *
 * Why it exists (owner, 2026-07-29): "if you get a shell into kyto, you can use
 * its gh and do stuff right? … remote shells are not easy to stop, you block
 * sshx one will use tmate". He was right, and the token being unextractable did
 * not help. The old design brokered the PAT in an E2B egress rule, which stapled
 * `Authorization` onto EVERY github.com request out of the sandbox — so ANY
 * process in the box was already authenticated as `kyto-agent`, whether or not
 * it came through a kyto tool. `guardGithubCommand` only ever sees strings that
 * passed through a tool, so a shell script, sshx, tmate or `sh -c 'g''h …'`
 * never met the gate at all.
 *
 * The fix is not a bigger parser, it is moving the gate to where the bytes are:
 * nothing in the sandbox has GitHub credentials any more (a bare `curl
 * https://api.github.com` is anonymous — fine for public reads, useless for
 * writes), and every authenticated request is classified and guarded HERE, in
 * the same `guardGithubTargets` the shell tools use.
 *
 * Accepted trade (owner's decision, 2026-08-01): this bakes ONE principal per
 * proxy token rather than per shell command. That matches the sandbox, which is
 * already one thread's, i.e. one conversation's.
 *
 * Mounted on the sites Bun.serve beside the Slack proxy. It answers a request
 * ONLY when a valid per-turn token is present, and returns null otherwise — so a
 * hosted site called `api` (or a repo path that happens to look like a git
 * endpoint) is never shadowed by it.
 */

// A backstop only: every caller revokes its token when its turn or reminder
// ends, and tokens live in memory, so a restart drops them all. At an hour, a
// 71-minute build turn's `gh repo create` got a bare 404 and kyto told the
// person GitHub was unreachable (#366).
const PROXY_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 120_000;
/** How much of a JSON write body to buffer for repo extraction. */
const MAX_BUFFERED_BODY = 2 * 1024 * 1024;

// gh talks to a non-github.com host as if it were GitHub Enterprise Server.
const REST_PREFIX = '/api/v3/';
const GRAPHQL_PATH = '/api/graphql';
const UPLOADS_PREFIX = '/api/uploads/';
// git smart HTTP, which lands at the host root: `<owner>/<repo>.git/info/refs`.
const GIT_PATH =
  /^\/(?<owner>[\w.-]+)\/(?<repo>[\w.-]+?)(?:\.git)?\/(?<service>info\/refs|git-upload-pack|git-receive-pack)$/u;

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const GIT_SERVICE = /^git-(?:upload|receive)-pack$/u;

interface Principal {
  expiry: number;
  isOwner: boolean;
  threadId?: string;
  userId?: string;
}

const tokens = new Map<string, Principal>();

/**
 * Mint a proxy token bound to the person whose turn (or reminder) this is.
 * Everything that token authenticates is guarded as THEM.
 */
export function registerGithubProxyToken({
  isOwner,
  threadId,
  userId,
}: {
  isOwner: boolean;
  threadId?: string;
  userId?: string;
}): string {
  const secret = randomBytes(24).toString('base64url');
  tokens.set(secret, {
    expiry: Date.now() + PROXY_TOKEN_TTL_MS,
    isOwner,
    threadId,
    userId,
  });
  return secret;
}

export function revokeGithubProxyToken(secret: string | undefined): void {
  if (secret) {
    tokens.delete(secret);
  }
}

function principalFor(secret: string | undefined): Principal | undefined {
  if (!secret) {
    return;
  }
  const principal = tokens.get(secret);
  if (!principal) {
    return;
  }
  if (Date.now() > principal.expiry) {
    tokens.delete(secret);
    return;
  }
  return principal;
}

/**
 * The secret out of whatever auth scheme the caller used: `gh` sends the token
 * as a bearer, git's credential helper sends it as the Basic password.
 */
function presentedSecret(request: Request): string | undefined {
  const header = request.headers.get('authorization');
  if (!header) {
    return;
  }
  const basic = /^Basic\s+(?<credentials>\S+)$/iu.exec(header);
  if (basic?.[1]) {
    const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
    const password = decoded.slice(decoded.indexOf(':') + 1);
    return password || undefined;
  }
  const bearer = /^(?:Bearer|token)\s+(?<token>\S+)$/iu.exec(header);
  return bearer?.[1];
}

interface Target {
  /** Repos this request would CREATE, for the claim on success. */
  creates: string[];
  /** A fork request: it changes no refs, even when the fork already exists. */
  fork?: true;
  /** Accepting kyto-agent's pending invitation to `repos[0]`. */
  invitation?: true;
  /** Why an unreadable write is refused, when the generic reason would mislead. */
  refusalReason?: string;
  /** Repos this request touches, lowercased `owner/name`. */
  repos: string[];
  /** False when a write's target could not be determined at all. */
  understood: boolean;
  upstream: string;
  write: boolean;
}

function restTarget({
  body,
  method,
  rest,
}: {
  body: string | undefined;
  method: string;
  rest: string;
}): Omit<Target, 'upstream'> {
  const write = !READ_METHODS.has(method);
  const segments = rest.split('?')[0]?.split('/') ?? [];
  const [first, second, third, fourth] = segments;
  // Forking (`POST /repos/{owner}/{repo}/forks`) creates a copy under kyto's
  // OWN account, not a change to the upstream repo, so it needs no ownership or
  // trust — the owner asked that forking never hit the approval gate. Only when
  // the fork is NOT redirected into some other org (the `organization` body
  // field); that case stays a normal third-party write.
  if (
    write &&
    first === 'repos' &&
    second &&
    third &&
    fourth === 'forks' &&
    !(body && /"organization"\s*:/u.test(body))
  ) {
    const repo = `${GITHUB_LOGIN}/${third}`.toLowerCase();
    return {
      creates: [repo],
      fork: true,
      repos: [repo],
      understood: true,
      write,
    };
  }
  if (first === 'repos' && second && third) {
    return {
      creates: [],
      repos: [`${second}/${third}`],
      understood: true,
      write,
    };
  }
  // Repo creation: POST /user/repos (kyto's own namespace) or
  // POST /orgs/{org}/repos. The new repo's name is in the JSON body.
  const created = write ? newRepoName(body) : undefined;
  if (first === 'user' && second === 'repos' && created) {
    // Created under kyto's own account; the body carries only the bare name,
    // which the guard would otherwise read as an unknown third-party repo.
    const repo = `${GITHUB_LOGIN}/${created.split('/').at(-1)}`.toLowerCase();
    return { creates: [repo], repos: [repo], understood: true, write };
  }
  if (first === 'orgs' && second && third === 'repos' && created) {
    const repo = `${second}/${created.split('/').at(-1)}`;
    return { creates: [repo], repos: [repo], understood: true, write };
  }
  // A read that names no repo (search, /user, /rate_limit) is fine — reads are
  // open under both gates. A WRITE that names no repo is not: it could be
  // anything from a gist to a follow, and the guard has nothing to check it
  // against, so `understood: false` refuses it below.
  return { creates: [], repos: [], understood: !write, write };
}

function newRepoName(body: string | undefined): string | undefined {
  if (!body) {
    return;
  }
  try {
    const parsed = JSON.parse(body) as { name?: unknown; owner?: unknown };
    if (typeof parsed.name !== 'string' || !parsed.name) {
      return;
    }
    const owner = typeof parsed.owner === 'string' ? parsed.owner : undefined;
    return owner ? `${owner}/${parsed.name}` : parsed.name;
  } catch {
    // Not JSON: no repository named.
  }
}

const nodeCache = new Map<string, NodeInfo>();
const NODE_CACHE_MAX = 500;

const NODE_QUERY = `query($ids:[ID!]!){nodes(ids:$ids){__typename
... on Repository{nameWithOwner}
... on PullRequest{number repository{nameWithOwner}}
... on Issue{number repository{nameWithOwner}}
... on Discussion{repository{nameWithOwner}}
... on Ref{repository{nameWithOwner}}
... on Release{repository{nameWithOwner}}
... on Label{repository{nameWithOwner}}
... on Milestone{repository{nameWithOwner}}
... on IssueComment{repository{nameWithOwner}}
... on PullRequestReview{repository{nameWithOwner}}
... on PullRequestReviewComment{repository{nameWithOwner}}
... on Commit{repository{nameWithOwner}}
... on User{login}
... on Organization{login}}}`;

const nodesResponseSchema = z.object({
  data: z
    .object({
      nodes: z
        .array(
          z
            .object({
              __typename: z.string().optional(),
              login: z.string().optional(),
              nameWithOwner: z.string().optional(),
              number: z.number().optional(),
              repository: z
                .object({ nameWithOwner: z.string().optional() })
                .nullish(),
            })
            .nullable()
        )
        .optional(),
    })
    .nullish(),
});

/**
 * Ask GitHub which repo each node id belongs to.
 *
 * This exists because `gh` does its WRITES over GraphQL with opaque ids —
 * `gh pr create` sends `createPullRequest(input:{repositoryId})` and never names
 * the repo — so without this every PR, merge and review kyto opens would be
 * refused as "does not name a repository". Resolved with kyto's own PAT (the
 * same credential the request would use anyway) and cached, since a node id
 * never changes what it points at. A failed lookup is not cached.
 */
async function resolveNodes(ids: string[]): Promise<Map<string, NodeInfo>> {
  const unknown = ids.filter((id) => !nodeCache.has(id));
  if (unknown.length > 0) {
    const token = await brokerableGithubToken();
    const resolved = token ? await askNodes(unknown, token) : undefined;
    if (nodeCache.size + unknown.length > NODE_CACHE_MAX) {
      nodeCache.clear();
    }
    for (const [id, info] of resolved ?? []) {
      nodeCache.set(id, info);
    }
  }
  return new Map(ids.map((id) => [id, nodeCache.get(id) ?? {}]));
}

/**
 * True when this write only closes a PR or issue that THIS person had kyto
 * open (see own-close.ts): it needs no trust, because it only takes back what
 * they put there.
 */
async function closesOwnContribution({
  body,
  method,
  pathname,
  repos,
  userId,
}: {
  body: string | undefined;
  method: string;
  pathname: string;
  repos: string[];
  userId: string;
}): Promise<boolean> {
  const rest = pathname.startsWith(REST_PREFIX)
    ? pathname.slice(REST_PREFIX.length)
    : undefined;
  if (rest === undefined && pathname !== GRAPHQL_PATH) {
    return false;
  }
  const close = closeTarget({ body, method, rest });
  if (!close) {
    return false;
  }
  let repo: string;
  let number: number;
  if ('nodeId' in close) {
    const info = (await resolveNodes([close.nodeId])).get(close.nodeId);
    const type = close.kind === 'pr' ? 'PullRequest' : 'Issue';
    if (!(info?.type === type && info.repo && info.number !== undefined)) {
      return false;
    }
    ({ repo } = info);
    ({ number } = info);
  } else {
    ({ repo } = close);
    ({ number } = close);
  }
  // The guard's own reading of the target must agree: one repo, this one.
  if (repos.length !== 1 || repos[0]?.toLowerCase() !== repo) {
    return false;
  }
  return await hasOpenedGithubContribution({
    kind: close.kind,
    number,
    repo,
    userId,
  }).catch(() => false);
}

async function askNodes(
  ids: string[],
  token: string
): Promise<Map<string, NodeInfo> | undefined> {
  try {
    const response = await fetch('https://api.github.com/graphql', {
      body: JSON.stringify({ query: NODE_QUERY, variables: { ids } }),
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      method: 'POST',
      signal: AbortSignal.timeout(15_000),
    });
    const parsed = nodesResponseSchema.parse(await response.json());
    const nodes = parsed.data?.nodes ?? [];
    const found = new Map<string, NodeInfo>();
    for (const [index, id] of ids.entries()) {
      const node = nodes[index];
      found.set(id, {
        login: node?.login,
        number: node?.number,
        repo: (
          node?.nameWithOwner ?? node?.repository?.nameWithOwner
        )?.toLowerCase(),
        type: node?.__typename,
      });
    }
    return found;
  } catch (error) {
    // An unresolvable id leaves the mutation with a target the guard can't
    // place, which the caller treats as "not understood" and REFUSES. A GitHub
    // outage therefore blocks writes rather than waving them through.
    logger.warn({ err: error }, '[github-proxy] node id lookup failed');
  }
}

function gitTarget({
  owner,
  repo,
  search,
  service,
}: {
  owner: string;
  repo: string;
  search: string;
  service: string;
}): Omit<Target, 'upstream'> {
  // A push is `git-receive-pack`, both when git advertises refs for it and when
  // it sends the pack. Everything else on this path is a fetch/clone, i.e. a
  // read, which stays open.
  const write =
    service === 'git-receive-pack' || search.includes('git-receive-pack');
  return { creates: [], repos: [`${owner}/${repo}`], understood: true, write };
}

const INVITATION_PATH = /^user\/repository_invitations\/(?<id>\d+)$/u;
const INVITATIONS_PER_PAGE = 100;
const invitationListSchema = z.array(
  z.looseObject({
    id: z.number(),
    repository: z.looseObject({ full_name: z.string() }),
  })
);

/**
 * Accepting a repo invitation (`PATCH /user/repository_invitations/{id}`) names
 * no repo, so the guard refused it outright and kyto could never take up an
 * invite someone sent it — GitHub's GraphQL has no mutation for it either. The
 * repo is looked up from kyto's own pending invitations and the accept is
 * gated as a write to THAT repo, with the invitation standing in for trust
 * (owner's call 2026-12-21, same reasoning as the collaborator rule).
 * Declining stays refused (same call): it throws away someone's grant.
 */
async function invitationTarget({
  id,
  method,
}: {
  id: string;
  method: string;
}): Promise<Omit<Target, 'upstream'>> {
  const refused = (reason: string): Omit<Target, 'upstream'> => ({
    creates: [],
    refusalReason: reason,
    repos: [],
    understood: false,
    write: true,
  });
  if (method !== 'PATCH') {
    return refused(
      "Refused: declining a repository invitation is not allowed from kyto's sandbox, since it throws away someone's grant to kyto-agent. Tell the person to ask the bot owner, or to cancel the invite from the repo's settings themselves."
    );
  }
  const token = await brokerableGithubToken();
  const repo = token
    ? await fetch(
        `https://api.github.com/user/repository_invitations?per_page=${INVITATIONS_PER_PAGE}`,
        {
          headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${token}`,
          },
          signal: AbortSignal.timeout(15_000),
        }
      )
        .then(async (response) =>
          response.ok
            ? invitationListSchema
                .parse(await response.json())
                .find((invite) => String(invite.id) === id)
                ?.repository.full_name.toLowerCase()
            : undefined
        )
        .catch((error: unknown) => {
          logger.warn(
            { err: error instanceof Error ? error.message : String(error), id },
            '[github-proxy] failed to list repository invitations'
          );
        })
    : undefined;
  if (!repo) {
    return refused(
      `Refused: kyto-agent has no pending repository invitation with id ${id} (it may already be accepted, have been cancelled, or expired). List the pending ones with \`gh api /user/repository_invitations\` and use an id from there.`
    );
  }
  return {
    creates: [],
    invitation: true,
    repos: [repo],
    understood: true,
    write: true,
  };
}

/** Classify a proxied request: where it goes, and what it would change. */
async function classify({
  body,
  method,
  pathname,
  search,
}: {
  body: string | undefined;
  method: string;
  pathname: string;
  search: string;
}): Promise<Target | null> {
  if (pathname === GRAPHQL_PATH) {
    return {
      ...(await graphqlTarget({
        body,
        resolveNodes,
        viewerLogin: GITHUB_LOGIN,
      })),
      upstream: 'https://api.github.com/graphql',
    };
  }
  if (pathname.startsWith(REST_PREFIX)) {
    const rest = pathname.slice(REST_PREFIX.length);
    const invitationId = INVITATION_PATH.exec(rest.split('?')[0] ?? '')?.[1];
    if (invitationId && !READ_METHODS.has(method)) {
      return {
        ...(await invitationTarget({ id: invitationId, method })),
        upstream: `https://api.github.com/${rest}${search}`,
      };
    }
    return {
      ...restTarget({ body, method, rest }),
      upstream: `https://api.github.com/${rest}${search}`,
    };
  }
  if (pathname.startsWith(UPLOADS_PREFIX)) {
    const rest = pathname.slice(UPLOADS_PREFIX.length);
    // Release-asset uploads name their repo in the path exactly like the REST
    // API does, so the same extraction applies.
    return {
      ...restTarget({ body, method, rest }),
      upstream: `https://uploads.github.com/${rest}${search}`,
    };
  }
  const git = GIT_PATH.exec(pathname);
  const [, owner, repo, service] = git ?? [];
  if (owner && repo && service) {
    return {
      ...gitTarget({ owner, repo, search, service }),
      upstream: `https://github.com/${owner}/${repo}.git/${service}${search}`,
    };
  }
  return null;
}

/**
 * Is this unmistakably a git smart-HTTP request? Used only to decide whether an
 * UNAUTHENTICATED request deserves a 401 challenge instead of falling through to
 * static hosting, so it is deliberately narrow: the ref advertisement always
 * carries `?service=git-…-pack`, and the two POST endpoints always carry a
 * `application/x-git-…` content type.
 */
function looksLikeGit({
  pathname,
  request,
  search,
}: {
  pathname: string;
  request: Request;
  search: string;
}): boolean {
  const match = GIT_PATH.exec(pathname);
  const service = match?.[3];
  if (!service) {
    return false;
  }
  if (service === 'info/refs') {
    const wanted = new URLSearchParams(search).get('service') ?? '';
    return GIT_SERVICE.test(wanted);
  }
  return (request.headers.get('content-type') ?? '').startsWith(
    'application/x-git-'
  );
}

/** Headers to drop when forwarding: hop-by-hop, plus anything we re-set. */
const STRIPPED_REQUEST_HEADERS = new Set([
  'authorization',
  'connection',
  'content-length',
  'host',
  'transfer-encoding',
]);

// Bun's fetch decompresses the upstream body, so passing these through would
// describe the bytes we send incorrectly and the client would fail to parse them.
const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'transfer-encoding',
]);

/**
 * The repo a contribution lands on and, for a PR, where its head branch lives.
 * Null when a GraphQL node id can't be placed — then it is not treated as a
 * contribution, and the ordinary gate decides.
 */
async function contributionTarget(contribution: Contribution): Promise<{
  headOwner?: string;
  headRef?: string;
  repo: string;
} | null> {
  const ids = [contribution.subjectId, contribution.headRepositoryId].filter(
    (id): id is string => Boolean(id)
  );
  const nodes = ids.length > 0 ? await resolveNodes(ids) : new Map();
  const repo =
    contribution.repo ??
    (contribution.subjectId
      ? nodes.get(contribution.subjectId)?.repo
      : undefined);
  if (!repo) {
    return null;
  }
  const [named, branch] = contribution.headRef?.includes(':')
    ? contribution.headRef.split(':', 2)
    : [undefined, contribution.headRef];
  const headRepo = contribution.headRepositoryId
    ? nodes.get(contribution.headRepositoryId)?.repo
    : undefined;
  return {
    headOwner: named ?? headRepo?.split('/')[0] ?? repo.split('/')[0],
    headRef: branch,
    repo,
  };
}

const forkResponseSchema = z.looseObject({ full_name: z.string() });

function refusal({
  git = false,
  reason,
  status,
}: {
  git?: boolean;
  reason: string;
  status: number;
}): Response {
  // On the request that opens a push or fetch, git prints a text/plain error
  // body as `remote: …` but drops any other kind and says only "returned error:
  // 403". The push itself is refused by `refusePush`: git drops every body there.
  if (git) {
    return new Response(`${reason}\n`, {
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      status,
    });
  }
  // Shaped like GitHub's own error body so `gh` prints the message rather than
  // "unexpected response". The model reads this text, so it has to say what to
  // do next, not just "denied".
  return new Response(
    JSON.stringify({ documentation_url: '', message: reason }),
    {
      headers: { 'Content-Type': 'application/json' },
      status,
    }
  );
}

/** Refuse a push in git's own protocol, so its output carries the reason. */
async function refusePush({
  push,
  reason,
}: {
  push: Awaited<ReturnType<typeof peekPushRefs>>;
  reason: string;
}): Promise<Response> {
  const body = pushRefusalBody({
    capabilities: push.capabilities,
    reason,
    refs: push.refs ?? [],
  });
  if (!body) {
    return refusal({ git: true, reason, status: 403 });
  }
  // git sends the whole pack before it reads the answer.
  await push.body.pipeTo(new WritableStream());
  return new Response(new Uint8Array(body), {
    headers: { 'Content-Type': 'application/x-git-receive-pack-result' },
  });
}

/**
 * Serve a GitHub proxy request, or return null when it is not one of ours.
 *
 * Null (rather than a 404) is deliberate: this is mounted on the PUBLIC sites
 * server, and returning null lets an ordinary visitor's request fall through to
 * static hosting untouched. A request only becomes ours when it carries a live
 * proxy token, so no hosted site path can be shadowed.
 */
export async function handleGithubProxy(
  request: Request,
  pathname: string
): Promise<Response | null> {
  const { search } = new URL(request.url);
  const principal = principalFor(presentedSecret(request));
  if (!principal) {
    // git does NOT send credentials until it is asked for them: a clone starts
    // with an anonymous `info/refs`, and without a challenge here it saw the
    // fall-through 404 and gave up ("repository not found") before the
    // credential helper ever ran. Challenge only a request that is
    // unmistakably git smart-HTTP, so an ordinary visitor to a hosted site is
    // never asked for a password.
    if (looksLikeGit({ pathname, request, search })) {
      return new Response('authentication required\n', {
        headers: { 'WWW-Authenticate': 'Basic realm="kyto"' },
        status: 401,
      });
    }
    // A token was presented on a GitHub API path but isn't (or is no longer)
    // valid. Falling through gave static hosting's plain-text 404, which gh
    // reports as "Not Found" and the model read as GitHub being unreachable.
    if (
      presentedSecret(request) &&
      [REST_PREFIX, GRAPHQL_PATH, UPLOADS_PREFIX].some((prefix) =>
        pathname.startsWith(prefix)
      )
    ) {
      return Response.json(
        {
          message:
            "kyto's GitHub proxy token for this sandbox has expired or was revoked (the turn that issued it ended). This is not GitHub being down: the next turn gets a fresh one.",
        },
        { status: 401 }
      );
    }
    return null;
  }
  // A write's body is buffered so its target can be read out of it; a git pack
  // (which can be large, and never needs parsing) is streamed straight through.
  const isGit = GIT_PATH.test(pathname);
  const method = request.method.toUpperCase();
  const needsBody = !(isGit || READ_METHODS.has(method));
  const raw = needsBody ? await request.arrayBuffer() : undefined;
  if (raw && raw.byteLength > MAX_BUFFERED_BODY) {
    return refusal({
      git: isGit,
      reason: 'Request body is too large for the kyto GitHub proxy.',
      status: 413,
    });
  }
  const body = raw ? Buffer.from(raw).toString('utf8') : undefined;
  const target = await classify({ body, method, pathname, search });
  if (!target) {
    return null;
  }

  if (target.write) {
    if (!target.understood) {
      return refusal({
        git: isGit,
        reason:
          target.refusalReason ??
          'Refused: this write does not name a repository the kyto GitHub proxy can check, so it cannot be authorized. Use the normal `gh`/`git` commands against a specific repo (a REST call under /repos/{owner}/{name}, or a GraphQL mutation that names the repository) instead of a raw call the guard cannot read. If what you wanted names no repository at all (a gist), it cannot be done from here: say so instead of trying other commands for it.',
        status: 403,
      });
    }
    if (!principal.userId) {
      // Same rule as a detached shell command: with nobody to check the write
      // against, it is refused rather than allowed.
      return refusal({
        git: isGit,
        reason:
          'Refused: this GitHub write has no requesting user to authorize it against.',
        status: 403,
      });
    }
    const contribution = classifyContribution({ body, method, pathname });
    const placed = contribution ? await contributionTarget(contribution) : null;
    // A push's refs, for the shared-fork rule; its body is replayed after.
    let push: Awaited<ReturnType<typeof peekPushRefs>> | undefined;
    let forkRefs: string[] | undefined;
    if (pathname.endsWith('/git-receive-pack') && request.body) {
      push = await peekPushRefs(request.body);
      // Unreadable refs match no prefix, so they only stop a non-claimant.
      forkRefs = push.refs ?? ['(unreadable push)'];
    } else if (isGit || target.fork) {
      // The ref advertisement before a push changes nothing, and neither does
      // forking a repo kyto already forked: GitHub hands back the existing
      // fork. Without this, the first person to fork a repo (who claims the
      // fork) locked everyone else out of `gh repo fork` and so out of PRs.
      forkRefs = [];
    }
    const ownClose =
      !placed &&
      (await closesOwnContribution({
        body,
        method,
        pathname,
        repos: target.repos,
        userId: principal.userId,
      }));
    if (ownClose) {
      logger.info(
        { method, pathname, repos: target.repos, userId: principal.userId },
        '[github-proxy] closing their own kyto contribution'
      );
    }
    const guard = ownClose
      ? { allowed: true as const, claim: () => Promise.resolve() }
      : await guardGithubTargets({
          // This text is what the owner's approval card shows. For git the raw
          // request read as a read: a push opens with `GET …/info/refs`, and the
          // `?service=git-receive-pack` that makes it a push isn't in `pathname`.
          commandText: isGit
            ? `git push to ${target.repos.join(', ')}`
            : `${method} ${pathname}`,
          contribution: Boolean(placed),
          creates: target.creates,
          forkRefs,
          invitation: target.invitation,
          isOwner: principal.isOwner,
          // A PR names its head fork too, but opening it doesn't write there.
          repos: placed ? [placed.repo] : target.repos,
          threadId: principal.threadId,
          userId: principal.userId,
        });
    if (!guard.allowed) {
      logger.info(
        { method, pathname, repos: target.repos, userId: principal.userId },
        '[github-proxy] refused a write'
      );
      return push
        ? await refusePush({ push, reason: guard.reason })
        : refusal({ git: isGit, reason: guard.reason, status: 403 });
    }
    let sent:
      | ArrayBuffer
      | Uint8Array
      | ReadableStream<Uint8Array>
      | undefined = push?.body ?? raw;
    let record:
      | ((answer: { ok: boolean; text: string }) => Promise<void>)
      | undefined;
    if (guard.needsVetting) {
      if (!(contribution && placed)) {
        return refusal({
          git: isGit,
          reason: 'Refused: this write needs vetting it cannot get.',
          status: 403,
        });
      }
      const vetting = await vetContribution({
        baseRef: contribution.baseRef,
        headOwner: placed.headOwner,
        headRef: placed.headRef,
        kind: contribution.kind,
        repo: placed.repo,
        text: contribution.text,
        threadId: principal.threadId,
        title: contribution.title,
        userId: principal.userId,
      });
      if (!vetting.allowed) {
        return refusal({ git: isGit, reason: vetting.reason, status: 403 });
      }
      sent = new TextEncoder().encode(contribution.withText(vetting.text));
      ({ record } = vetting);
    }
    const response = await forward({ body: sent, request, target });
    // GraphQL answers 200 even when the mutation failed, so a body carrying
    // `errors` claims nothing — else a failing mutation naming a repo kyto
    // hasn't created yet would squat it for whoever sent it.
    const graphqlFailed =
      pathname === GRAPHQL_PATH &&
      (await response
        .clone()
        .json()
        .then(
          (json: unknown) =>
            typeof json === 'object' && json !== null && 'errors' in json,
          () => true
        ));
    if (response.status >= 200 && response.status < 300 && !graphqlFailed) {
      // Only a write that actually SUCCEEDED claims a repo, same as the shell
      // path. A git push is the exception worth knowing about: smart HTTP
      // answers 200 and reports a rejected push inside the packet stream, so a
      // claim there means "GitHub accepted the connection", not "the branch
      // moved". It claims a repo for its requester either way, which is the
      // conservative direction.
      // Forking a repo kyto already forked under ANOTHER name (a fork of a
      // fork) answers with that existing fork, so the name guessed from the
      // path claimed a repo that doesn't exist; claim only what GitHub made.
      const forked = target.fork
        ? forkResponseSchema.safeParse(
            await response
              .clone()
              .json()
              .catch(() => null)
          )
        : null;
      if (!forked || forked.data?.full_name.toLowerCase() === target.repos[0]) {
        await guard.claim();
      }
      // The push check cached "no access" for up to 10 min; the very next
      // write to the repo just accepted would otherwise ask the owner.
      if (target.invitation && target.repos[0]) {
        forgetRepoAccess(target.repos[0]);
      }
    }
    if (record) {
      const ok =
        response.status >= 200 && response.status < 300 && !graphqlFailed;
      await record({ ok, text: ok ? await response.clone().text() : '' });
    }
    return response;
  }
  return await forward({ body: raw, request, target });
}

async function forward({
  body,
  request,
  target,
}: {
  body: ArrayBuffer | Uint8Array | ReadableStream<Uint8Array> | undefined;
  request: Request;
  target: Target;
}): Promise<Response> {
  const headers = new Headers();
  for (const [key, value] of request.headers) {
    if (!STRIPPED_REQUEST_HEADERS.has(key.toLowerCase())) {
      headers.set(key, value);
    }
  }
  // The real credential, attached here and nowhere else. A token GitHub no
  // longer accepts is left OFF entirely rather than sent: an Authorization
  // header GitHub rejects breaks anonymous reads of public repos too, so a dead
  // PAT should cost only the writes it can no longer do (see lib/github/token).
  const token = await brokerableGithubToken();
  if (!mayCarryPat(target.upstream)) {
    logger.error(
      { upstream: target.upstream },
      '[github-proxy] refused to send the PAT to an unexpected host'
    );
    return new Response('Refused: unexpected upstream host.', { status: 502 });
  }
  if (token) {
    headers.set(
      'authorization',
      target.upstream.startsWith('https://github.com/')
        ? `Basic ${Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')}`
        : `Bearer ${token}`
    );
  }
  const startedAt = Date.now();
  try {
    const upstream = await fetch(target.upstream, {
      body:
        body ??
        (READ_METHODS.has(request.method.toUpperCase())
          ? undefined
          : request.body),
      // Streaming a request body requires half-duplex mode; Bun follows the
      // fetch spec here and rejects the request without it.
      duplex: 'half',
      headers,
      method: request.method,
      redirect: 'manual',
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    const out = new Headers();
    for (const [key, value] of upstream.headers) {
      if (!STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) {
        out.set(key, value);
      }
    }
    // A sandbox `git clone` of a 17 MB public repo hung for minutes while a
    // direct clone took 1.5s (#79), and nothing said whether GitHub had even
    // answered. Every git transfer now leaves a line when GitHub answers and
    // one when the body has finished streaming back.
    let responseBody = upstream.body;
    const isGitTransfer = GIT_PATH.test(new URL(target.upstream).pathname);
    if (isGitTransfer) {
      // Coolify's Traefik gzips responses on the way out, and gzipping a
      // streamed 17 MB pack over HTTP/2 stalled: a sandbox clone of a public
      // repo hung for minutes (#79) while the same proxy answered in 2s
      // without Traefik in front. Traefik leaves alone a response that already
      // names its encoding, and a pack is compressed already.
      out.set('content-encoding', 'identity');
    }
    if (responseBody && isGitTransfer) {
      const log = { status: upstream.status, upstream: target.upstream };
      logger.info(
        { ...log, headersMs: Date.now() - startedAt },
        '[github-proxy] git transfer answered'
      );
      let bytes = 0;
      responseBody = responseBody.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          flush: () => {
            logger.info(
              { ...log, bytes, totalMs: Date.now() - startedAt },
              '[github-proxy] git transfer done'
            );
          },
          transform: (chunk, controller) => {
            bytes += chunk.byteLength;
            controller.enqueue(chunk);
          },
        })
      );
    }
    return new Response(responseBody, {
      headers: out,
      status: upstream.status,
    });
  } catch (error) {
    logger.warn(
      { err: error, upstream: target.upstream },
      '[github-proxy] upstream call failed'
    );
    return refusal({
      git: GIT_PATH.test(new URL(target.upstream).pathname),
      reason: 'The kyto GitHub proxy could not reach GitHub.',
      status: 502,
    });
  }
}

/**
 * Env that points a sandbox command at the proxy. Re-sent on EVERY command, so a
 * sandbox that outlives a turn never carries a revoked token: `gh` reads its
 * token from the environment, and the git credential helper below reads
 * `KYTO_GH_PROXY_TOKEN` at call time rather than baking it into a config file.
 */
export function githubProxyEnv(
  secret: string,
  publicHost: string
): Record<string, string> {
  return {
    // gh treats any host that isn't github.com as GitHub Enterprise Server,
    // which is exactly the shape we want: it talks to https://HOST/api/v3 and
    // https://HOST/api/graphql, both of which this module answers.
    GH_ENTERPRISE_TOKEN: secret,
    GH_HOST: publicHost,
    GITHUB_ENTERPRISE_TOKEN: secret,
    KYTO_GH_PROXY_TOKEN: secret,
  };
}

/**
 * Point `git` at the proxy. Runs at every materialization (so it must be
 * idempotent) alongside the git hardening.
 *
 * The credential helper is a shell function on purpose: it reads the token from
 * the environment when git asks for credentials, so a resumed sandbox picks up
 * the current turn's token instead of one written into `.gitconfig` weeks ago.
 */
export function githubProxyGitConfig(publicHost: string): string {
  const base = `https://${publicHost}/`;
  return [
    // HTTP/1.1: over HTTP/2 a large pack through the front proxy stalled
    // (#79); forced to 1.1 the same clone took 5s.
    'git config --global http.version HTTP/1.1',
    `git config --global credential.helper '!f() { echo username=kyto; echo "password=\${KYTO_GH_PROXY_TOKEN:-}"; }; f'`,
    `git config --global --unset-all url."${base}".insteadOf || true`,
    `git config --global --add url."${base}".insteadOf https://github.com/`,
    `git config --global --add url."${base}".insteadOf git@github.com:`,
    `git config --global --add url."${base}".insteadOf ssh://git@github.com/`,
  ].join('\n');
}
