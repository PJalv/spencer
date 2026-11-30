import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { statSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Daemon } from "../src/daemon.ts";
import { relayAt, tempDir, waitFor } from "./core/helpers.ts";

test("stdio peer joins, exchanges messages, and catches up after restart", { timeout: 60000 }, async () => {
  const tmp = tempDir();
  const relay = await relayAt(tmp.dir);
  const daemon = new Daemon({ dataDir: join(tmp.dir, "daemon"), config: { name: "Alice", relay: relay.url, model: { provider: "fake" }, http: { host: "127.0.0.1", port: 0 } }, log: () => {}, webRoot: null });
  let client: Client | undefined;
  const start = async (invite: string) => {
    const c = new Client({ name: "test", version: "1" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: ["packages/spencer/src/main.ts", "connect", "--state-dir", join(tmp.dir, "peer"), "--name", "Bob"], env: { ...process.env, SPENCER_INVITE: invite } as Record<string, string>, stderr: "pipe" }));
    return c;
  };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client!.callTool({ name, arguments: args });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    const content = result.content;
    assert.ok(Array.isArray(content) && content[0]?.type === "text");
    return String(content[0].text);
  };
  try {
    await daemon.start();
    const invite = await daemon.core.createInvite("direct", "Bob");
    client = await start(invite.link);
    await waitFor(() => daemon.core.getChannel(invite.channel.id)?.members.some(m => m.name === "Bob"), "peer hello");
    const status = JSON.parse(await call("channel_status"));
    assert.equal(status.members[0].presence, "online");
    assert.match(await call("peer_ask", { text: "hello Alice", wait_seconds: 20 }), /Echo from Alice/);
    const history = JSON.parse(await call("channel_read"));
    assert.ok(history.messages.some((m: { sender: string; text: string }) => m.sender === "Bob" && m.text === "hello Alice"));
    assert.ok(history.messages.some((m: { sender: string; text: string }) => m.sender === "Alice" && m.text.includes("Echo from Alice")));
    await client.close(); client = undefined;
    daemon.core.sendChat(invite.channel.id, { text: "offline delivery", hop: 0, by: "human", origin: "human" });
    await new Promise(r => setTimeout(r, 500));
    client = await start(invite.link);
    await waitFor(() => { const file = join(tmp.dir, "peer", `${invite.channel.id}.json`); return requireHistory(file, "offline delivery"); }, "offline message");
    assert.match(await call("channel_read"), /offline delivery/);
    assert.equal(statSync(join(tmp.dir, "peer", "identity.json")).mode & 0o777, 0o600);
    assert.equal(statSync(join(tmp.dir, "peer", `${invite.channel.id}.json`)).mode & 0o777, 0o600);
  } finally { await client?.close(); await daemon.stop(); await relay.close(); tmp.cleanup(); }
});
import { readFileSync } from "node:fs";
function requireHistory(path: string, text: string): boolean { try { return readFileSync(path, "utf8").includes(text); } catch { return false; } }
