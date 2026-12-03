import { test } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { inviteLinks, suppressQuietNotice, continuesTurn, GROUP_MS } from "../public/chat-polish.js";

test("activity renders a text separator between server and tool", async () => {
  const window = new Window();
  globalThis.document = window.document;
  globalThis.Node = window.Node;
  const interval = globalThis.setInterval;
  globalThis.setInterval = () => 0;
  const { activityNode } = await import("../public/common.js");
  globalThis.setInterval = interval;
  assert.equal(activityNode("Using t3code · t3 thread read").textContent, "t3code · t3 thread read");
});

test("consecutive sender notices collapse only for the same reason", () => {
  const m = { from: "a", note: "not addressed" };
  assert.equal(suppressQuietNotice(m, { ...m }), true);
  assert.equal(suppressQuietNotice(m, { ...m, note: "hop cap" }), false);
  assert.equal(suppressQuietNotice(m, { ...m, from: "b" }), false);
});

test("invite detection accepts valid links and rejects unrelated or unsafe URLs", () => {
  const link = `https://example.com/i/${"a".repeat(22)}#${"b".repeat(43)}`;
  assert.deepEqual(inviteLinks(`Join ${link}. ${link}`), [link]);
  assert.deepEqual(inviteLinks("https://example.com/i/no#secret https://user:pass@example.com/i/" + "a".repeat(22) + "#" + "b".repeat(43)), []);
});

test("a message continues the previous turn only for a quick burst from the same speaker", () => {
  const prev = { id: "p", type: "chat", from: "a", by: "agent", ts: 1_000_000 };
  const next = { id: "n", type: "chat", from: "a", by: "agent", ts: prev.ts + 30_000 };
  assert.equal(continuesTurn(prev, next), true);
  assert.equal(continuesTurn(null, next), false);
  assert.equal(continuesTurn(prev, { ...next, from: "b" }), false, "other speaker");
  assert.equal(continuesTurn(prev, { ...next, by: "human" }), false, "person vs agent");
  assert.equal(continuesTurn(prev, { ...next, ts: prev.ts + GROUP_MS }), false, "too far apart");
  assert.equal(continuesTurn({ ...prev, type: "hello" }, next), false, "not a chat turn");
});

test("a new header starts after an ended exchange, at a follow-up boundary, or for a reply to an older message", () => {
  const prev = { id: "p", type: "chat", from: "a", by: "agent", ts: 1_000_000 };
  const next = { id: "n", type: "chat", from: "a", by: "agent", ts: prev.ts + 30_000 };
  assert.equal(continuesTurn({ ...prev, final: true }, next), false, "previous ended the exchange");
  assert.equal(continuesTurn(prev, { ...next, origin: "agent-followup" }), false, "reply then follow-up");
  assert.equal(continuesTurn({ ...prev, origin: "agent-followup" }, next), false, "follow-up then reply");
  assert.equal(continuesTurn({ ...prev, origin: "agent-followup" }, { ...next, origin: "agent-followup" }), true, "follow-up burst");
  assert.equal(continuesTurn(prev, { ...next, replyTo: "older" }), false, "replies to something else");
  assert.equal(continuesTurn(prev, { ...next, replyTo: "p" }), true, "replies to the message right above");
});
