import { test } from "node:test";
import assert from "node:assert/strict";
import { channelTools, followupTools, ownerTools, type ToolDeps } from "../../src/agent/tools.ts";
import { channel, makeCore } from "./helpers.ts";

test("trust controls channel transcripts and owner notes; owner can cancel channel follow-ups", async () => {
  const core = makeCore({ channels: [channel("full", "direct", "Full", { trust: "full" }), channel("standard", "direct", "Standard")] });
  const notes: { text: string; untrusted?: boolean }[] = [];
  const cancelled: string[] = [];
  const deps: ToolDeps = {
    core,
    ownerNote: async (text, opts) => { notes.push({ text, untrusted: opts?.untrusted }); },
    currentAsker: async () => undefined,
    followups: { schedule: async () => "scheduled", cancel: async (key, id) => { cancelled.push(`${key}:${id}`); return "cancelled"; } },
  };
  const context = (conversationKey: string) => ({ conversationKey, callId: "test" });
  try {
    const read = ownerTools(deps).find(t => t.name === "read_channel")!;
    assert.match(String(await read.execute({ channel: "full" }, context("owner"))), /trust="full"/);
    assert.match(String(await read.execute({ channel: "standard" }, context("owner"))), /untrusted="true"/);
    const notify = channelTools(deps).find(t => t.name === "notify_owner")!;
    await notify.execute({ text: "hello" }, context("ch:full"));
    await notify.execute({ text: "hello" }, context("ch:standard"));
    assert.deepEqual(notes.map(n => n.untrusted), [false, true]);
    assert.doesNotMatch(notes[0]!.text, /untrusted/);
    assert.match(notes[1]!.text, /untrusted/);
    const cancel = followupTools(deps).find(t => t.name === "cancel_followup")!;
    await cancel.execute({ id: "all", channel: "full" }, context("owner"));
    const denied = await cancel.execute({ id: "all", channel: "full" }, context("ch:standard"));
    assert.deepEqual(cancelled, ["ch:full:all"]);
    assert.match(JSON.stringify(denied), /owner conversation required/);
  } finally { core.cleanup(); }
});
