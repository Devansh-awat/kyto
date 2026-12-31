import { z } from 'zod';

/**
 * A write that only CLOSES one PR or issue, read out of the request. The proxy
 * lets the person who had kyto open that PR or issue close it without the
 * owner's trust (owner's call 2026-12-22: "undo everything" on kyto's own
 * PR #25 on hackclub/cocoa went to the owner as a third-party write, and his
 * late Approve then granted trust on the whole repo).
 *
 * Closing only, never editing: a vetted PR whose text could be rewritten
 * afterwards would post whatever it liked past the contribution review.
 */
export type CloseTarget =
  | { kind: 'issue' | 'pr'; number: number; repo: string }
  | { kind: 'issue' | 'pr'; nodeId: string };

const REST_CLOSE =
  /^repos\/(?<owner>[^/]+)\/(?<repo>[^/]+)\/(?<kind>pulls|issues)\/(?<number>\d+)$/u;
const restCloseBody = z.strictObject({
  state: z.literal('closed'),
  state_reason: z.string().optional(),
});

const CLOSE_MUTATIONS = new Map<string, 'issue' | 'pr'>([
  ['closeIssue', 'issue'],
  ['closePullRequest', 'pr'],
]);
// The operation's own header (`mutation Name($input: X!)`) is not a field.
const OPERATION_HEADER = /^\s*mutation\b\s*\w*\s*(?:\([^)]*\))?/u;
const FIELD_CALL = /(?<field>\w+)\s*\(/gu;
const closeInput = z.strictObject({
  clientMutationId: z.string().optional(),
  issueId: z.string().optional(),
  pullRequestId: z.string().optional(),
  stateReason: z.string().optional(),
});
const graphqlBody = z.object({
  query: z.string(),
  variables: z.object({ input: closeInput }),
});

export function closeTarget({
  body,
  method,
  rest,
}: {
  body: string | undefined;
  method: string;
  /** The REST path after the API prefix, or undefined for GraphQL. */
  rest?: string;
}): CloseTarget | undefined {
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(body ?? '');
  } catch {
    return;
  }
  if (rest !== undefined) {
    const match = REST_CLOSE.exec(rest.split('?')[0] ?? '');
    if (
      method !== 'PATCH' ||
      !match ||
      !restCloseBody.safeParse(parsedBody).success
    ) {
      return;
    }
    return {
      kind: match[3] === 'pulls' ? 'pr' : 'issue',
      number: Number(match[4]),
      repo: `${match[1]}/${match[2]}`.toLowerCase(),
    };
  }
  const graphql = graphqlBody.safeParse(parsedBody);
  if (method !== 'POST' || !graphql.success) {
    return;
  }
  const { query } = graphql.data;
  if (!OPERATION_HEADER.test(query)) {
    return;
  }
  // Exactly ONE field call in the whole mutation, and it is a close: a second
  // field (aliased or not) would ride along unchecked.
  const calls = [
    ...query.replace(OPERATION_HEADER, '').matchAll(FIELD_CALL),
  ].map((match) => match[1] ?? '');
  const kind = CLOSE_MUTATIONS.get(calls[0] ?? '');
  if (calls.length !== 1 || !kind) {
    return;
  }
  if (!/\(\s*input\s*:\s*\$input\s*\)/u.test(query)) {
    return;
  }
  const { input } = graphql.data.variables;
  const nodeId = kind === 'pr' ? input.pullRequestId : input.issueId;
  if (!nodeId || (kind === 'pr' ? input.issueId : input.pullRequestId)) {
    return;
  }
  return { kind, nodeId };
}
