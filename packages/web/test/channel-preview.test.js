import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";

const win = new Window({ url: "http://localhost" });
Object.assign(globalThis, { window: win, document: win.document, Node: win.Node, HTMLElement: win.HTMLElement, localStorage: win.localStorage });
const originalSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => { const timer = originalSetInterval(...args); timer.unref(); return timer; };
const { previewContent } = await import("../public/channel.js");
globalThis.setInterval = originalSetInterval;
after(() => win.close());

test("preview renders disclosures as text", () => {
  const node = previewContent({ trust: "standard", bio: "<img src=x>", rules: "<script>bad</script>", memoirNotesCount: 1,
    workBrief: { included: [{ title: "<b>work</b>", summary: "visible" }], excludedCount: 2, excludedPrivateCount: 1 },
    tools: { mcp: ["mcp__safe"], deniedMcp: ["mcp__denied"], guardrails: [{ toolPattern: "<tool>", effect: "deny" }] }, instructions: "<secret>" });
  assert.match(node.textContent, /<b>work<\/b>: visible/);
  assert.match(node.textContent, /2 items hidden \(1 private\)/);
  assert.match(node.textContent, /mcp__safe/);
  assert.match(node.textContent, /mcp__denied/);
  assert.match(node.textContent, /<secret>/);
  assert.equal(node.querySelector("script, img, b, secret"), null);
});
