export class WatchCheckError extends Error {
  readonly sandboxMs: number;
  constructor(sandboxMs: number, message: string) {
    super(message);
    this.sandboxMs = sandboxMs;
  }
}
