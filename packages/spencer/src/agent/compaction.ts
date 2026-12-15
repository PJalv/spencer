/**
 * Context size and summaries that fit the model.
 *
 * pi-durable's built-in compaction sends the whole summarized prefix to the model in one request. When that prefix is
 * larger than the model's context window (the conversation grew on a 1M-token model, then the owner switched to a
 * smaller one), pi-ai clamps the output to about one token and the summary ends with `length`: "Summarization hit the
 * token limit". `rollingSummary()` summarizes such a prefix in chunks that each fit, folding each chunk into the summary
 * so far. Only pi-ai is imported here; `runtime.ts` wires it into pi-durable's `beforeCompact` hook.
 */
import type { Api, AssistantMessage, Message, Model, Models, Usage } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateMessageTokens, estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";

/** Most output tokens a summary request asks for (pi-durable's built-in asks for 80% of the 16384 reserve). */
export const SUMMARY_OUTPUT_TOKENS = 16_384;
/** Room for reasoning on top of the summary (the "low" thinking budget). */
const THINKING_SLACK = 2048;

/** Output tokens a summary with `model` asks for: at most 16384, its output limit, and an eighth of its window. */
export function summaryOutputTokens(model: Pick<Model<Api>, "contextWindow" | "maxTokens">): number {
  let out = SUMMARY_OUTPUT_TOKENS;
  if (model.maxTokens > 0) out = Math.min(out, model.maxTokens);
  if (model.contextWindow > 0) out = Math.min(out, Math.floor(model.contextWindow / 8));
  return Math.max(1024, out);
}
/** Longest tool result text one serialized transcript keeps (as pi-durable's built-in summarizer). */
const TOOL_RESULT_MAX_CHARS = 2000;
/** pi-ai's input safety margin (`clampMaxTokensToContext`): the larger of 4096 tokens and 15% of the input. */
const CONTEXT_SAFETY_TOKENS = 4096;
const CONTEXT_SAFETY_RATIO = 0.15;
const MIN_OUTPUT_WITH_RATIO_MARGIN = 32_768;
/** Output the built-in summarizer must have left before Spencer lets it run (its 13107 plus a thinking budget). */
export const BUILTIN_MIN_OUTPUT = MIN_OUTPUT_WITH_RATIO_MARGIN;

export const SUMMARY_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const SUMMARY_FORMAT = `Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const FIRST_PROMPT = `The messages above are the first part of a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work. If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.`;

const NEXT_PROMPT = `<summary_so_far> summarizes the earlier part of the conversation; the messages in <conversation> come right after it. Create one updated structured context checkpoint summary that another LLM will use to continue the work: keep the information of the summary so far, and fold the newer messages into it. When they conflict, the newer messages win.`;

/** Output room pi-ai leaves for `input` estimated tokens in a `contextWindow` (see its `clampMaxTokensToContext`). */
export function outputRoom(contextWindow: number, input: number): number {
  if (contextWindow <= 0) return Number.POSITIVE_INFINITY;
  let room = contextWindow - input - Math.max(CONTEXT_SAFETY_TOKENS, Math.ceil(input * CONTEXT_SAFETY_RATIO));
  if (room < MIN_OUTPUT_WITH_RATIO_MARGIN) room = Math.min(MIN_OUTPUT_WITH_RATIO_MARGIN, contextWindow - input - CONTEXT_SAFETY_TOKENS);
  return room;
}

/** The largest estimated input that still leaves `output` tokens of room in `contextWindow` (0 when none does). */
export function maxInputFor(contextWindow: number, output: number): number {
  if (contextWindow <= 0) return Number.MAX_SAFE_INTEGER;
  let lo = 0;
  let hi = contextWindow;
  if (outputRoom(contextWindow, 0) < output) return 0;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (outputRoom(contextWindow, mid) >= output) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Messages as plain transcript parts, one per message, so the summarizer reads a transcript instead of continuing it.
 * System messages and thinking are left out, and tool results are cut to 2000 characters, as in pi-durable's built-in.
 */
export function transcriptParts(messages: readonly Message[]): string[] {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      const text = contentText(message.content);
      if (text) parts.push(`[User]: ${text}`);
    } else if (message.role === "assistant") {
      const text = message.content.flatMap((c) => (c.type === "text" ? [c.text] : []));
      const calls = message.content.flatMap((c) =>
        c.type === "toolCall"
          ? [`${c.name}(${Object.entries(c.arguments ?? {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")})`]
          : [],
      );
      const lines = [
        ...(text.length ? [`[Assistant]: ${text.join("\n")}`] : []),
        ...(calls.length ? [`[Assistant tool calls]: ${calls.join("; ")}`] : []),
      ];
      if (lines.length) parts.push(lines.join("\n\n"));
    } else if (message.role === "toolResult") {
      const text = contentText(message.content);
      if (text) parts.push(`[Tool result]: ${clip(text, TOOL_RESULT_MAX_CHARS)}`);
    }
  }
  return parts;
}

/** Group `parts` in order into chunks of at most `budget` estimated tokens; a part larger than that is cut in the middle. */
export function chunkParts(parts: readonly string[], budget: number): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const raw of parts) {
    const part = estimateTextTokens(raw) > budget ? cutMiddle(raw, budget) : raw;
    const tokens = estimateTextTokens(part) + 1;
    if (current.length && size + tokens > budget) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(part);
    size += tokens;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

export interface SummaryPlan {
  /** Estimated tokens of the whole serialized prefix. */
  inputTokens: number;
  /** True when one request (the built-in summarizer) has room for its summary. */
  fits: boolean;
  /** Estimated input tokens one chunk may hold. */
  chunkBudget: number;
  /** Output tokens each summary request asks for. */
  outputTokens: number;
}

/** Whether the built-in summarizer can summarize `parts` with `model` in one request, and how big chunks may be if not. */
export function planSummary(model: Pick<Model<Api>, "contextWindow" | "maxTokens">, parts: readonly string[], instructions?: string): SummaryPlan {
  const promptTokens = estimateTextTokens(SUMMARY_SYSTEM_PROMPT + FIRST_PROMPT + SUMMARY_FORMAT + (instructions ?? "")) + 64;
  const inputTokens = parts.reduce((n, p) => n + estimateTextTokens(p) + 1, 0) + promptTokens;
  const fits = outputRoom(model.contextWindow, inputTokens) >= BUILTIN_MIN_OUTPUT;
  // A chunk shares its request with the prompt and the summary so far (at most one summary's output).
  const outputTokens = summaryOutputTokens(model);
  const usable = maxInputFor(model.contextWindow, outputTokens + THINKING_SLACK) - promptTokens - outputTokens;
  return { inputTokens, fits, chunkBudget: Math.max(0, Math.floor(usable * 0.9)), outputTokens };
}

export interface RollingSummaryOptions {
  models: Pick<Models, "completeSimple">;
  model: Model<Api>;
  chunks: readonly (readonly string[])[];
  /** Output tokens each request asks for (default `summaryOutputTokens(model)`). */
  outputTokens?: number;
  instructions?: string;
  signal?: AbortSignal;
  /** Durable memo of chunk summaries, so a restart resumes where it stopped. */
  memo?: (index: number, summary: string | undefined) => Promise<string | undefined>;
  onProgress?: (done: number, total: number) => void;
  /** Retries of a retryable error per chunk (default 2). */
  retries?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Summarize `chunks` in order, folding each into the summary so far. Throws with a clear message when a chunk fails. */
export async function rollingSummary(opts: RollingSummaryOptions): Promise<string> {
  const total = opts.chunks.length;
  const retries = opts.retries ?? 2;
  const sleep = opts.sleep ?? defaultSleep;
  let summary: string | undefined;
  opts.onProgress?.(0, total);
  for (let i = 0; i < total; i++) {
    const memoed = await opts.memo?.(i, undefined);
    if (memoed !== undefined) {
      summary = memoed;
      opts.onProgress?.(i + 1, total);
      continue;
    }
    const text = chunkPrompt(opts.chunks[i]!, summary, opts.instructions);
    let message: AssistantMessage | undefined;
    for (let attempt = 0; ; attempt++) {
      opts.signal?.throwIfAborted();
      message = await opts.models.completeSimple(
        opts.model,
        {
          systemPrompt: SUMMARY_SYSTEM_PROMPT,
          messages: [{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }],
        },
        {
          maxTokens: opts.outputTokens ?? summaryOutputTokens(opts.model),
          cacheRetention: "none",
          ...(opts.signal ? { signal: opts.signal } : {}),
          // Low effort: the summary needs the output budget more than long reasoning.
          ...(opts.model.reasoning ? { reasoning: "low" as const } : {}),
        },
      );
      opts.signal?.throwIfAborted();
      if (message.stopReason !== "error" || attempt >= retries || !retryable(message.errorMessage)) break;
      await sleep(2000 * 2 ** attempt, opts.signal);
    }
    const next = summaryOf(message);
    if (next === undefined) throw new Error(`summarizing part ${i + 1} of ${total} failed: ${failureOf(message)}`);
    summary = next;
    await opts.memo?.(i, summary);
    opts.onProgress?.(i + 1, total);
  }
  if (summary === undefined) throw new Error("nothing to summarize");
  return summary;
}

function chunkPrompt(parts: readonly string[], summary: string | undefined, instructions: string | undefined): string {
  const focus = instructions ? `\n\nAdditional focus: ${instructions}` : "";
  const conversation = `<conversation>\n${parts.join("\n\n")}\n</conversation>`;
  if (summary === undefined) return `${conversation}\n\n${FIRST_PROMPT}\n\n${SUMMARY_FORMAT}${focus}`;
  return `<summary_so_far>\n${summary}\n</summary_so_far>\n\n${conversation}\n\n${NEXT_PROMPT}\n\n${SUMMARY_FORMAT}${focus}`;
}

function summaryOf(message: AssistantMessage): string | undefined {
  if (message.stopReason !== "stop" || message.content.some((c) => c.type === "toolCall")) return undefined;
  const text = message.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n").trim();
  return text || undefined;
}

function failureOf(message: AssistantMessage): string {
  if (message.stopReason === "error" || message.stopReason === "aborted") return message.errorMessage ?? message.stopReason;
  if (message.stopReason === "length") return "the model hit its output limit";
  if (message.content.some((c) => c.type === "toolCall")) return "the model tried to call a tool";
  return "the model returned no text";
}

function retryable(error: string | undefined): boolean {
  return !!error && /\b(408|409|429|500|502|503|504|529)\b|overloaded|rate.?limit|timeout|timed out|ECONNRESET|socket hang up|network/i.test(error);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason)), { once: true });
  });
}

/** The parts of pi-durable's `ContextView` that `viewTokens()` reads. */
export interface ContextViewLike {
  readonly head: { readonly id: number } | undefined;
  readonly entries: readonly { readonly id: number }[];
  readonly contributions: readonly (readonly Message[])[];
  readonly messages: readonly Message[];
}

/**
 * Estimated tokens of the next request over `view`, as pi-durable's threshold check counts them: the usage of the newest
 * assistant appended after the head marker (the compaction summary, whose request included it), plus estimates of the
 * messages after it; without one, estimates of every message.
 */
export function viewTokens(view: ContextViewLike): number {
  let measured: AssistantMessage | undefined;
  const after = view.head?.id ?? Number.NEGATIVE_INFINITY;
  for (let i = view.entries.length - 1; i >= 0 && measured === undefined; i--) {
    if (view.entries[i]!.id <= after) continue;
    measured = view.contributions[i]!.findLast(
      (m): m is AssistantMessage => m.role === "assistant" && calculateContextTokens(m.usage as Usage) > 0,
    );
  }
  const from = measured === undefined ? 0 : view.messages.lastIndexOf(measured) + 1;
  let tokens = measured === undefined ? 0 : calculateContextTokens(measured.usage);
  for (const m of view.messages.slice(from)) tokens += estimateMessageTokens(m);
  return tokens;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((b) => (b && typeof b === "object" && b.type === "text" && typeof b.text === "string" ? [b.text] : [])).join("\n");
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n\n[... ${text.length - max} more characters truncated]`;
}

/** Keep the start and end of `text` within about `budget` tokens. */
function cutMiddle(text: string, budget: number): string {
  const keep = Math.max(200, budget * 4 - 200);
  const half = Math.floor(keep / 2);
  return `${text.slice(0, half)}\n\n[... ${text.length - keep} characters cut to fit the summary request ...]\n\n${text.slice(-half)}`;
}
