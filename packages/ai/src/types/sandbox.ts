export interface SandboxContext {
  session: {
    /** The public hostname that reaches `port` inside the sandbox. */
    getHost: (port: number) => PromiseLike<string>;
    readBinaryFile: (input: { path: string }) => PromiseLike<Uint8Array | null>;
    /** A file's size in bytes without reading it, or null if it can't stat. */
    fileSize: (input: { path: string }) => PromiseLike<number | null>;
    writeBinaryFile: (input: {
      content: Uint8Array;
      path: string;
    }) => PromiseLike<void>;
    run: (input: {
      command: string;
      workingDirectory?: string;
      env?: Record<string, string>;
      abortSignal?: AbortSignal;
      /**
       * Run in the sandbox if `abortSignal` fires, before it is released.
       * Aborting only drops the connection — the command itself keeps going.
       */
      onAbortCommand?: string;
    }) => PromiseLike<{ exitCode: number; stderr: string; stdout: string }>;
    /**
     * Release the sandbox. On a persistent (per-thread) sandbox this PAUSES it —
     * the filesystem survives and the next call transparently resumes it — so a
     * long `wait` can suspend it rather than pay for idle compute.
     */
    destroy: () => PromiseLike<void>;
    /**
     * Before a stretch with no command running: keeps the sandbox, and what
     * runs in it, going for `ms`. A no-op for one that was never started.
     */
    keepAlive?: (input: { ms: number }) => PromiseLike<void>;
    /**
     * What the model must hear about the sandbox itself, once: it is new and
     * empty, or it was lost with its files.
     */
    takeNotice?: () => string | undefined;
  };
  sessionWorkDir: string;
}
