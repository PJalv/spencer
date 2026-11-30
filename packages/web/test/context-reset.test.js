import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
const browser = new Window();
Object.assign(globalThis, { window: browser, document: browser.document, Node: browser.Node, localStorage: browser.localStorage });
const { S, on, setState, upsertContextReset, pendingContextReset, pendingContextResetsForMe, attentionCount, channelStatus, clearOwner } = await import("../public/state.js");
const originalSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => { const timer = originalSetInterval(...args); timer.unref(); return timer; };
const { inboxView } = await import("../public/inbox.js");
globalThis.setInterval = originalSetInterval;
after(() => browser.close());
const { api } = await import("../public/api.js");

test("reset proposals update attention and owner state", () => {
  const c = { id: "ch", kind: "direct", members: [{ id: "peer", name: "Peer" }] };
  setState({ me: { id: "me" }, channels: [c], contextResets: [] });
  let changes = 0; const off = on("contextReset:ch", () => changes++);
  const p = { proposalId: "p", ch: "ch", proposerId: "peer", state: "pending", approvals: { peer: true }, reason: "<img src=x>" };
  upsertContextReset(p);
  assert.equal(changes, 1); assert.equal(pendingContextReset("ch"), p);
  assert.deepEqual(pendingContextResetsForMe(), [p]); assert.equal(attentionCount(), 1);
  assert.deepEqual(channelStatus(c), { state: "waiting", text: "Wants to clear context", owes: true });
  S.owner = [{ id: "old" }]; let ownerEvents = 0; const offOwner = on("owner", () => ownerEvents++);
  clearOwner(); assert.deepEqual(S.owner, []); assert.equal(ownerEvents, 1);
  upsertContextReset({ ...p, state: "declined" }); assert.equal(attentionCount(), 0); assert.equal(pendingContextReset("ch"), undefined);
  off(); offOwner();
});

test("inbox renders proposal reason safely and submits a decision", async () => {
  setState({ me: { id: "me" }, channels: [{ id: "ch", kind: "group", name: "Group", members: [] }], contextResets: [{ proposalId: "p", ch: "ch", proposerId: "peer", state: "pending", approvals: {}, reason: "<script>bad()</script>" }] });
  api.transfers = async () => ({ items: [] });
  let decision; api.decideContextReset = async (...args) => { decision = args; return { proposalId: "p", ch: "ch", state: "applied", approvals: {} }; };
  const main = document.createElement("main"); const view = inboxView(main);
  assert.equal(main.querySelector("script"), null); assert.match(main.textContent, /<script>bad/);
  [...main.querySelectorAll("button")].find(b => b.textContent === "Approve").click();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(decision, ["ch", "p", true]); assert.equal(pendingContextResetsForMe().length, 0); view.destroy();
});
