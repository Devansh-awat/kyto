import { describe, expect, test } from 'bun:test';
import { closeTarget } from './own-close';

const graphql = (query: string, input: Record<string, unknown>) =>
  closeTarget({
    body: JSON.stringify({ query, variables: { input } }),
    method: 'POST',
  });

describe('closeTarget', () => {
  test("gh pr close's mutation is a close of that PR", () => {
    expect(
      graphql(
        'mutation PullRequestClose($input:ClosePullRequestInput!){closePullRequest(input:$input){pullRequest{id}}}',
        { pullRequestId: 'PR_1' }
      )
    ).toEqual({ kind: 'pr', nodeId: 'PR_1' });
  });

  test('a REST close of an issue names its repo and number', () => {
    expect(
      closeTarget({
        body: '{"state":"closed","state_reason":"not_planned"}',
        method: 'PATCH',
        rest: 'repos/HackClub/cocoa/issues/7',
      })
    ).toEqual({ kind: 'issue', number: 7, repo: 'hackclub/cocoa' });
  });

  test('an edit is not a close, even alongside one', () => {
    expect(
      closeTarget({
        body: '{"state":"closed","body":"new text past the review"}',
        method: 'PATCH',
        rest: 'repos/hackclub/cocoa/pulls/25',
      })
    ).toBeUndefined();
    expect(
      graphql(
        'mutation($input:UpdatePullRequestInput!){updatePullRequest(input:$input){pullRequest{id}}}',
        { pullRequestId: 'PR_1' }
      )
    ).toBeUndefined();
  });

  test('a second field riding along refuses the whole mutation', () => {
    expect(
      graphql(
        'mutation($input:ClosePullRequestInput!){closePullRequest(input:$input){pullRequest{id}} x: deleteRef(input:{refId:"R"}){clientMutationId}}',
        { pullRequestId: 'PR_1' }
      )
    ).toBeUndefined();
  });

  test('an inline input or a mismatched id is not understood', () => {
    expect(
      graphql(
        'mutation{closePullRequest(input:{pullRequestId:"PR_1"}){pullRequest{id}}}',
        {}
      )
    ).toBeUndefined();
    expect(
      graphql(
        'mutation($input:CloseIssueInput!){closeIssue(input:$input){issue{id}}}',
        { pullRequestId: 'PR_1' }
      )
    ).toBeUndefined();
  });
});
