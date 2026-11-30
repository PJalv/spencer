import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../../src/daemon.ts";
import { SpencerAgent } from "../../src/agent/agent.ts";
import { ownerTools } from "../../src/agent/tools.ts";
import type { CoreServices } from "../../src/contracts.ts";
import type { SecretStore } from "../../src/agent/secrets.ts";

test("HTTP secret decision returns metadata and removes the temporary file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spencer-secret-http-"));
  let agent!: SpencerAgent; let core!: CoreServices;
  const d = new Daemon({ dataDir: dir, webRoot: null, config: { name: "Secret Test", relay: "ws://127.0.0.1:1/ws", http: { host: "127.0.0.1", port: 0 }, model: { provider: "fake" } }, agentFactory: c => { core = c; return agent = new SpencerAgent(c); } });
  try {
    await d.start();
    const store = (agent as unknown as { secrets: SecretStore }).secrets;
    const tools = ownerTools({ core, secrets: store, ownerNote: async () => {}, currentAsker: async () => undefined });
    const pending = tools.find(t => t.name === "request_secret")!.execute({ label: "Token", reason: "Test" }, { conversationKey: "owner", callId: "test" });
    const id = agent.listSecretRequests()[0]!.id;
    const response = await fetch(`http://127.0.0.1:${d.port}/api/secret-requests/${id}`, { method: "POST", headers: { "X-Spencer-Token": d.token, "Content-Type": "application/json" }, body: JSON.stringify({ action: "save", secret: "secret-http-value" }) });
    assert.equal(response.status, 200); assert.doesNotMatch(await response.text(), /secret-http-value/);
    const output = await pending; assert.equal(typeof output, "string"); const parsed = JSON.parse(String(output));
    assert.doesNotMatch(String(output), /secret-http-value/); assert.equal(readFileSync(parsed.path, "utf8"), "secret-http-value");
    assert.doesNotMatch(JSON.stringify(await agent.ownerTranscript(100)), /secret-http-value/);
    await tools.find(t => t.name === "delete_secret")!.execute({ id }, { conversationKey: "owner", callId: "delete" }); assert.equal(existsSync(parsed.path), false);
    await d.stop();
    for (const db of ["spencer.sqlite", "pi.sqlite"]) { const file = join(dir, db); if (existsSync(file)) assert.equal(readFileSync(file).includes(Buffer.from("secret-http-value")), false); }
  } finally { await d.stop(); rmSync(dir, { recursive: true, force: true }); }
});
