import type { TextStreamPart, ToolSet } from 'ai';
import type { StreamChunk } from '@/harness/types';
import logger from '@/lib/logger';
import { deepErrorText, errorStatus } from '@/lib/utils/error';
import { clamp } from '@/lib/utils/text';
import type { CardBudget } from './cards';
import { createCardBudget } from './cards';
import type { SplitResult } from './inline-reasoning';
import { createInlineReasoningSplitter } from './inline-reasoning';
import type { ClosedReasoning } from './reasoning-tracker';
import { createReasoningTracker } from './reasoning-tracker';
import { renderTask } from './tasks';
import type { StreamTiming } from './timing';
import { createStreamTimer } from './timing';
import { createToolComplaintFilter } from './tool-complaints';
import { createToolMarkupFilter } from './tool-markup';

const REASONING_OUTPUT_MAX_LENGTH = 2800;
// How much leaked tool markup to keep in the log line. Enough to see which
// tool the model was trying to call without dumping a Block Kit payload.
const MARKUP_LOG_MAX_LENGTH = 400;

// Opt-in raw-stream dump for diagnosing the Thinking card (e.g. "N more steps"
// showing where reasoning should be). Set KYTO_LOG_FULLSTREAM=1 and restart to
// log every fullStream part's type + a text snippet, so a real turn's parts can
// be read back from the container logs (`grep fullStream`).
// Off by default — it is verbose and per-part.
const LOG_FULLSTREAM = process.env.KYTO_LOG_FULLSTREAM === '1';
const FULLSTREAM_SNIPPET_MAX = 240;

// A short, safe text snippet from any stream part for the diagnostic log above.
function fullStreamSnippet(part: { type: string } & Record<string, unknown>) {
  let text: string | undefined;
  if (typeof part.text === 'string') {
    ({ text } = part);
  } else if (typeof part.toolName === 'string') {
    text = `tool:${part.toolName}`;
  }
  return {
    id: typeof part.id === 'string' ? part.id : undefined,
    text: text ? clamp(text, FULLSTREAM_SNIPPET_MAX) : undefined,
    type: part.type,
  };
}
// How much of a provider error body to keep in the log. Enough to see the real
// upstream message (rate limit, context length, budget) without dumping a whole
// request body into the journal.
const ERROR_LOG_MAX_LENGTH = 800;

/**
 * What one model attempt's stream actually emitted. Logged at the end of every
 * attempt so a turn that went quiet can be explained from the journal alone:
 * zero text with tool calls is a silent completion, a non-empty `errors` with a
 * `tool-calls` last finish reason is a provider that died mid-task.
 */
export interface StreamTally {
  errors: string[];
  finishReasons: string[];
  /** The model wrote a tool call as TEXT: that call never ran (#363). */
  leakedToolMarkup: boolean;
  reasoningParts: number;
  textChars: number;
  timing?: StreamTiming;
  toolCalls: number;
  toolResults: number;
  /**
   * Calls that got neither a result nor an error before the stream ended: the
   * provider cut the step while they ran, so their work never landed (#361).
   */
  unfinishedToolCalls: number;
}

export interface StreamError {
  error: unknown;
  message: string;
  status?: number;
}

export async function* renderStream({
  budget,
  context,
  dropToolComplaints = false,
  emitText = false,
  knownTools,
  onTextDelta,
  onReasoning,
  onSkip,
  onToolActivity,
  onToolInputStart,
  onToolResult,
  onError,
  onFinish,
  onStepUsage,
  onTally,
  secret = false,
  stream,
}: {
  /**
   * Which plan cards fit in the plan message currently open. Owned by the
   * CALLER, because a plan message ends where renderStream cannot see (a
   * segment split, a 4.5-minute card rotation) — see cards.ts. A caller that
   * renders into exactly one message can leave it out.
   */
  budget?: CardBudget;
  /** Attempt identity (model/provider/threadId) folded into every log line. */
  context?: Record<string, unknown>;
  /**
   * This call asked the model for PROSE ONLY — finish the cut-off sentence, write
   * the report you skipped — so a sentence about tools being missing cannot be a
   * legitimate answer and is dropped from the reply (see tool-complaints.ts).
   * Off by default: on a normal turn "which tools do you have?" must still get an
   * honest answer.
   */
  dropToolComplaints?: boolean;
  /** Receives the attempt's tally once the stream ends (for the caller's log). */
  onTally?: (tally: StreamTally) => void;
  /** A `!secret` turn: tool calls are logged by name only, never their I/O. */
  secret?: boolean;
  // When true, reply text is ALSO yielded as plain strings (the message body),
  // not only routed through onTextDelta, so a streamed message shows the
  // response in-body, alongside the plan cards.
  emitText?: boolean;
  knownTools?: ReadonlySet<string>;
  onTextDelta?: (text: string) => PromiseLike<void> | void;
  // Fires once per completed reasoning block with its full text. The agent loop
  // keeps the turn's reasoning so the NEXT turn in the thread can be shown what
  // kyto was thinking last time (lib/agent/thinking.ts) — Slack replays what was
  // said, never what was thought, so without this every turn starts from cold.
  onReasoning?: (text: string) => void;
  onSkip?: () => void;
  // Fires on the first real (non-phantom, registered) tool call. Lets the agent
  // loop tell "the model did actual work" apart from a truly empty completion,
  // so a turn that ran tools is never discarded as empty and restarted on a
  // fresh model (which would re-do all the work and burn the fallback chain).
  onToolActivity?: (toolName: string) => void;
  // Fires when the model STARTS writing a tool call's arguments — before it is
  // known whether the call will arrive whole. The agent loop uses it to tell an
  // output cap that fell inside a tool call from one that fell inside the reply.
  onToolInputStart?: () => void;
  // Fires once per completed (non-phantom, non-skip) tool call with its input and
  // output. Lets the agent loop stash gathered results so that if a later step
  // truncates and the turn falls back to another model, those results can be
  // replayed into the fallback prompt — the new model answers from them instead
  // of re-running the same tools (e.g. re-doing identical web searches).
  onToolResult?: (info: {
    toolName: string;
    input: unknown;
    output: unknown;
  }) => void;
  // Fires for each stream-level error part (e.g. a provider 429 swallowed into
  // the stream). Lets the agent loop react to provider conditions — like a
  // HackClub "daily spending limit" 429, or a mid-task death that must not be
  // mistaken for a finished turn — that never surface as a thrown error.
  onError?: (info: StreamError) => void;
  // Fires for each stream finish/finish-step that carries a finishReason. Lets
  // the agent loop tell a deliberate completion (`stop`) apart from a truncated
  // or empty step that emitted no finish — the latter, when it also produced no
  // text, is the "stops mid-task" bug (tools ran, synthesis step came back empty)
  // and must fall back instead of ending the turn silently.
  onFinish?: (finishReason: string) => void;
  /** Each finished step's provider-reported usage. */
  onStepUsage?: (usage: {
    inputTokens?: number;
    outputTokens?: number;
  }) => void;
  stream: AsyncIterable<TextStreamPart<ToolSet>>;
}): AsyncGenerator<string | StreamChunk> {
  const toolInputs = new Map<string, unknown>();
  // Weak models sometimes hallucinate a tool call to a non-existent tool (e.g.
  // a mangled name like " analemma"). The harness answers with a "Tool X not
  // found" tool-result and the model recovers on the next step — but we must not
  // surface that phantom call/result as a visible activity task. Track their ids
  // so the matching tool-result/tool-error is dropped too.
  const phantomToolCallIds = new Set<string>();
  // Which stretch of reasoning is open and what it has collected. The two rules
  // it enforces — a card id per BLOCK, and every block closed — are in
  // reasoning-tracker.ts, where they have tests.
  const reasoningTracker = createReasoningTracker();
  const cards = budget ?? createCardBudget();
  // Tool-call markup the model wrote into its TEXT instead of its tool_calls
  // field. Never part of a reply (see tool-markup.ts).
  const toolMarkup = createToolMarkupFilter();
  let droppedMarkup = '';
  // "no tools loaded" — dropped only where the CALLER says a complaint about
  // tools cannot be a legitimate answer (the prose-only recovery calls). It is
  // NOT inferred from an empty toolset any more: every model call now launches
  // WITH tools (owner's call 2026-08-22), so there is no empty toolset left to
  // infer it from. See tool-complaints.ts.
  const toolComplaints = dropToolComplaints
    ? createToolComplaintFilter()
    : undefined;
  let droppedComplaints = '';
  let skipped = false;
  let droppedTextDeltas = 0;
  // Reasoning that arrived inline in the TEXT stream (see inline-reasoning.ts),
  // rather than in the provider's reasoning channel. Handed to onReasoning at
  // the end of the stream so the next turn still gets it, exactly like a
  // properly-separated reasoning block.
  const inlineReasoning = createInlineReasoningSplitter();
  let inlineReasoningText = '';
  // What this attempt emitted, so the caller can log why a turn ended the way it
  // did (silent completion vs. provider death mid-task) without a transcript.
  const tally: StreamTally = {
    errors: [],
    finishReasons: [],
    leakedToolMarkup: false,
    reasoningParts: 0,
    textChars: 0,
    toolCalls: 0,
    toolResults: 0,
    unfinishedToolCalls: 0,
  };
  const openToolCalls = new Set<string>();
  const timer = createStreamTimer();

  /**
   * Render a finished block: attach the thinking to its card and keep the text
   * for the next turn.
   *
   * EVERY exit path has to run this for whatever is still open. A block left open
   * is a task card stuck on `in_progress`, and a plan message stopped with a
   * non-terminal task renders that row as broken once it collapses — plus the
   * thinking it held never reaches `onReasoning`, so the next turn loses it.
   */
  function* renderClosed(
    closed: ClosedReasoning | undefined
  ): Generator<string | StreamChunk> {
    if (!closed) {
      return;
    }
    if (closed.text) {
      onReasoning?.(closed.text);
    }
    cards.finish(closed.id);
    if (!cards.isVisible(closed.id)) {
      return;
    }
    yield {
      id: closed.id,
      output: closed.text
        ? clamp(closed.text, REASONING_OUTPUT_MAX_LENGTH)
        : undefined,
      status: 'complete',
      title: 'Thinking',
      type: 'task_update',
    };
  }

  /** Close every block still open, so no card is left spinning. */
  function* closeAllReasoning(): Generator<string | StreamChunk> {
    for (const closed of reasoningTracker.closeAll()) {
      yield* renderClosed(closed);
    }
  }

  /** Run one split of text through the reply filters and send what survives. */
  async function* sendText(
    split: SplitResult
  ): AsyncGenerator<string | StreamChunk> {
    if (split.reasoning) {
      inlineReasoningText += split.reasoning;
    }
    // …and a model whose tool calls failed to be parsed writes its own call
    // markup here instead. That is never a reply (tool-markup.ts).
    const clean = toolMarkup.push(split.text);
    droppedMarkup += clean.dropped;
    let { text } = clean;
    // …and on a NO-TOOLS call, a model told to just finish the prose sometimes
    // narrates the missing toolset instead ("no tools loaded").
    if (toolComplaints) {
      const kept = toolComplaints.push(text);
      droppedComplaints += kept.dropped;
      ({ text } = kept);
    }
    // A skipped turn intentionally produces no reply, and some providers emit
    // placeholder garbage (e.g. "(Empty response: ...)") in this slot when the
    // model returned only a thinking block — never forward either.
    if (text && !skipped && !isPlaceholderText(text)) {
      tally.textChars += text.length;
      await onTextDelta?.(text);
      if (emitText) {
        yield text;
      }
    } else if (text) {
      droppedTextDeltas += 1;
    }
  }

  try {
    for await (const part of stream) {
      timer.observe(part);
      if (LOG_FULLSTREAM) {
        logger.info(
          {
            ...context,
            part: fullStreamSnippet(
              part as { type: string } & Record<string, unknown>
            ),
          },
          '[stream] fullStream part'
        );
      }
      if (part.type === 'finish-step') {
        onStepUsage?.(part.usage);
        // A step's held text is judged when the step ends (inline-reasoning.ts).
        yield* sendText(inlineReasoning.endStep());
      }
      if (part.type === 'finish-step' || part.type === 'finish') {
        const reason = (part as { finishReason?: string }).finishReason;
        if (reason) {
          tally.finishReasons.push(reason);
          onFinish?.(reason);
        }
      }
      if (part.type === 'error') {
        const { error } = part as { error?: unknown };
        const message = clamp(deepErrorText(error), ERROR_LOG_MAX_LENGTH) ?? '';
        const status = errorStatus(error);
        tally.errors.push(message);
        logger.error(
          { ...context, err: message, status },
          '[stream] provider error mid-stream'
        );
        onError?.({ error, message, status });
      }
      switch (part.type) {
        case 'text-delta': {
          // Some upstreams don't separate reasoning into its own channel: the
          // model wraps it in `<think>…</think>` and it arrives here, as content.
          // Route it to the thinking record instead of the reply — a public
          // thread once got several messages of raw deliberation before the
          // answer. See inline-reasoning.ts.
          yield* sendText(inlineReasoning.push(part.text ?? ''));
          break;
        }
        case 'reasoning-start': {
          tally.reasoningParts += 1;
          // Opening under an id that is STILL open (the provider reuses
          // "reasoning-0" for everything) hands back the block that was there;
          // close it, or its card spins forever and its thinking is lost.
          const { id, orphaned } = reasoningTracker.open(part.id);
          yield* renderClosed(orphaned);
          // Text is collected for EVERY reasoning block, including one whose plan
          // card is hidden (the visible-task budget is a UI limit; a thought kyto
          // had is still a thought it should remember next turn — see onReasoning).
          if (!cards.show({ id, kind: 'reasoning', title: 'Thinking' })) {
            yield cards.overflow('reasoning');
            break;
          }
          yield {
            id,
            status: 'in_progress',
            title: 'Thinking',
            type: 'task_update',
          };
          break;
        }
        case 'reasoning-delta': {
          reasoningTracker.delta(part.id, part.text);
          inlineReasoning.noteReasoning(part.text);
          break;
        }
        case 'reasoning-end': {
          yield* renderClosed(reasoningTracker.close(part.id));
          break;
        }
        case 'tool-input-start': {
          // Text held this step ends where its tool calls begin; settle it now so
          // it lands before the tool card, not after.
          yield* sendText(inlineReasoning.endStep());
          onToolInputStart?.();
          break;
        }
        case 'tool-call': {
          // Drop hallucinated calls to tools we never registered: hide them from
          // the UI entirely (the model still gets the harness's not-found result
          // and recovers on the next step).
          if (knownTools && !knownTools.has(part.toolName.trim())) {
            phantomToolCallIds.add(part.toolCallId);
            logger.warn(
              { input: part.input, toolName: part.toolName },
              '[tool] ignored hallucinated tool call'
            );
            break;
          }
          toolInputs.set(part.toolCallId, part.input);
          tally.toolCalls += 1;
          openToolCalls.add(part.toolCallId);
          onToolActivity?.(part.toolName);
          logger.info(
            {
              input: secret ? undefined : part.input,
              toolCallId: part.toolCallId,
              toolName: part.toolName,
            },
            '[tool] called'
          );
          const rendered = renderTask({
            input: part.input,
            phase: 'request',
            toolName: part.toolName,
          });
          if (
            !cards.show({
              id: part.toolCallId,
              kind: 'tool',
              title: rendered.title,
            })
          ) {
            yield cards.overflow('tool');
            break;
          }
          yield {
            details: rendered.details,
            id: part.toolCallId,
            status: 'in_progress',
            title: rendered.title,
            type: 'task_update',
          };
          break;
        }
        case 'tool-result': {
          if (phantomToolCallIds.has(part.toolCallId)) {
            phantomToolCallIds.delete(part.toolCallId);
            break;
          }
          tally.toolResults += 1;
          openToolCalls.delete(part.toolCallId);
          // Kept as a literal, not @repo/ai's SKIP_TOOL_NAME: importing that pulls
          // the provider/env chain into this module and takes its tests with it.
          if (part.toolName === 'skip') {
            // A skip the tool REFUSED (a direct human mention, #145) is not a
            // real skip: leave `skipped` false and surface the result so the
            // attempt's "ran a tool but wrote nothing" nudge makes it reply.
            const refused =
              (part.output as { skipped?: boolean } | undefined)?.skipped ===
              false;
            if (refused) {
              onToolResult?.({
                input: toolInputs.get(part.toolCallId),
                output: part.output,
                toolName: part.toolName,
              });
            } else {
              skipped = true;
              onSkip?.();
            }
          } else {
            onToolResult?.({
              input: toolInputs.get(part.toolCallId),
              output: part.output,
              toolName: part.toolName,
            });
          }
          const input = toolInputs.get(part.toolCallId);
          logger.info(
            {
              input: secret ? undefined : input,
              output: secret ? undefined : part.output,
              toolCallId: part.toolCallId,
              toolName: part.toolName,
            },
            '[tool] completed'
          );
          const rendered = renderTask({
            input,
            output: part.output,
            phase: 'response',
            toolName: part.toolName,
          });
          toolInputs.delete(part.toolCallId);
          cards.finish(part.toolCallId);
          if (!cards.isVisible(part.toolCallId)) {
            break;
          }
          yield {
            id: part.toolCallId,
            output: rendered.output,
            status: 'complete',
            title: rendered.title,
            type: 'task_update',
          };
          break;
        }
        case 'tool-error': {
          if (phantomToolCallIds.has(part.toolCallId)) {
            phantomToolCallIds.delete(part.toolCallId);
            break;
          }
          openToolCalls.delete(part.toolCallId);
          const input = toolInputs.get(part.toolCallId);
          logger.warn(
            {
              error: part.error,
              input,
              toolCallId: part.toolCallId,
              toolName: part.toolName,
            },
            '[tool] failed'
          );
          const rendered = renderTask({
            input,
            output: part.error,
            phase: 'error',
            toolName: part.toolName,
          });
          toolInputs.delete(part.toolCallId);
          cards.finish(part.toolCallId);
          if (!cards.isVisible(part.toolCallId)) {
            break;
          }
          yield {
            id: part.toolCallId,
            output: rendered.output,
            status: 'error',
            title: rendered.title,
            type: 'task_update',
          };
          break;
        }
        default:
          break;
      }
    }
  } catch (error) {
    // The stream died or was aborted mid-thought. Finish the open cards on the
    // way out — the plan message is already in Slack, so a row left spinning
    // stays visible after the failure — then let the caller route the error.
    // A tool card left in_progress is what Slack draws as "Something went
    // wrong" once the stream stops, which is all a `!stop` showed.
    yield* closeAllReasoning();
    for (const chunk of cards.endMessage()) {
      yield chunk;
    }
    throw error;
  }
  // A provider that ended without its own `reasoning-end` (or a step whose
  // flush never ran) leaves the last block open on the SUCCESS path too.
  yield* closeAllReasoning();
  // Release anything the splitter was still holding. An unterminated `<think>`
  // ends up here as reasoning, which is the safe classification: the model was
  // cut off mid-thought and that is not an answer.
  {
    const rest = inlineReasoning.flush();
    inlineReasoningText += rest.reasoning;
    // rest.text is the tail the splitter held back in case it became a tag — a
    // reply ending "I love you <3" or "a < b" lost it when this was ignored.
    const held = toolMarkup.push(rest.text);
    const clean = toolMarkup.flush();
    droppedMarkup += held.dropped + clean.dropped;
    let text = `${held.text}${clean.text}`;
    // The complaint filter holds the tail after the last sentence boundary, so
    // its flush is what judges a reply whose final sentence WAS the complaint —
    // by far the commonest shape.
    if (toolComplaints) {
      const kept = toolComplaints.push(text);
      const tail = toolComplaints.flush();
      droppedComplaints += kept.dropped + tail.dropped;
      text = `${kept.text}${tail.text}`;
    }
    if (text && !skipped && !isPlaceholderText(text)) {
      tally.textChars += text.length;
      await onTextDelta?.(text);
      if (emitText) {
        yield text;
      }
    }
  }
  if (droppedComplaints.trim()) {
    // Worth a line, and worth keeping: this is the "no tools loaded" report the
    // owner has raised repeatedly. Silence here would make the drop the new
    // invisible bug — if this fires often, the recovery path that made the call
    // is the thing to fix.
    logger.warn(
      {
        ...context,
        complaint: clamp(droppedComplaints.trim(), MARKUP_LOG_MAX_LENGTH),
      },
      '[stream] model complained about having no tools on a no-tools call; kept it out of the reply'
    );
  }
  if (droppedMarkup) {
    // Worth a loud line: it means the provider failed to parse the model's tool
    // calls, so every call in that stretch was never executed and the model was
    // retrying into a void. The reply just lost the evidence, not the cause.
    logger.warn(
      {
        ...context,
        chars: droppedMarkup.length,
        markup: clamp(droppedMarkup, MARKUP_LOG_MAX_LENGTH),
      },
      '[stream] model wrote tool-call markup as text; kept it out of the reply'
    );
  }
  const inlineTrimmed = inlineReasoningText.trim();
  if (inlineTrimmed) {
    // Keep it for the next turn like any other reasoning block, and say so in
    // the journal — a model routing its thinking through the text channel is
    // worth noticing, not silently papering over.
    tally.reasoningParts += 1;
    onReasoning?.(inlineTrimmed);
    logger.warn(
      { ...context, chars: inlineTrimmed.length },
      '[stream] model emitted reasoning inline in its text; kept it out of the reply'
    );
  }
  // This is the last plan message of the attempt, so close it out here: any
  // card still mid-flight, then the final overflow rows.
  for (const chunk of cards.endMessage()) {
    yield chunk;
  }
  tally.timing = timer.summary();
  tally.leakedToolMarkup = toolMarkup.leaked;
  tally.unfinishedToolCalls = openToolCalls.size;
  logger.info(
    { ...context, ...tally, droppedTextDeltas },
    '[stream] attempt stream ended'
  );
  onTally?.(tally);
}

// Some upstream proxies, when a model returns only a thinking block with no
// text, substitute a placeholder string (e.g. a Python-repr "(Empty response:
// {...})") into the text slot. Never surface those to users.
const PLACEHOLDER_TEXT = /^\s*\(empty (?:response|completion):/iu;

function isPlaceholderText(text: string): boolean {
  return PLACEHOLDER_TEXT.test(text);
}
