import { CommandExitError, Sandbox } from '@e2b/code-interpreter';
import type { Logger } from '@repo/logging/logger';
import { sandboxConfig as config } from './config';
import { DISPLAY_INSTALL_COMMAND } from './display';
import { GIT_HARDEN_COMMAND } from './git-safety';

// NO GitHub credential of any kind is placed in, or brokered into, a sandbox.
//
// Until 2026-08-06 the real PAT was injected by an E2B egress rule that rewrote
// `Authorization` on every github.com request. The token was genuinely
// unextractable, but that missed the point: EVERY process in the box was
// authenticated as `kyto-agent` — a shell script, a background job, sshx, tmate
// — while the guard only ever saw strings that had passed through a kyto tool.
// The credential now lives host-side in `lib/github-proxy`, which `gh` and
// `git` are pointed at (see `githubProxyEnv` / `githubProxyGitConfig`), and it
// classifies and guards each request itself. Do NOT reintroduce a `network`
// rule carrying the token.

// There is no terminal in the sandbox, so a git command that decides it needs
// credentials has nobody to ask. Without these it still TRIES, and the failure
// comes back as `could not read Username for 'https://github.com': No such
// device or address` — which reads like a broken environment and sent a whole
// turn down the wrong path (it was actually a revoked token being rejected by
// GitHub). Turning prompting off makes git fail immediately with the real
// authentication error instead.
//
// Set on `this.env`, which run() merges into EVERY command, so a sandbox
// resumed from before this existed picks it up too — unlike create-time envs.
const GIT_NON_INTERACTIVE: Record<string, string> = {
  GIT_ASKPASS: '/bin/echo',
  GIT_TERMINAL_PROMPT: '0',
};

// Bounds how long a turn's end (and the sandbox's pause) waits on one.
const ABORT_COMMAND_TIMEOUT_MS = 15_000;
// What a failed bootstrap step writes to stderr, so its log can name it.
const BOOTSTRAP_FAILED = 'kyto-bootstrap failed:';
// A read lands whole in the bot's memory, at two to three times the file's
// size before a caller sees it, and every thread shares that one process: one
// model-chosen dataset or video could take kyto down for everyone. Above the
// largest whole read a caller makes (a site deploy's 50 MB per file).
const MAX_READ_BYTES = 64 * 1024 * 1024;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isMissingSandboxError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  return (
    message.includes('not found') ||
    message.includes('404') ||
    message.includes('does not exist') ||
    // A 409 "cannot be resumed with its memory": E2B paused it while its guest
    // agent was unresponsive, so the memory snapshot is unusable and EVERY
    // resume of that id fails the same way. Kept as a live id, the thread's
    // sandbox stayed dead turn after turn (#277). It is as gone as a 404.
    message.includes('cannot be resumed')
  );
}

function commandTimeoutMs(): number {
  return Math.max(config.timeoutMs, config.executionTimeoutMs + 60_000);
}

/**
 * Where a thread's sandbox id is remembered between turns. Injected by the
 * caller so this package stays free of a database dependency.
 */
export interface SandboxStore {
  clear: (threadId: string) => Promise<void>;
  /** The sandbox id last used by this thread, if any. */
  load: (threadId: string) => Promise<string | null>;
  save: (threadId: string, sandboxId: string) => Promise<void>;
}

/**
 * A lazy E2B sandbox: `Sandbox.create` happens on the first operation that
 * needs it, so a chat-only turn costs zero E2B.
 *
 * Lifetime depends on `store`. Without one the sandbox is ephemeral — killed at
 * `destroy()`, nothing carries over. With one it is PERSISTENT PER THREAD: the
 * sandbox id is remembered, `destroy()` pauses instead of killing, and the next
 * turn in that thread reconnects to the same filesystem (`Sandbox.connect`
 * auto-resumes a paused sandbox). A paused sandbox costs storage, not compute.
 *
 * The create-time `envs` are fixed at CREATE time and therefore stale on a
 * resumed sandbox. Per-command env is re-sent on every `run()`, so short-lived
 * secrets (the per-turn Slack and GitHub proxy tokens) are always current.
 */
// How many live LazySandbox objects in this process hold each persistent
// session's sandbox. Two turns can share one: a reminder firing into a thread
// mid-turn, or two threads of a code channel (one sandbox per channel). The
// first to finish used to pause it under the other, whose next command then
// failed. Only the LAST holder pauses.
const holders = new Map<string, number>();

// E2B stops a sandbox that has run for an hour without a pause (Hobby tier),
// and pausing and resuming resets that clock. A 64-minute turn lost its
// sandbox and every file in it that way (2026-10-03, #26), because kyto only
// paused at turn end. Past this, the next command first pauses and resumes it
// (owner's number: 50 minutes, 2026-10-08).
const MAX_CONTINUOUS_RUN_MS = 50 * 60 * 1000;
// Past what a caller asks for, so the last moments of a wait aren't cut.
const KEEP_ALIVE_MARGIN_MS = 5 * 60 * 1000;
// Kyto looked for someone's videos in a new thread's empty sandbox while they
// sat in the old thread's, and reported them gone (#419).
const NEW_SANDBOX_NOTICE =
  "[kyto: this thread's sandbox has just been created and is EMPTY. Files made in another thread are in that thread's own sandbox, not lost: copyFromThread brings them here.]";
const LOST_SANDBOX_NOTICE =
  "[kyto: this thread's sandbox had been shut down and was made again, so files from earlier in this thread are gone. Say so if they mattered.]";
// Per sandbox id, not per instance: both kytos in a thread share one sandbox,
// and the clock is the sandbox's.
const runningSince = new Map<string, number>();
const LATE_RELEASE_MS = 2 * 60 * 1000;
// Commands in flight per sandbox id. A pause under one ends its stream just
// as E2B's own stop did, so it waits until none are running.
const inFlight = new Map<string, number>();

// Materializations in flight per session. Two LazySandbox instances share a
// session in a code channel (one per thread, one sandbox per channel); both
// finding no row used to create TWO sandboxes, the second save overwrote the
// first, and the first was orphaned at E2B. The second now waits and then
// reconnects to the one the first created.
const materializing = new Map<string, Promise<unknown>>();

export async function materializeOnce<T>(
  sessionId: string | undefined,
  run: () => Promise<T>
): Promise<T> {
  if (!sessionId) {
    return run();
  }
  const previous = materializing.get(sessionId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(run);
  materializing.set(sessionId, next);
  try {
    return await next;
  } finally {
    if (materializing.get(sessionId) === next) {
      materializing.delete(sessionId);
    }
  }
}

export class LazySandbox {
  readonly workDir = config.workdir;

  private readonly apiKey: string;
  private readonly bootstrapCommand: string | undefined;
  private readonly env: Record<string, string>;
  private readonly logger: Logger;
  private readonly sessionId: string | undefined;
  private readonly store: SandboxStore | undefined;
  private sandbox: Sandbox | null = null;
  private creating: Promise<Sandbox> | null = null;
  private released = false;
  private lateReleaseTimer: ReturnType<typeof setTimeout> | undefined;
  private notice: string | undefined;
  // `onAbortCommand`s still running; `destroy()` waits for them, or the pause
  // would freeze the very process they were sent to stop.
  private readonly aborting = new Set<Promise<unknown>>();

  constructor({
    apiKey,
    bootstrapCommand,
    env = {},
    logger,
    sessionId,
    store,
  }: {
    apiKey: string;
    /**
     * Shell run once each time the sandbox materializes, before any tool touches
     * it (on a fresh create AND on a resume, so it must be idempotent). For
     * installing helper executables that every later command can rely on.
     */
    bootstrapCommand?: string;
    env?: Record<string, string>;
    logger: Logger;
    sessionId?: string;
    /** Provide to make this thread's sandbox persist across turns. */
    store?: SandboxStore;
  }) {
    this.apiKey = apiKey;
    this.bootstrapCommand = bootstrapCommand;
    this.env = { ...GIT_NON_INTERACTIVE, ...env };
    this.logger = logger;
    this.sessionId = sessionId;
    this.store = store;
  }

  get materialized(): boolean {
    return this.sandbox !== null;
  }

  /** True when this sandbox is remembered across turns for its thread. */
  private get persistent(): boolean {
    return Boolean(this.store && this.sessionId);
  }

  /**
   * Reconnect to the thread's remembered sandbox. Returns null when there is
   * nothing to reconnect to, or when the remembered sandbox is gone (expired,
   * killed out of band) — in which case the stale id is forgotten so the caller
   * falls through to creating a fresh one.
   */
  private async reconnect(): Promise<Sandbox | null> {
    const { sessionId, store } = this;
    if (!(store && sessionId)) {
      return null;
    }
    // A failed load is NOT "nothing remembered": treating it so created a fresh
    // sandbox over the row and orphaned the old one with all its files. One
    // retry, then the error fails the tool call instead.
    const sandboxId = await store
      .load(sessionId)
      .catch(() => store.load(sessionId));
    if (!sandboxId) {
      this.notice = NEW_SANDBOX_NOTICE;
      return null;
    }
    try {
      // Auto-resumes the sandbox when it is paused. The timeout rides along
      // instead of a setTimeout after it, one control-plane round trip fewer.
      return await Sandbox.connect(sandboxId, {
        apiKey: this.apiKey,
        timeoutMs: commandTimeoutMs(),
      });
    } catch (error) {
      // Only a sandbox E2B says is GONE is forgotten. A network blip or a 5xx
      // used to be read the same way: the thread got a fresh, empty sandbox
      // while the old one (and every file in it) was orphaned, still billing.
      if (!isMissingSandboxError(error)) {
        throw error;
      }
      this.logger.info(
        { err: errorText(error), sandboxId },
        '[sandbox] remembered sandbox is gone; creating a fresh one'
      );
      this.notice = LOST_SANDBOX_NOTICE;
      await store.clear(sessionId).catch(() => undefined);
      // An unresumable one still exists (and bills storage) until killed.
      try {
        await Sandbox.kill(sandboxId, { apiKey: this.apiKey });
      } catch {
        // Already gone, or E2B refused: a fresh sandbox is made either way.
      }
      return null;
    }
  }

  private async create(): Promise<Sandbox> {
    const sandbox = await Sandbox.create(config.template, {
      apiKey: this.apiKey,
      envs: this.env,
      metadata: {
        app: 'kyto',
        ...(this.sessionId ? { threadId: this.sessionId } : {}),
      },
      timeoutMs: config.timeoutMs,
      // E2B's default is to KILL a sandbox whose timeout lapses, and two things
      // let it lapse: a restart (the dying process never reaches `destroy()`)
      // and a turn idle for longer than the timeout. Either wiped the thread's
      // files; pausing keeps them for `connect()` to resume.
      lifecycle: { onTimeout: 'pause' },
    });
    await sandbox.files.makeDir(config.workdir).catch(() => undefined);
    if (this.store && this.sessionId) {
      await this.store
        .save(this.sessionId, sandbox.sandboxId)
        .catch((error: unknown) => {
          // A sandbox we can't remember is still a usable sandbox for this
          // turn; it just won't be found again next turn.
          this.logger.warn(
            { err: errorText(error), sandboxId: sandbox.sandboxId },
            '[sandbox] failed to remember sandbox for thread'
          );
        });
    }
    return sandbox;
  }

  /**
   * Install helpers into a freshly materialized sandbox. Best effort: a failed
   * bootstrap must not fail the tool call that triggered materialization — the
   * helper it installs is simply absent, which the caller's command will report.
   */
  private async bootstrap(sandbox: Sandbox): Promise<void> {
    const steps: [label: string, command: string][] = [
      // Git hardening first, and unconditionally: a repo that arrives as a
      // tarball/zip brings its own hooks, and this makes sure none of them can
      // run before any tool touches the workspace. Idempotent, so re-running
      // it on a resumed sandbox is free.
      ['git hardening', GIT_HARDEN_COMMAND],
      // The shared-display helper. Writing a file, not starting a server: a
      // chat-only turn pays nothing, and the first thing that needs a headful
      // browser gets one display that every later caller reuses (display.ts).
      ['display helper install', DISPLAY_INSTALL_COMMAND],
      ...(this.bootstrapCommand
        ? [['bootstrap command', this.bootstrapCommand] as [string, string]]
        : []),
    ];
    // One script, not one RPC per step: each was its own round trip into the
    // sandbox on every materialize. In order, each in its own subshell, so a step that
    // fails (or calls exit) still skips none after it, and says which it was.
    const script = steps
      .map(
        ([label, command]) =>
          `(\n${command}\n) || echo "${BOOTSTRAP_FAILED} ${label} ($?)" >&2`
      )
      .join('\n');
    // Uses commands.run directly, NOT this.run — the latter calls ensure() and
    // would recurse back into materialization.
    await sandbox.commands
      .run(script, { cwd: this.workDir, timeoutMs: 60_000 })
      .then((result) => {
        if (result.stderr.includes(BOOTSTRAP_FAILED)) {
          this.logger.warn(
            { sandboxId: sandbox.sandboxId, stderr: result.stderr.slice(-500) },
            '[sandbox] bootstrap step failed'
          );
        }
      })
      .catch((error: unknown) => {
        this.logger.warn(
          { err: errorText(error), sandboxId: sandbox.sandboxId },
          '[sandbox] bootstrap failed'
        );
      });
  }

  private ensure(): Promise<Sandbox> {
    if (this.released) {
      this.armLateRelease();
    }
    if (this.sandbox) {
      return Promise.resolve(this.sandbox);
    }
    this.creating ??= (async () => {
      const started = Date.now();
      const { resumed, sandbox } = await materializeOnce(
        this.sessionId,
        async () => {
          const found = await this.reconnect();
          return { resumed: found, sandbox: found ?? (await this.create()) };
        }
      );
      const readyMs = Date.now() - started;
      // Already running for another holder: its clock keeps counting.
      if (!(resumed && runningSince.has(sandbox.sandboxId))) {
        runningSince.set(sandbox.sandboxId, Date.now());
      }
      await this.bootstrap(sandbox);
      this.sandbox = sandbox;
      if (this.persistent && this.sessionId) {
        holders.set(this.sessionId, (holders.get(this.sessionId) ?? 0) + 1);
      }
      this.logger.info(
        {
          // E2B's share (resume or create) apart from our own bootstrap, so a
          // slow first tool call says which one was slow.
          bootstrapMs: Date.now() - started - readyMs,
          ms: Date.now() - started,
          resumed: Boolean(resumed),
          sandboxId: sandbox.sandboxId,
        },
        '[sandbox] materialized'
      );
      return sandbox;
    })().finally(() => {
      this.creating = null;
    });
    return this.creating;
  }

  async run({
    abortSignal,
    command,
    env,
    onAbortCommand,
    workingDirectory,
  }: {
    abortSignal?: AbortSignal;
    command: string;
    env?: Record<string, string>;
    onAbortCommand?: string;
    workingDirectory?: string;
  }): Promise<{ exitCode: number; stderr: string; stdout: string }> {
    abortSignal?.throwIfAborted();
    let sandbox = await this.ensure();
    await this.resetHourLimit({ aheadMs: 0, sandbox });
    try {
      // `connect`, not `setTimeout`: it also resumes a sandbox that
      // auto-paused while this turn sat idle past the timeout.
      await sandbox.connect({ timeoutMs: commandTimeoutMs() });
    } catch (error) {
      // A sandbox E2B killed mid-turn: the held handle answered "sandbox was
      // not found" to every later command, so a turn lost all its tools
      // (the coding agent included) until it ended (#26). Start a fresh one instead.
      if (!isMissingSandboxError(error)) {
        throw error;
      }
      this.logger.warn(
        { err: errorText(error), sandboxId: sandbox.sandboxId },
        '[sandbox] sandbox vanished mid-turn; creating a fresh one'
      );
      this.sandbox = null;
      if (this.store && this.sessionId) {
        // ensure() counts this holder again.
        holders.set(this.sessionId, (holders.get(this.sessionId) ?? 1) - 1);
        await this.store.clear(this.sessionId).catch(() => undefined);
      }
      sandbox = await this.ensure();
      this.notice = LOST_SANDBOX_NOTICE;
    }
    // Aborting only drops E2B's stream; the command runs on. Sent on the
    // sandbox already held, never through ensure(), which would resume one
    // destroy() had just paused and leave it running.
    const stop = () => {
      if (!onAbortCommand) {
        return;
      }
      const stopping = sandbox.commands
        .run(onAbortCommand, {
          cwd: workingDirectory ?? this.workDir,
          timeoutMs: ABORT_COMMAND_TIMEOUT_MS,
        })
        .catch((error: unknown) => {
          this.logger.warn(
            { err: errorText(error), sandboxId: sandbox.sandboxId },
            '[sandbox] abort command failed'
          );
        })
        .finally(() => {
          this.aborting.delete(stopping);
        });
      this.aborting.add(stopping);
    };
    abortSignal?.addEventListener('abort', stop, { once: true });
    const runningId = sandbox.sandboxId;
    inFlight.set(runningId, (inFlight.get(runningId) ?? 0) + 1);
    try {
      const result = await sandbox.commands.run(command, {
        cwd: workingDirectory ?? this.workDir,
        envs: { ...this.env, ...env },
        signal: abortSignal,
        timeoutMs: config.executionTimeoutMs,
      });
      return {
        exitCode: result.exitCode,
        stderr: result.stderr,
        stdout: result.stdout,
      };
    } catch (error) {
      if (error instanceof CommandExitError) {
        return {
          exitCode: error.exitCode,
          stderr: error.stderr,
          stdout: error.stdout,
        };
      }
      throw error;
    } finally {
      abortSignal?.removeEventListener('abort', stop);
      const left = (inFlight.get(runningId) ?? 1) - 1;
      if (left > 0) {
        inFlight.set(runningId, left);
      } else {
        inFlight.delete(runningId);
      }
    }
  }

  /**
   * Pauses the sandbox when it would otherwise run past E2B's hour within
   * `aheadMs`. The `connect` every caller makes next resumes it; processes and
   * files carry over.
   */
  private async resetHourLimit({
    aheadMs,
    sandbox,
  }: {
    aheadMs: number;
    sandbox: Sandbox;
  }): Promise<void> {
    const { sandboxId } = sandbox;
    const since = runningSince.get(sandboxId);
    if (
      since === undefined ||
      Date.now() + aheadMs - since <= MAX_CONTINUOUS_RUN_MS ||
      inFlight.get(sandboxId)
    ) {
      return;
    }
    const pauseStarted = Date.now();
    try {
      await sandbox.pause();
      runningSince.set(sandboxId, Date.now());
      this.logger.info(
        {
          ms: Date.now() - pauseStarted,
          ranMinutes: Math.round((pauseStarted - since) / 60_000),
          sandboxId,
        },
        "[sandbox] paused and resumed to reset E2B's hour limit"
      );
    } catch (error) {
      this.logger.warn(
        { err: errorText(error), sandboxId },
        '[sandbox] refresh pause failed'
      );
    }
  }

  /**
   * Keeps the sandbox running through a `wait`: nothing else touches it then,
   * so it crossed E2B's hour limit, or its own timeout, with a job still in it
   * (#396).
   */
  async keepAlive({ ms }: { ms: number }): Promise<void> {
    const { sandbox } = this;
    if (!sandbox) {
      return;
    }
    await this.resetHourLimit({ aheadMs: ms, sandbox });
    await sandbox.connect({
      timeoutMs: Math.max(ms + KEEP_ALIVE_MARGIN_MS, commandTimeoutMs()),
    });
  }

  takeNotice(): string | undefined {
    const { notice } = this;
    this.notice = undefined;
    return notice;
  }

  /** The public hostname E2B routes to `port` inside this sandbox. */
  async getHost(port: number): Promise<string> {
    const sandbox = await this.ensure();
    return sandbox.getHost(port);
  }

  /**
   * A file's size in bytes without reading it into memory, or null if it can't
   * be stat'd (missing file, missing sandbox, or a transient error). The caller
   * treats null as "size unknown" and falls through to its own read, which
   * handles a missing file — so a stat hiccup never blocks a legitimate upload.
   */
  async fileSize({ path }: { path: string }): Promise<number | null> {
    const sandbox = await this.ensure();
    return await sandbox.files
      .getInfo(path)
      .then((info) => Number(info.size))
      .catch(() => null);
  }

  async readBinaryFile({ path }: { path: string }): Promise<Uint8Array | null> {
    const sandbox = await this.ensure();
    const stream = await sandbox.files
      .read(path, { format: 'stream' })
      .catch((error: unknown) => {
        if (isMissingSandboxError(error)) {
          return null;
        }
        throw error;
      });
    if (!stream) {
      return null;
    }
    // Counted as it arrives, so a file past the cap is refused without ever
    // being held whole; a stat first would cost every read a round trip.
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.byteLength;
      if (size > MAX_READ_BYTES) {
        // Leaving the loop cancels the stream.
        throw new Error(
          `${path} is over ${MAX_READ_BYTES / 1024 / 1024} MB, too large to read whole. Work on it inside the sandbox instead: head, tail, grep, split, or a script.`
        );
      }
      chunks.push(chunk);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  async readTextFile({ path }: { path: string }): Promise<string | null> {
    const bytes = await this.readBinaryFile({ path });
    return bytes ? new TextDecoder().decode(bytes) : null;
  }

  async writeBinaryFile({
    content,
    path,
  }: {
    content: Uint8Array;
    path: string;
  }): Promise<void> {
    const sandbox = await this.ensure();
    // Copy to a standalone ArrayBuffer (a Uint8Array view may be offset).
    await sandbox.files.write(path, content.slice().buffer as ArrayBuffer);
  }

  async writeTextFile({
    content,
    path,
  }: {
    content: string;
    path: string;
  }): Promise<void> {
    await this.writeBinaryFile({
      content: new TextEncoder().encode(content),
      path,
    });
  }

  /**
   * Releases the sandbox iff it was materialized; a chat-only turn is a no-op.
   * A persistent sandbox is PAUSED (its filesystem survives for the thread's
   * next turn); an ephemeral one is killed outright. A pause that fails falls
   * back to a kill, so a sandbox is never left running and billing.
   */
  /**
   * A background subagent keeps using its parent's sandbox after the parent
   * turn has released it. Each use re-materializes and takes a holder that no
   * `destroy()` would ever give back, so the sandbox was never paused again.
   * Uses after release therefore pause it themselves once they go quiet.
   */
  private armLateRelease(): void {
    clearTimeout(this.lateReleaseTimer);
    this.lateReleaseTimer = setTimeout(() => {
      const id = this.sandbox?.sandboxId;
      if (id && (inFlight.get(id) ?? 0) > 0) {
        this.armLateRelease();
        return;
      }
      this.destroy().catch((error: unknown) => {
        this.logger.warn(
          { err: errorText(error) },
          '[sandbox] late release failed'
        );
      });
    }, LATE_RELEASE_MS);
  }

  async destroy(): Promise<void> {
    this.released = true;
    clearTimeout(this.lateReleaseTimer);
    const pending = this.creating;
    if (pending) {
      await pending.catch(() => undefined);
    }
    await Promise.all(this.aborting);
    const { sandbox } = this;
    this.sandbox = null;
    if (!sandbox) {
      return;
    }
    if (this.persistent && this.sessionId) {
      const left = (holders.get(this.sessionId) ?? 1) - 1;
      if (left > 0) {
        holders.set(this.sessionId, left);
        return;
      }
      holders.delete(this.sessionId);
    }
    if (this.persistent) {
      // `pause()` resolves false when it was ALREADY paused — still persisted,
      // still resumable. Only a thrown error means we failed to snapshot it.
      const pauseStarted = Date.now();
      const failure = await sandbox
        .pause()
        .then(() => undefined)
        .catch((error: unknown) => error);
      if (!failure) {
        runningSince.delete(sandbox.sandboxId);
        this.logger.info(
          { ms: Date.now() - pauseStarted, sandboxId: sandbox.sandboxId },
          '[sandbox] paused'
        );
        return;
      }
      this.logger.warn(
        { err: errorText(failure), sandboxId: sandbox.sandboxId },
        '[sandbox] pause failed; killing instead'
      );
      // Couldn't snapshot it, so the id we remembered is about to be useless.
      if (this.sessionId) {
        await this.store?.clear(this.sessionId).catch(() => undefined);
      }
    }
    runningSince.delete(sandbox.sandboxId);
    await sandbox.kill().catch((error: unknown) => {
      this.logger.warn(
        { err: errorText(error), sandboxId: sandbox.sandboxId },
        '[sandbox] kill failed'
      );
    });
  }
}
