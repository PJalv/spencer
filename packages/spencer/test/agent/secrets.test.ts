import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync, statSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretStore } from "../../src/agent/secrets.ts";

test("secret decisions keep values out of metadata and remove files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spencer-secret-"));
  const events: unknown[] = [];
  try {
    const stale = join(dir, "secrets", "ephemeral"); mkdirSync(stale, { recursive: true }); writeFileSync(join(stale, "stale"), "old");
    const store = new SecretStore(dir, r => events.push(r)); store.open(); assert.equal(existsSync(join(stale, "stale")), false);
    const pending = store.request({ label: "password", reason: "login", delivery: "file", ttlMinutes: 1 });
    const id = store.list()[0]!.id;
    assert.throws(() => store.decide(id, { action: "save", secret: "" }));
    const metadata = store.decide(id, { action: "save", secret: "sensitive-value" });
    const result = await pending; assert.equal(result.status, "saved");
    if (result.status !== "saved") throw new Error("not saved");
    assert.equal(readFileSync(result.path, "utf8"), "sensitive-value"); assert.equal(statSync(result.path).mode & 0o777, 0o600);
    assert.equal(statSync(stale).mode & 0o777, 0o700);
    assert.doesNotMatch(JSON.stringify([metadata, events]), /sensitive-value/);
    assert.equal(store.redact("a sensitive-value b"), "a [redacted] b");
    store.deleteSecret(id); assert.equal(existsSync(result.path), false);
    const next = store.request({ label: "token", reason: "test", delivery: "file", ttlMinutes: 1 });
    store.decide(store.list().at(-1)!.id, { action: "save", secret: "another-secret" });
    const saved = await next; assert.equal(saved.status, "saved"); store.stop();
    if (saved.status === "saved") assert.equal(existsSync(saved.path), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("decline and cancellation resolve without files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spencer-secret-"));
  try {
    const store = new SecretStore(dir, () => {}); store.open();
    const args = { label: "token", reason: "test", delivery: "file" as const, ttlMinutes: 1 };
    const first = store.request(args); store.decide(store.list()[0]!.id, { action: "decline" }); assert.deepEqual(await first, { status: "declined" });
    const controller = new AbortController(); const second = store.request(args, controller.signal); controller.abort(); assert.deepEqual(await second, { status: "cancelled" }); store.stop();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("expiry removes the file while retaining redaction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spencer-secret-"));
  try {
    const store = new SecretStore(dir, () => {}); store.open();
    const pending = store.request({ label: "x", reason: "x", delivery: "file", ttlMinutes: 0.0002 });
    store.decide(store.list()[0]!.id, { action: "save", secret: "test-credential" });
    const result = await pending;
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(result.status, "saved");
    if (result.status === "saved") assert.equal(existsSync(result.path), false);
    assert.equal(store.redact("test-credential"), "[redacted]"); store.stop();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("secret tools are owner-only", async () => {
  const { ownerTools, channelTools } = await import("../../src/agent/tools.ts");
  const deps = { core: {} as import("../../src/contracts.ts").CoreServices, ownerNote: async () => {}, currentAsker: async () => undefined };
  const owner = ownerTools(deps), channel = channelTools(deps);
  for (const name of ["request_secret", "delete_secret"]) {
    const tool = owner.find(t => t.name === name); assert.ok(tool); assert.equal(channel.some(t => t.name === name), false);
    const result = await tool.execute({}, { conversationKey: "ch:full", callId: "test" });
    assert.deepEqual(result, { text: "owner conversation required", isError: true });
  }
});

test("follow-up notes redact saved values before scheduling", async () => {
  const { followupTools } = await import("../../src/agent/tools.ts");
  const dir = mkdtempSync(join(tmpdir(), "spencer-secret-"));
  try {
    const store = new SecretStore(dir, () => {}); store.open();
    const pending = store.request({ label: "x", reason: "x", delivery: "file", ttlMinutes: 1 });
    store.decide(store.list()[0]!.id, { action: "save", secret: "confidential" }); await pending;
    let recorded = "";
    const deps = { core: {} as import("../../src/contracts.ts").CoreServices, secrets: store, ownerNote: async () => {}, currentAsker: async () => undefined, followups: { schedule: async (_key: string, args: { note: string }) => { recorded = args.note; return "ok"; }, cancel: async () => "ok" } };
    await followupTools(deps).find(t => t.name === "schedule_followup")!.execute({ in_minutes: 1, note: "use confidential" }, { conversationKey: "owner", callId: "test" });
    assert.equal(recorded, "use [redacted]"); store.stop();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
