import type { Logger } from '@repo/logging/logger';
import type { WebClient } from '@slack/web-api';
import { z } from 'zod';

// ChatStreamer's text buffer size: fewer appendStream calls for the same text.
export const STREAM_BUFFER_CHARS = 256;
export const startedStreamSchema = z.looseObject({ ts: z.string() });

/**
 * `chatStream` at a channel's TOP level, which Slack allows only in a code
 * channel. The SDK's streamer insists on a `thread_ts` (its types do, even in
 * v8), so this speaks chat.startStream/appendStream/stopStream itself, the
 * same way and with the same text buffer.
 */
export class TopLevelStreamer {
  private readonly args: { channel: string } & Record<string, unknown>;
  private buffer = '';
  private readonly client: WebClient;
  private readonly logger: Logger;
  // Slack refused to start the stream: what would have gone in it is dropped,
  // not thrown — it holds only the plan's task cards (the reply itself is
  // posted on its own), and those are not worth failing the turn over.
  private refused = false;
  private streamTs: string | undefined;

  constructor({
    args,
    client,
    logger,
  }: {
    args: { channel: string } & Record<string, unknown>;
    client: WebClient;
    logger: Logger;
  }) {
    this.args = args;
    this.client = client;
    this.logger = logger;
  }

  get ts(): string | undefined {
    return this.streamTs;
  }

  async append({
    chunks,
    markdown_text,
  }: {
    chunks?: unknown[];
    markdown_text?: string;
  }): Promise<void> {
    if (markdown_text) {
      this.buffer += markdown_text;
    }
    if (chunks || this.buffer.length >= STREAM_BUFFER_CHARS) {
      await this.flush(chunks);
    }
  }

  async stop({ blocks }: { blocks?: unknown[] } = {}): Promise<void> {
    if (!this.streamTs) {
      await this.flush();
    }
    if (this.refused || !this.streamTs) {
      return;
    }
    await this.client.apiCall('chat.stopStream', {
      ...(blocks ? { blocks } : {}),
      channel: this.args.channel,
      chunks: this.takeBuffer(),
      ts: this.streamTs,
    });
  }

  private takeBuffer(): unknown[] {
    const text = this.buffer;
    this.buffer = '';
    return text ? [{ text, type: 'markdown_text' }] : [];
  }

  private async flush(chunks: unknown[] = []): Promise<void> {
    const all = [...this.takeBuffer(), ...chunks];
    if (this.refused || all.length === 0) {
      return;
    }
    if (this.streamTs) {
      await this.client.apiCall('chat.appendStream', {
        channel: this.args.channel,
        chunks: all,
        ts: this.streamTs,
      });
      return;
    }
    try {
      const started = await this.client.apiCall('chat.startStream', {
        ...this.args,
        chunks: all,
      });
      this.streamTs = startedStreamSchema.parse(started).ts;
    } catch (error) {
      this.refused = true;
      this.logger.warn(
        { channel: this.args.channel, err: error },
        '[harness] top-level stream refused; dropping its cards'
      );
    }
  }
}
