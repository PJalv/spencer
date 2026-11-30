import { test } from "node:test";
import assert from "node:assert/strict";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { SpencerAgent } from "../../src/agent/agent.ts";
import { makeCore } from "./helpers.ts";

test("owner reset rotates the conversation and preserves bio", async () => {
  const core = makeCore();
  const agent = new SpencerAgent(core, { log: () => {} });
  try {
    await agent.start();
    await core.setBio("Keep this bio");
    assert.equal(await agent.agentRuntime!.ensureConversation("owner"), String(ROOT_CONVERSATION_ID));
    await agent.ownerSend("before reset");
    await agent.idle();
    assert.ok((await agent.ownerTranscript(100)).length);
    const insert = core.db.prepare("INSERT INTO agent_followups (id, conv, note, due_at, depth, state, created_at, updated_at) VALUES (?, 'owner', 'reminder', ?, 0, 'pending', ?, ?)");
    insert.run("keep", Date.now() + 1000000, Date.now(), Date.now());
    await agent.resetOwnerContext({ cancelFollowups: false });
    assert.equal(core.db.prepare("SELECT state FROM agent_followups WHERE id = 'keep'").get()?.state, "pending");
    await agent.resetOwnerContext();
    assert.equal(core.db.prepare("SELECT state FROM agent_followups WHERE id = 'keep'").get()?.state, "cancelled");
    assert.notEqual(await agent.agentRuntime!.ensureConversation("owner"), String(ROOT_CONVERSATION_ID));
    assert.deepEqual(await agent.ownerTranscript(100), []);
    assert.equal(core.bioText(), "Keep this bio");
    await agent.ownerSend("after reset");
    await agent.idle();
    assert.ok((await agent.ownerTranscript(100)).some(item => item.text.includes("after reset")));
    assert.ok(core.emitted.some(event => event.type === "owner_reset"));
  } finally {
    await agent.stop();
    core.cleanup();
  }
});
