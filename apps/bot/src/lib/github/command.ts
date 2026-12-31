// Static analysis of a shell command for "which GitHub repos does this WRITE
// to?", so the ownership gate can run before the command does. It is a
// guardrail, not a sandbox boundary: it reads the command text, which is enough
// for how kyto actually reaches GitHub (`gh`, `git push`, and curl against the
// REST API), and errs toward calling something mutating when it can't tell.

const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const REPO_URL =
  /github\.com[/:](?<owner>[A-Za-z0-9_.-]+)\/(?<repo>[A-Za-z0-9_.-]+?)(?:\.git)?(?:[/#?\s"']|$)/gu;
const API_REPO_PATH =
  /(?:^|[/\s"'=])repos\/(?<owner>[A-Za-z0-9_.-]+)\/(?<repo>[A-Za-z0-9_.-]+)/gu;
const TOKENS =
  /"(?<doubleQuoted>[^"]*)"|'(?<singleQuoted>[^']*)'|(?<bare>\S+)/gu;
// A gh/git invocation anywhere in the text, up to the next shell separator.
const INVOCATION = /(?:^|[\s;&|"'`($])(?<command>(?:gh|git)\s+[^;&|\n]*)/gu;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
// An HTTP write verb as a curl/httpie argument. The leading `(?<![./])` stops a
// `.patch`/`.diff`-style file extension or a `/patch` URL path segment from
// reading as a PATCH request — downloading `…/commit/<sha>.patch` is a read, and
// used to trip the ownership gate for repos kyto doesn't own.
const WRITE_METHOD = /(?<![./])\b(?:POST|PUT|PATCH|DELETE)\b/iu;

// gh subcommands that only READ. Anything outside this map — including a
// subcommand we've never heard of — counts as mutating.
const READ_ONLY_VERBS: Record<string, Set<string>> = {
  cache: new Set(['list']),
  extension: new Set(['list', 'search']),
  gist: new Set(['list', 'view', 'clone']),
  issue: new Set(['list', 'view', 'status']),
  label: new Set(['list', 'clone']),
  org: new Set(['list']),
  pr: new Set(['list', 'view', 'status', 'diff', 'checks', 'checkout']),
  project: new Set(['list', 'view']),
  release: new Set(['list', 'view', 'download']),
  repo: new Set(['list', 'view', 'clone', 'fork', 'license', 'gitignore']),
  ruleset: new Set(['list', 'view', 'check']),
  run: new Set(['list', 'view', 'watch', 'download']),
  secret: new Set(['list']),
  variable: new Set(['list']),
  workflow: new Set(['list', 'view']),
};

// gh command groups that never write to a repo, whatever the subcommand.
const READ_ONLY_GROUPS = new Set([
  'alias',
  'browse',
  'completion',
  'config',
  'help',
  'search',
  'status',
  'version',
]);

// git subcommands that push to a remote. Everything else git does is local.
const MUTATING_GIT = new Set(['push', 'send-pack']);

// git's global options that take a SEPARATE value. `git -C /repo push` used to
// read as verb `/repo` — the flag's value does not start with `-`, so the naive
// "first non-flag token" scan stopped there and a push went entirely unflagged.
const GIT_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--exec-path',
  '--config-env',
]);

/** The subcommand, skipping git's global flags AND the values they consume. */
function gitVerb(tokens: string[]): string | undefined {
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) {
      continue;
    }
    if (GIT_VALUE_FLAGS.has(token)) {
      index += 1;
      continue;
    }
    if (token.startsWith('-')) {
      continue;
    }
    return token;
  }
}

// gh commands that only CONTRIBUTE — open a PR, file an issue, comment. Those
// need no owner trust on a third-party repo; the proxy vets them instead.
const CONTRIBUTION_VERBS: Record<string, Set<string>> = {
  issue: new Set(['comment', 'create']),
  pr: new Set(['comment', 'create']),
};

// Flags that turn a contribution verb into an edit or a delete.
const NON_CONTRIBUTION_FLAGS = /^--(?:edit-last|delete-last)(?:=|$)/u;

export interface ParsedGithubCommand {
  /** True when every write in it is a PR, an issue or a comment. */
  contribution: boolean;
  /** Repos this command would CREATE (claimed on success, never gated). */
  creates: string[];
  /** True when some part of the command writes to GitHub. */
  mutating: boolean;
  /**
   * True when a push names no explicit repo, so the target can only be resolved
   * from the checkout's remote (the caller does that against the sandbox).
   */
  needsRemote: boolean;
  /** True when every write in it is a git push. */
  pushOnly: boolean;
  /** Every repo the command names, lowercased "owner/name". */
  repos: string[];
}

function isContributionGh(tokens: string[]): boolean {
  const args = tokens.slice(1).filter((token) => !token.startsWith('-'));
  const [group, verb] = args;
  return (
    group !== undefined &&
    verb !== undefined &&
    CONTRIBUTION_VERBS[group]?.has(verb) === true &&
    !tokens.some((token) => NON_CONTRIBUTION_FLAGS.test(token))
  );
}

function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  for (const match of segment.matchAll(TOKENS)) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  return tokens;
}

function reposInText(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(REPO_URL)) {
    found.push(`${match[1]}/${match[2]}`);
  }
  for (const match of text.matchAll(API_REPO_PATH)) {
    found.push(`${match[1]}/${match[2]}`);
  }
  return found;
}

/** Repos named by gh's own flags and bare `owner/name` arguments. */
function reposInGhTokens(tokens: string[], isApi: boolean): string[] {
  const found: string[] = [];
  for (const [index, token] of tokens.entries()) {
    if (token === '--repo' || token === '-R') {
      const next = tokens[index + 1];
      if (next && SLUG.test(next)) {
        found.push(next);
      }
      continue;
    }
    const flagValue = /^(?:--repo|-R)=(?<value>.+)$/u.exec(token);
    if (flagValue?.[1] && SLUG.test(flagValue[1])) {
      found.push(flagValue[1]);
      continue;
    }
    // `gh api`'s positional is an API PATH, not a repo: `search/code`,
    // `rate_limit`, `user/repos` all look like `owner/name` but name no repo.
    // Only a real `repos/owner/name` path is a target, and reposInText's
    // API_REPO_PATH already catches that — so don't guess a repo from a bare
    // api path, which posted a bogus approval for a "repo" called search/code.
    if (isApi) {
      continue;
    }
    if (index > 0 && !token.startsWith('-') && SLUG.test(token)) {
      found.push(token);
    }
  }
  return found;
}

function isReadOnlyGh(tokens: string[]): boolean {
  const args = tokens.slice(1).filter((token) => !token.startsWith('-'));
  const group = args.at(0);
  if (!group) {
    // Bare `gh` prints help.
    return true;
  }
  if (READ_ONLY_GROUPS.has(group)) {
    return true;
  }
  if (group === 'api') {
    const text = tokens.join(' ');
    const hasWriteMethod =
      /(?:-X|--method)[\s=]*(?:POST|PUT|PATCH|DELETE)/iu.test(text);
    // Fields make gh default to POST — unless the method is set to GET, which
    // turns them into query parameters: `gh api -X GET search/code -f q=…` is
    // a search, and calling it a write posted an approval for a "repo" named
    // search/code. The proxy sees the real method either way.
    const explicitGet = /(?:-X|--method)[\s=]*GET\b/iu.test(text);
    const hasFields =
      !explicitGet &&
      tokens.some((token) =>
        ['-f', '-F', '--field', '--raw-field', '--input'].includes(token)
      );
    const isGraphqlMutation =
      args.includes('graphql') && /\bmutation\b/iu.test(text);
    return !(hasWriteMethod || hasFields || isGraphqlMutation);
  }
  const verbs = READ_ONLY_VERBS[group];
  const verb = args.at(1);
  return Boolean(verb && verbs?.has(verb));
}

/** `gh repo create <slug>` — the one gh command that brings a repo into being. */
function createdRepos(tokens: string[]): string[] {
  const args = tokens.slice(1).filter((token) => !token.startsWith('-'));
  if (args[0] !== 'repo' || args[1] !== 'create') {
    return [];
  }
  const [, , slug] = args;
  return slug && SLUG.test(slug) ? [slug] : [];
}

/**
 * Which repos a command writes to. `gh`/`git` invocations are found wherever
 * they appear, not just at the start of a segment, so quoting or wrapping them
 * (`sh -c "gh pr close …"`, or a Code Mode script calling `sh('gh …')`) doesn't
 * slip past the gate. The cost is the odd false positive on text that merely
 * looks like a command, which only ever means a refusal on a repo someone else
 * owns — the safe direction.
 */
export function parseGithubCommand(command: string): ParsedGithubCommand {
  const repos = new Set<string>();
  const creates = new Set<string>();
  let mutating = false;
  let needsRemote = false;
  let contribution = true;
  let pushOnly = true;

  for (const match of command.matchAll(INVOCATION)) {
    const invocation = (match[1] ?? '').replace(/["'`)\\]+$/u, '');
    const tokens = tokenize(invocation).filter(
      (token) => !ENV_ASSIGNMENT.test(token)
    );
    const name = tokens.at(0);
    const named = reposInText(invocation);

    if (name === 'gh') {
      if (isReadOnlyGh(tokens)) {
        continue;
      }
      mutating = true;
      pushOnly = false;
      contribution &&= isContributionGh(tokens);
      const isApi =
        tokens.slice(1).find((token) => !token.startsWith('-')) === 'api';
      for (const repo of [...named, ...reposInGhTokens(tokens, isApi)]) {
        repos.add(repo.toLowerCase());
      }
      for (const repo of createdRepos(tokens)) {
        creates.add(repo.toLowerCase());
      }
      continue;
    }

    const verb = gitVerb(tokens);
    if (!(verb && MUTATING_GIT.has(verb))) {
      continue;
    }
    mutating = true;
    contribution = false;
    if (named.length === 0) {
      needsRemote = true;
    }
    for (const repo of named) {
      repos.add(repo.toLowerCase());
    }
  }

  // curl/wget straight at the REST API is the other way to write to GitHub.
  for (const segment of command.split(/[;\n]|&&|\|\||\|/u)) {
    const named = reposInText(segment);
    if (
      named.length > 0 &&
      /\b(?:curl|wget|http)\b/u.test(segment) &&
      /api\.github\.com|github\.com/u.test(segment) &&
      (WRITE_METHOD.test(segment) || /\s(?:-d|--data|--json)\b/u.test(segment))
    ) {
      mutating = true;
      contribution = false;
      pushOnly = false;
      for (const repo of named) {
        repos.add(repo.toLowerCase());
      }
    }
  }

  return {
    contribution: mutating && contribution,
    creates: [...creates],
    mutating,
    needsRemote,
    pushOnly: mutating && pushOnly,
    repos: [...repos],
  };
}
