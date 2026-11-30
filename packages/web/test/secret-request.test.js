import { test } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
const browser = new Window();
Object.assign(globalThis, { window: browser, document: browser.document, Node: browser.Node, localStorage: browser.localStorage });
const { secretRequestCard } = await import("../public/requests.js");
const { api } = await import("../public/api.js");

test("secret card treats text as text and clears the masked input on save and decline", async () => {
  const calls = [];
  api.decideSecretRequest = async (id, body) => { calls.push({ id, body }); return { id, state: body.action === "save" ? "saved" : "declined" }; };
  for (const action of ["Save securely", "Decline"]) {
    const card = secretRequestCard({ id: "one", label: "<img src=x>", reason: "<script>bad()</script>", ttlMinutes: 30 });
    assert.equal(card.querySelector("script"), null); assert.equal(card.querySelector("img"), null);
    const input = card.querySelector("input"); assert.equal(input.type, "password"); assert.equal(input.getAttribute("autocomplete"), "off");
    input.value = "credential"; [...card.querySelectorAll("button")].find(b => b.textContent === action).click(); assert.equal(input.value, "");
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(calls, [{ id: "one", body: { action: "save", secret: "credential" } }, { id: "one", body: { action: "decline" } }]);
});
