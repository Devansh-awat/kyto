/**
 * The owner's Vercel gateway key reached its global daily cap. Not a
 * SharedCapError: it ends only the gateway attempt, and the turn falls on to
 * whatever is left (Gemini).
 */
export class GatewayCapError extends Error {
  constructor(capUsd: number) {
    super(
      `kyto's Vercel gateway key reached its $${capUsd} daily cap; it resets at midnight UTC.`
    );
    this.name = 'GatewayCapError';
  }
}
