import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Daemon } from "../../src/daemon.ts";
import type { ContextResetProposal } from "../../src/contracts.ts";
import { Api, tempDir, testRelay, waitFor } from "./harness.ts";

test("mutual channel context reset and decline", { timeout: 60_000 }, async () => {
  const temp = tempDir("context-reset-");
  const relay = await testRelay(temp.dir, undefined);
  const daemons: Daemon[] = [];
  try {
    for (const name of ["Alice", "Bob"]) {
      const daemon = new Daemon({ dataDir: join(temp.dir, name), config: { name, relay: relay.url, http: { host: "127.0.0.1", port: 0 }, model: { provider: "fake" } }, webRoot: null });
      await daemon.start();
      daemons.push(daemon);
    }
    const [a, b] = daemons as [Daemon, Daemon];
    const alice = new Api(a.port, a.token), bob = new Api(b.port, b.token);
    const invite = await alice.createInvite("direct", "Bob");
    const ch = invite.channel.id;
    await bob.acceptInvite(invite.link);
    await waitFor(async () => (await alice.state()).channels.find(c => c.id === ch)?.members.length === 2, "channel membership");
    await alice.req("PATCH", `/api/channels/${ch}`, { trust: "full" });
    await alice.req("PUT", "/api/bio", { text: "Alice biography" });
    await alice.req("POST", `/api/peers/${b.identity.id}/notes`, { text: "Remember this" });
    await alice.say(ch, "Before reset");
    await waitFor(async () => (await bob.messages(ch)).some(m => m.text === "Before reset"), "initial message");
    const conv = (d: Daemon) => (d.db.prepare("SELECT conv_id FROM agent_conversations WHERE key = ?").get(`ch:${ch}`) as { conv_id: number } | undefined)?.conv_id;
    await waitFor(() => conv(a) && conv(b), "channel conversations");
    const before = [conv(a), conv(b)];
    for (const d of daemons) {
      const now = Date.now();
      d.db.prepare("INSERT INTO agent_followups (id, conv, ch, note, due_at, depth, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 'pending', ?, ?)").run("test-reset", `ch:${ch}`, ch, "later", now + 3600000, now, now);
    }
    const proposals = async (api: Api) => (await api.req<{ contextResets: ContextResetProposal[] }>("GET", "/api/state")).contextResets;
    const path = `/api/channels/${ch}/context-reset`;
    const proposal = await alice.req<ContextResetProposal>("POST", path, { reason: "fresh start" });
    await waitFor(async () => (await proposals(bob)).find(p => p.proposalId === proposal.proposalId), "proposal on Bob");
    assert.equal((await proposals(bob))[0]?.state, "pending");
    assert.deepEqual([conv(a), conv(b)], before);
    await bob.req("POST", `${path}/${proposal.proposalId}`, { accept: true });
    await waitFor(async () => (await proposals(alice)).find(p => p.proposalId === proposal.proposalId)?.state === "applied", "Alice applies reset");
    assert.equal((await proposals(bob))[0]?.state, "applied");
    for (const [i, d] of daemons.entries()) {
      assert.notEqual(conv(d), before[i]);
      assert.equal((d.db.prepare("SELECT state FROM agent_followups WHERE id = 'test-reset'").get() as { state: string }).state, "cancelled");
      assert.ok((await new Api(d.port, d.token).messages(ch)).some(m => m.type === "context_reset"));
    }
    assert.equal(a.core.getChannel(ch)?.trust, "full");
    assert.equal((await alice.req<{ text: string }>("GET", "/api/bio")).text, "Alice biography");
    const notes = await alice.req<{ notes: { text: string }[] }>("GET", `/api/peers/${b.identity.id}/memoir`);
    assert.ok(notes.notes.some(n => n.text === "Remember this"));
    await bob.say(ch, "After reset");
    await waitFor(async () => (await alice.messages(ch)).some(m => m.text === "After reset"), "new message");
    const after = [conv(a), conv(b)];
    const second = await alice.req<ContextResetProposal>("POST", path, {});
    await waitFor(async () => (await proposals(bob)).find(p => p.proposalId === second.proposalId), "second proposal");
    await bob.req("POST", `${path}/${second.proposalId}`, { accept: false });
    await waitFor(async () => (await proposals(alice)).find(p => p.proposalId === second.proposalId)?.state === "declined", "decline on Alice");
    assert.equal((await proposals(bob)).find(p => p.proposalId === second.proposalId)?.state, "declined");
    assert.deepEqual([conv(a), conv(b)], after);
  } finally {
    for (const d of daemons.reverse()) await d.stop();
    await relay.stop();
    temp.cleanup();
  }
});
