/**
 * The person's own daily share of the Hack Club budget is spent. The message IS
 * the notice they get; it must not match the provider spend-limit patterns,
 * which write Hack Club off for everyone.
 */
export class SharedCapError extends Error {
  constructor(capUsd: number, options?: { cause?: unknown }) {
    super(
      `_you've hit today's limit on my shared ai budget (about $${capUsd.toFixed(2)} of usage). it resets at midnight utc. to keep going now, connect your own model key in my app home under models, and the shared limit stops applying to you_`,
      options
    );
    this.name = 'SharedCapError';
  }
}
