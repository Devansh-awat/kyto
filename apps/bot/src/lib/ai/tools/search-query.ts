// What a person or a model writes as a Slack search, made into what Slack
// actually understands. Pure, so it is tested without a Slack.

// `in:C0123ABCD` and `in:#C0123ABCD` match nothing and say so with an empty
// ok, which read as "not in that channel" (#380); `in:<#C0123ABCD>` and
// `in:#name` both work (checked 2026-10-17, 2026-12-23).
const IN_CHANNEL_ID = /\bin:#?(?<channelId>[CGD][A-Z0-9]{8,})\b/gu;

// #294: Slack search has no OR, so "a OR b" searched for all three words
// together and its honest 0 read as "neither was said".
const OR_SPLIT = /\s+OR\s+(?=(?:[^"]*"[^"]*")*[^"]*$)/u;
const MAX_OR_PARTS = 8;
const LEADING_FILTERS =
  /^(?:-?(?:in|from|to|with|before|after|on|during|has|hasmy|is|filename|ext|creator):{1,2}(?:"[^"]*"|<[^>]*>|\S+)\s+)+/iu;

export function slackQuery(asked: string): string {
  return asked.replace(IN_CHANNEL_ID, 'in:<#$1>');
}

export interface OrSearch {
  /** The filters written before the first term, put on every part. */
  filters: string;
  /** Parts past the limit, not searched. */
  left: string[];
  parts: string[];
}

/**
 * "in:#a from:@b x OR y" as one search per term. The filters at the front are
 * meant for every term: applied to the first only, the rest searched the whole
 * workspace (#381). A part that starts with filters of its own keeps those.
 */
export function splitOr(asked: string): OrSearch | undefined {
  const [first = '', ...rest] = asked.trim().split(OR_SPLIT);
  if (rest.length === 0) {
    return;
  }
  const filters = LEADING_FILTERS.exec(`${first} `)?.[0].trim() ?? '';
  const parts = [
    first.trim(),
    ...rest.map((part) => {
      const term = part.trim();
      return !filters || LEADING_FILTERS.test(`${term} `)
        ? term
        : `${filters} ${term}`;
    }),
  ];
  return {
    filters,
    left: parts.slice(MAX_OR_PARTS),
    parts: parts.slice(0, MAX_OR_PARTS),
  };
}
