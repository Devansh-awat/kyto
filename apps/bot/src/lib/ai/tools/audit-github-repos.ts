import { tool } from 'ai';
import { z } from 'zod';
import { brokerableGithubToken } from '@/lib/github/token';
import { errorMessage } from '@/lib/utils/error';

// "Find a big repo that takes AI-written PRs from outsiders": done by hand it
// was a script with 10-15 REST calls for each of 49 repos, 125s, and seven more
// calls to re-read its 34 KB of output (#397). One GraphQL query per few repos
// answers all of it.

const MAX_REPOS = 30;
// GitHub gives a query 10s, which six of the biggest repos already overran.
const REPOS_PER_QUERY = 2;
const TIMEOUT_MS = 30_000;
const RECENT_PRS = 40;
const POLICY_LINES = 8;
const POLICY_LINE_CHARS = 260;
const REPO_NAME = /^[\w.-]+\/[\w.-]+$/u;

const POLICY_FILES = [
  'CONTRIBUTING.md',
  '.github/CONTRIBUTING.md',
  'docs/CONTRIBUTING.md',
  'AI_POLICY.md',
  '.github/AI_POLICY.md',
  'AGENTS.md',
  '.github/pull_request_template.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
];
// What decides whether an outsider's or an AI-written PR survives.
const DECIDES =
  /\bA\.?I\b|\bLLMs?\b|copilot|chatgpt|claude|generated code|coding agents?|\bCLA\b|contributor license|signed-off-by|\bDCO\b|open an issue (?:first|before)|before (?:opening|submitting|starting)|not accept|unsolicited|assigned/iu;

const issueSchema = z.object({
  assignees: z.object({ totalCount: z.number() }),
  labels: z
    .object({ nodes: z.array(z.object({ name: z.string() })) })
    .nullable(),
  number: z.number(),
  title: z.string(),
  updatedAt: z.string(),
});
const issuesSchema = z.object({
  nodes: z.array(issueSchema),
  totalCount: z.number(),
});
const repoSchema = z
  .object({
    big: issuesSchema,
    closed: z.object({
      nodes: z.array(
        z.object({
          author: z
            .object({ __typename: z.string(), login: z.string() })
            .nullable(),
          authorAssociation: z.string(),
          merged: z.boolean(),
        })
      ),
    }),
    easy: issuesSchema,
    forkCount: z.number(),
    isArchived: z.boolean(),
    isPrivate: z.boolean(),
    licenseInfo: z.object({ spdxId: z.string().nullable() }).nullable(),
    nameWithOwner: z.string(),
    owner: z.looseObject({
      __typename: z.string(),
      isVerified: z.boolean().optional(),
      name: z.string().nullable().optional(),
      websiteUrl: z.string().nullable().optional(),
    }),
    primaryLanguage: z.object({ name: z.string() }).nullable(),
    pushedAt: z.string().nullable(),
    stargazerCount: z.number(),
  })
  .catchall(z.unknown());
const blobSchema = z.object({ text: z.string().nullable() }).nullable();
const replySchema = z.object({
  data: z.record(z.string(), z.unknown()).nullable().optional(),
  errors: z.array(z.looseObject({ message: z.string() })).optional(),
});
const searchSchema = z.object({
  search: z.object({
    nodes: z.array(z.object({ nameWithOwner: z.string() }).partial()),
  }),
});

const issueList = (labels: string[]) =>
  `issues(first: 4, states: OPEN, labels: ${JSON.stringify(labels)}, orderBy: {field: UPDATED_AT, direction: DESC}) { totalCount nodes { number title updatedAt assignees(first: 1) { totalCount } labels(first: 4) { nodes { name } } } }`;

const REPO_FIELDS = `nameWithOwner isPrivate isArchived stargazerCount forkCount pushedAt
  licenseInfo { spdxId } primaryLanguage { name }
  owner { __typename ... on Organization { name isVerified websiteUrl } }
  easy: ${issueList(['good first issue', 'good-first-issue', 'beginner', 'easy'])}
  big: ${issueList(['help wanted', 'feature', 'feature request', 'enhancement', 'roadmap', 'Good Difficult Issue'])}
  closed: pullRequests(last: ${RECENT_PRS}, states: [MERGED, CLOSED]) { nodes { merged authorAssociation author { __typename login } } }
  ${POLICY_FILES.map((file, index) => `f${index}: object(expression: "HEAD:${file}") { ... on Blob { text } }`).join('\n  ')}`;

async function graphql(query: string): Promise<z.infer<typeof replySchema>> {
  const token = await brokerableGithubToken();
  if (!token) {
    throw new Error('kyto has no working GitHub token right now.');
  }
  const response = await fetch('https://api.github.com/graphql', {
    body: JSON.stringify({ query }),
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    method: 'POST',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`GitHub answered ${response.status}.`);
  }
  return replySchema.parse(await response.json());
}

function policyLines(repo: z.infer<typeof repoSchema>): string[] {
  const lines: string[] = [];
  for (const [index, file] of POLICY_FILES.entries()) {
    const text = blobSchema.safeParse(repo[`f${index}`] ?? null).data?.text;
    for (const line of text?.split('\n') ?? []) {
      const clean = line.replace(/<!--.*?-->/gu, '').trim();
      if (clean && DECIDES.test(clean)) {
        lines.push(`${file}: ${clean.slice(0, POLICY_LINE_CHARS)}`);
      }
    }
  }
  return [...new Set(lines)].slice(0, POLICY_LINES);
}

function describeRepo(repo: z.infer<typeof repoSchema>) {
  // A member's own PR says nothing about how outsiders fare, nor a bot's.
  const outside = repo.closed.nodes.filter(
    ({ author, authorAssociation }) =>
      author?.__typename === 'User' &&
      !['MEMBER', 'OWNER', 'COLLABORATOR'].includes(authorAssociation)
  );
  const issues = ({ nodes, totalCount }: z.infer<typeof issuesSchema>) => ({
    open: totalCount,
    unassigned: nodes
      .filter(({ assignees }) => assignees.totalCount === 0)
      .map(
        ({ labels, number, title }) =>
          `#${number} ${title.slice(0, 110)} [${labels?.nodes.map(({ name }) => name).join(', ')}]`
      ),
  });
  return {
    ...(repo.isArchived ? { archived: true } : {}),
    bigIssues: issues(repo.big),
    easyIssues: issues(repo.easy),
    forks: repo.forkCount,
    language: repo.primaryLanguage?.name,
    lastPush: repo.pushedAt?.slice(0, 10),
    license: repo.licenseInfo?.spdxId ?? 'none',
    outsiderPrs: `${outside.filter(({ merged }) => merged).length} merged, ${outside.filter(({ merged }) => !merged).length} closed unmerged, of the last ${repo.closed.nodes.length} finished PRs`,
    owner:
      repo.owner.__typename === 'Organization'
        ? `${repo.owner.name ?? 'organization'}${repo.owner.isVerified ? ', verified domain' : ''}${repo.owner.websiteUrl ? ` (${repo.owner.websiteUrl})` : ''}`
        : 'a person',
    policy: policyLines(repo),
    repo: repo.nameWithOwner,
    stars: repo.stargazerCount,
  };
}

export function auditGithubReposTool() {
  return tool({
    description: `Compare up to ${MAX_REPOS} public GitHub repos in one call: stars, licence, last push, who owns it, how outsiders' pull requests fare, the lines of its contributing and AI rules that decide whether a PR is welcome, and its open unassigned easy and big issues. Use it for "find me a repo to contribute to", "does X take AI pull requests" or any comparison of repos, instead of scanning them with \`gh\`. Give \`repos\`, or a GitHub search \`query\` to pick them. Read the full policy file before promising that a PR will be accepted.`,
    inputSchema: z.object({
      query: z
        .string()
        .max(200)
        .optional()
        .describe(
          'A GitHub repo search, e.g. "org:vercel stars:>5000" or "language:python topic:agents stars:>20000 pushed:>2026-11-01".'
        ),
      repos: z
        .array(z.string().regex(REPO_NAME, 'owner/name'))
        .max(MAX_REPOS)
        .optional(),
    }),
    execute: async ({ query, repos = [] }) => {
      try {
        const names = new Set(repos);
        if (query) {
          const reply = await graphql(
            `query { search(type: REPOSITORY, first: ${MAX_REPOS}, query: ${JSON.stringify(query)}) { nodes { ... on Repository { nameWithOwner } } } }`
          );
          for (const node of searchSchema.parse(reply.data).search.nodes) {
            if (node.nameWithOwner) {
              names.add(node.nameWithOwner);
            }
          }
        }
        const wanted = [...names].slice(0, MAX_REPOS);
        if (wanted.length === 0) {
          return {
            error: query
              ? 'That search matches no repository.'
              : 'Give repos, or a query.',
            success: false,
          };
        }
        const chunks: string[][] = [];
        for (let index = 0; index < wanted.length; index += REPOS_PER_QUERY) {
          chunks.push(wanted.slice(index, index + REPOS_PER_QUERY));
        }
        const found: ReturnType<typeof describeRepo>[] = [];
        const unread: string[] = [];
        await Promise.all(
          chunks.map(async (chunk) => {
            const reply = await graphql(
              `query { ${chunk
                .map((name, index) => {
                  const [owner, repo] = name.split('/');
                  return `r${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) { ${REPO_FIELDS} }`;
                })
                .join('\n')} }`
            ).catch(() => undefined);
            for (const [index, name] of chunk.entries()) {
              const repo = repoSchema.safeParse(reply?.data?.[`r${index}`]);
              // Read with kyto's own token, which sees private repos other
              // people shared with it: those stay between it and them.
              if (repo.success && !repo.data.isPrivate) {
                found.push(describeRepo(repo.data));
              } else {
                unread.push(name);
              }
            }
          })
        );
        return {
          repos: found.sort((a, b) => b.stars - a.stars),
          ...(unread.length > 0
            ? {
                notRead: unread,
                notReadNote:
                  'Not public, renamed, or GitHub did not answer in time.',
              }
            : {}),
          success: found.length > 0,
        };
      } catch (error) {
        return { error: errorMessage(error), success: false };
      }
    },
  });
}
