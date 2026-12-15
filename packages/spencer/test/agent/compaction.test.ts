import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFauxCore,
  createModels,
  createProvider,
  fauxAssistantMessage,
  getCurrentSystemPrompt,
  type AssistantMessage,
  type Message,
  type Model,
  type Api,
} from "@earendil-works/pi-ai";
import { estimateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  SUMMARY_SYSTEM_PROMPT,
  chunkParts,
  maxInputFor,
  outputRoom,
  planSummary,
  rollingSummary,
  transcriptParts,
  viewTokens,
} from "../../src/agent/compaction.ts";
import { PiRuntime, OWNER_KEY } from "../../src/agent/runtime.ts";
import type { OwnerRunState } from "../../src/contracts.ts";

const model = (contextWindow: number, maxTokens = 16_384) => ({ id: "m", provider: "p", contextWindow, maxTokens, reasoning: false }) as unknown as Model<Api>;

function reply(text: string, stopReason: AssistantMessage["stopReason"] = "stop", errorMessage?: string): AssistantMessage {
  return { ...fauxAssistantMessage(text, { stopReason, ...(errorMessage ? { errorMessage } : {}) }), provider: "p", model: "m" } as AssistantMessage;
}

test("compaction: output room follows pi-ai's clamp, and maxInputFor inverts it", () => {
  // A 1M window has room for a 700k-token prompt; a 128k window has none.
  assert.ok(outputRoom(1_000_000, 700_000) > 32_768);
  assert.ok(outputRoom(128_000, 700_000) < 0);
  for (const window of [32_000, 128_000, 200_000, 1_000_000]) {
    const max = maxInputFor(window, 18_432);
    assert.ok(outputRoom(window, max) >= 18_432, `room at the max input for ${window}`);
    assert.ok(outputRoom(window, max + 1) < 18_432, `no room past the max input for ${window}`);
  }
  assert.equal(maxInputFor(8_000, 18_432), 0);
});

test("compaction: planSummary lets the built-in run when the prefix fits and chunks it when not", () => {
  const parts = Array.from({ length: 400 }, (_, i) => `[User]: message ${i} ${"x".repeat(4000)}`); // ~400k tokens
  assert.equal(planSummary(model(1_000_000), parts).fits, true);
  const small = planSummary(model(128_000), parts);
  assert.equal(small.fits, false);
  assert.ok(small.chunkBudget > 50_000 && small.chunkBudget < 128_000, `chunk budget ${small.chunkBudget}`);
  assert.equal(small.outputTokens, 16_000);
  // A small window still gets usable chunks: its summaries are smaller.
  const tiny = planSummary(model(40_000, 8192), parts);
  assert.equal(tiny.outputTokens, 5000);
  assert.ok(tiny.chunkBudget > 15_000, `small-window chunk budget ${tiny.chunkBudget}`);
  const chunks = chunkParts(parts, small.chunkBudget);
  assert.ok(chunks.length >= 4, `${chunks.length} chunks`);
  assert.deepEqual(chunks.flat(), parts, "chunks keep every part in order");
  // A single part larger than a chunk is cut in the middle, never dropped.
  const [only] = chunkParts(["A".repeat(50_000) + "Z".repeat(50_000)], 5000);
  assert.equal(only!.length, 1);
  assert.ok(only![0]!.startsWith("AAAA") && only![0]!.endsWith("ZZZZ") && only![0]!.length < 22_000);
});

test("compaction: transcriptParts skips system messages and thinking, and cuts tool results", () => {
  const messages = [
    { role: "system", content: "sys", timestamp: 0 },
    { role: "user", content: "hello", timestamp: 0 },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "secret" },
        { type: "text", text: "hi" },
        { type: "toolCall", id: "c1", name: "read", arguments: { path: "/x" } },
      ],
      stopReason: "toolUse",
      timestamp: 0,
    },
    { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "y".repeat(5000) }], isError: false, timestamp: 0 },
  ] as unknown as Message[];
  const parts = transcriptParts(messages);
  assert.equal(parts.length, 3);
  assert.equal(parts[0], "[User]: hello");
  assert.equal(parts[1], '[Assistant]: hi\n\n[Assistant tool calls]: read(path="/x")');
  assert.ok(parts[2]!.startsWith("[Tool result]: yyy") && parts[2]!.includes("3000 more characters truncated"));
  assert.ok(!parts.join("").includes("secret"));
});

test("compaction: rollingSummary folds each chunk into the summary so far, retries, and resumes from its memo", async () => {
  const prompts: string[] = [];
  let failOnce = true;
  const models = {
    async completeSimple(_m: Model<Api>, context: { systemPrompt?: string; messages: Message[] }) {
      assert.equal(context.systemPrompt, SUMMARY_SYSTEM_PROMPT);
      const text = (context.messages[0]!.content as { text: string }[])[0]!.text;
      prompts.push(text);
      if (failOnce && prompts.length === 2) {
        failOnce = false;
        return reply("", "error", "503 overloaded");
      }
      const parts = [...text.matchAll(/\[User\]: (\w+)/g)].map((m) => m[1]);
      const prior = /<summary_so_far>\n(.*)\n<\/summary_so_far>/s.exec(text)?.[1];
      return reply([prior, ...parts].filter(Boolean).join(","));
    },
  };
  const memo = new Map<number, string>();
  const progress: string[] = [];
  const summary = await rollingSummary({
    models: models as never,
    model: model(10_000),
    chunks: [["[User]: a", "[User]: b"], ["[User]: c"], ["[User]: d"]],
    memo: async (i, v) => (v === undefined ? memo.get(i) : (memo.set(i, v), v)),
    onProgress: (done, total) => progress.push(`${done}/${total}`),
    sleep: async () => {},
  });
  assert.equal(summary, "a,b,c,d");
  assert.equal(prompts.length, 4, "three chunks plus one retry");
  assert.ok(!prompts[0]!.includes("<summary_so_far>"));
  assert.ok(prompts[2]!.includes("<summary_so_far>\na,b\n</summary_so_far>"));
  assert.deepEqual(progress, ["0/3", "1/3", "2/3", "3/3"]);

  // A second run with the same memo asks the model nothing.
  prompts.length = 0;
  assert.equal(
    await rollingSummary({ models: models as never, model: model(10_000), chunks: [["[User]: a", "[User]: b"], ["[User]: c"], ["[User]: d"]], memo: async (i, v) => (v === undefined ? memo.get(i) : v) }),
    "a,b,c,d",
  );
  assert.equal(prompts.length, 0);

  // A chunk that ends with `length` fails with a message that says which part and why.
  await assert.rejects(
    rollingSummary({ models: { completeSimple: async () => reply("partial", "length") } as never, model: model(10_000), chunks: [["x"], ["y"]] }),
    /summarizing part 1 of 2 failed: the model hit its output limit/,
  );
});

test("compaction: viewTokens counts the newest measured request after the summary, plus what came after", () => {
  const usage = (input: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input });
  const old = { role: "assistant", content: [{ type: "text", text: "old" }], usage: usage(90_000), timestamp: 0 } as unknown as Message;
  const fresh = { role: "assistant", content: [{ type: "text", text: "new" }], usage: usage(5_000), timestamp: 0 } as unknown as Message;
  const user = { role: "user", content: "x".repeat(400), timestamp: 0 } as Message;
  // Head marker (id 10) keeps entry 8 (the old answer): its usage predates the summary and must not count.
  const view = { head: { id: 10 }, entries: [{ id: 10 }, { id: 8 }, { id: 11 }], contributions: [[user], [old], [user]], messages: [user, old, user] };
  const estimated = viewTokens(view);
  assert.ok(estimated < 1000, `estimates only (${estimated})`);
  const after = { ...view, entries: [...view.entries, { id: 12 }, { id: 13 }], contributions: [...view.contributions, [fresh], [user]], messages: [...view.messages, fresh, user] };
  assert.equal(viewTokens(after), 5_000 + estimateMessageTokens(user));
});

// ------------------------------------------------------------------ runtime: a history larger than the model's window

const WINDOW = 40_000;
const SUMMARY_PROMPT = /context summarization assistant/;

/** A fake model with a small window that, like a real provider behind pi-ai's clamp, has no output room for a too-large prompt. */
function smallWindowModels(log: { summaryInputs: number[]; lengthStops: number }) {
  const core = createFauxCore({ provider: "small", models: [{ id: "small", name: "Small window", contextWindow: WINDOW, maxTokens: 8192 }] });
  const brain = (context: { messages: readonly Message[] }) => {
    const input = estimateContextTokens(context.messages as Message[]).tokens;
    const summary = SUMMARY_PROMPT.test(getCurrentSystemPrompt(context.messages as Message[]) ?? "");
    if (outputRoom(WINDOW, input) < 256) {
      log.lengthStops++;
      return fauxAssistantMessage("", { stopReason: "length" });
    }
    if (summary) {
      log.summaryInputs.push(input);
      return fauxAssistantMessage(`## Goal\nsummary of ${input} tokens`);
    }
    const last = context.messages.at(-1);
    return fauxAssistantMessage(`ok: ${typeof last?.content === "string" ? last.content.slice(0, 20) : "…"}`);
  };
  const provider = createProvider({
    id: "small",
    name: "Small",
    auth: { apiKey: { name: "Small", resolve: async () => ({ auth: {} }) } },
    models: core.models,
    api: {
      stream: (m, c, o) => (core.appendResponses([brain as never]), core.stream(m, c, o)),
      streamSimple: (m, c, o) => (core.appendResponses([brain as never]), core.streamSimple(m, c, o)),
    },
  });
  const models = createModels();
  models.setProvider(provider);
  return models;
}

test("runtime: a history larger than the model's window is summarized in parts, and the owner sees context and progress", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spencer-compact-"));
  const db = new DatabaseSync(join(dir, "core.db"));
  const log = { summaryInputs: [] as number[], lengthStops: 0 };
  const models = smallWindowModels(log);
  const rt = new PiRuntime({ file: join(dir, "pi.sqlite"), db, models: () => models, model: () => ({ provider: "small", modelId: "small" }), log: (m) => process.env.DEBUG_COMPACT && console.log(m) });
  await rt.open();
  const states: OwnerRunState[] = [];
  const stop = await rt.watch(OWNER_KEY, { onState: (s) => states.push(s) });
  try {
    await rt.configure(OWNER_KEY, { tools: [], instructions: "You are a test." });
    // About 150k tokens of history, written as notes: far more than the 40k window. The notes go into model context.
    for (let i = 0; i < 60; i++) {
      await rt.appendNote(OWNER_KEY, { kind: "spencer.note", data: { text: `n${i}` }, modelText: `note ${i}: ${"word ".repeat(2000)}`, requestId: `n-${i}` });
    }
    const sid = await rt.submitInput(OWNER_KEY, { content: "hello after a long history", requestId: "q-1" });
    const answer = await rt.waitAnswer(sid);
    assert.deepEqual(answer, { status: "done", text: "ok: hello after a long h" });
    assert.ok(log.summaryInputs.length >= 4, `summarized in ${log.summaryInputs.length} parts`);
    for (const input of log.summaryInputs) assert.ok(outputRoom(WINDOW, input) >= WINDOW / 8, `a summary request of ${input} tokens has room`);
    assert.equal(log.lengthStops, 0, "no request ran out of room");

    const items = await rt.transcript(OWNER_KEY, 200);
    assert.ok(items.some((i) => i.kind === "compaction" && /summarized/.test(i.text)), "the transcript shows the compaction");
    assert.ok(states.some((s) => s.compaction?.active && (s.compaction.parts?.total ?? 0) >= 4), "progress in parts was reported");
    // The measured context is back under the window after the summary.
    for (let i = 0; i < 50 && !(rt.runState(OWNER_KEY).context && !rt.runState(OWNER_KEY).compaction); i++) await new Promise((r) => setTimeout(r, 20));
    const final = rt.runState(OWNER_KEY);
    assert.equal(final.context?.window, WINDOW);
    assert.equal(final.context?.compactAt, WINDOW - 16_384);
    assert.equal(final.context?.model, "small/small");
    assert.ok((final.context?.tokens ?? Infinity) < WINDOW, `context ${final.context?.tokens} fits`);
    assert.equal(final.compaction, undefined, "no failure left behind");
  } finally {
    await stop();
    await rt.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
