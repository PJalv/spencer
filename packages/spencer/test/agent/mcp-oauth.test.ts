import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpManager } from "../../src/agent/mcp.ts";
import { McpOAuthStore } from "../../src/agent/mcp-oauth.ts";
import type { DaemonEvent } from "../../src/contracts.ts";

/** A small MCP server behind an OAuth authorization server (discovery, DCR, PKCE, no refresh tokens). */
async function oauthMcpServer(opts: { expiresIn?: number } = {}) {
  const valid = new Set<string>();
  const codes = new Map<string, { challenge: string; redirect: string; clientId: string }>();
  const clients = new Set<string>();
  let expiresIn = opts.expiresIn ?? 30 * 24 * 3600;
  let base = "";
  const json = (res: import("node:http").ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", base);
    let raw = "";
    for await (const chunk of req) raw += chunk.toString("utf8");
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource"))
      return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ["tools"] });
    if (url.pathname === "/.well-known/oauth-authorization-server")
      return json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    if (url.pathname === "/register") {
      const meta = JSON.parse(raw);
      const clientId = `client-${clients.size + 1}`;
      clients.add(clientId);
      return json(res, 201, { ...meta, client_id: clientId, grant_types: ["authorization_code"] });
    }
    if (url.pathname === "/authorize") {
      // The owner approves at once.
      const q = url.searchParams;
      assert.ok(clients.has(q.get("client_id") ?? ""), "authorize with a registered client");
      const code = randomBytes(8).toString("hex");
      codes.set(code, { challenge: q.get("code_challenge")!, redirect: q.get("redirect_uri")!, clientId: q.get("client_id")! });
      const back = new URL(q.get("redirect_uri")!);
      back.searchParams.set("code", code);
      back.searchParams.set("state", q.get("state")!);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === "/token") {
      const p = new URLSearchParams(raw);
      const c = codes.get(p.get("code") ?? "");
      const challenge = createHash("sha256").update(p.get("code_verifier") ?? "").digest("base64url");
      if (!c || c.challenge !== challenge || c.redirect !== p.get("redirect_uri") || c.clientId !== p.get("client_id"))
        return json(res, 400, { error: "invalid_grant" });
      codes.delete(p.get("code")!);
      const token = randomBytes(16).toString("hex");
      valid.add(token);
      return json(res, 200, { access_token: token, token_type: "Bearer", expires_in: expiresIn });
    }
    if (url.pathname !== "/mcp") return json(res, 404, {});
    if (req.method === "GET") return void res.writeHead(405).end();
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!token || !valid.has(token))
      return json(res, 401, { error: "invalid_token" }, { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });
    const body = JSON.parse(raw);
    if (body.id === undefined) return void res.writeHead(202).end();
    const result =
      body.method === "initialize"
        ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
        : body.method === "tools/list"
          ? { tools: [{ name: "hello", description: "Say hello", inputSchema: { type: "object", properties: {} } }] }
          : body.method === "tools/call"
            ? { content: [{ type: "text", text: "hi" }] }
            : {};
    json(res, 200, { jsonrpc: "2.0", id: body.id, result });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`;
  return {
    url: `${base}/mcp`,
    revokeAll: () => valid.clear(),
    setExpiresIn: (s: number) => (expiresIn = s),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** Follow the sign-in like a browser: the fake server approves at once and redirects back with code and state. */
async function approve(authorizationUrl: string): Promise<{ code: string; state: string }> {
  const res = await fetch(authorizationUrl, { redirect: "manual" });
  const back = new URL(res.headers.get("location")!);
  assert.equal(back.pathname, "/mcp-oauth/callback");
  return { code: back.searchParams.get("code")!, state: back.searchParams.get("state")! };
}

function setup(t: import("node:test").TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "spencer-mcp-oauth-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const REDIRECT = "http://127.0.0.1:7420/mcp-oauth/callback";

test("OAuth MCP server: sign-in required, then sign in, connect and call; tokens stay out of config", async (t) => {
  const srv = await oauthMcpServer();
  t.after(srv.close);
  const dir = setup(t);
  const events: DaemonEvent[] = [];
  const mgr = new McpManager({ t3: { url: srv.url, oauth: true } }, { oauth: new McpOAuthStore(dir), events: { emit: (e) => events.push(e) } });
  t.after(() => mgr.stop());
  mgr.start();
  await mgr.settled();
  let s = mgr.status()[0]!;
  assert.equal(s.status, "error");
  assert.deepEqual(s.auth, { kind: "oauth", state: "signin_required" });

  const started = await mgr.signIn("t3", REDIRECT);
  assert.ok(started.authorizationUrl);
  const { code, state } = await approve(started.authorizationUrl!);
  assert.equal(await mgr.finishSignIn(state, code), "t3");
  await mgr.settled();
  for (let i = 0; i < 100 && mgr.status()[0]!.status !== "connected"; i++) await new Promise((r) => setTimeout(r, 20));
  s = mgr.status()[0]!;
  assert.equal(s.status, "connected", s.error);
  assert.equal(s.auth?.state, "ok");
  assert.ok(Date.parse(s.auth!.expiresAt!) > Date.now() + 29 * 24 * 3600_000);
  assert.deepEqual((await mgr.call("t3", "hello", {})).text, "hi");
  const effective = mgr.serverConfig("t3");
  assert.ok(effective && "url" in effective);
  assert.match(effective.headers?.Authorization ?? "", /^Bearer [0-9a-f]{32}$/, "MCP Events get the current token");
  assert.equal(statSync(join(dir, "mcp-oauth.json")).mode & 0o777, 0o600);
  assert.ok(events.some((e) => e.type === "mcp" && e.servers[0]?.auth?.state === "ok"));

  // A second sign-in with an unknown or reused state fails.
  await assert.rejects(mgr.finishSignIn(state, code), /unknown or expired/);
});

test("OAuth MCP server: a short token is 'expiring'; a revoked token turns 'expired' on Test and on a tool call", async (t) => {
  const srv = await oauthMcpServer({ expiresIn: 3600 });
  t.after(srv.close);
  const dir = setup(t);
  const mgr = new McpManager({ t3: { url: srv.url, oauth: true } }, { oauth: new McpOAuthStore(dir) });
  t.after(() => mgr.stop());
  mgr.start();
  await mgr.settled();
  const { code, state } = await approve((await mgr.signIn("t3", REDIRECT)).authorizationUrl!);
  await mgr.finishSignIn(state, code);
  const ok = await mgr.test("t3");
  assert.equal(ok.ok, true, ok.error);
  assert.equal(ok.tools, 1);
  assert.equal(ok.auth?.state, "expiring");

  srv.revokeAll();
  const bad = await mgr.test("t3");
  assert.equal(bad.ok, false);
  assert.equal(bad.auth?.state, "expired");
  assert.match(bad.error ?? "", /authorization failed/);
  // It stays failed (no retry loop) until the owner signs in again.
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(mgr.status()[0]!.status, "error");

  srv.setExpiresIn(30 * 24 * 3600);
  const again = await approve((await mgr.signIn("t3", REDIRECT)).authorizationUrl!);
  await mgr.finishSignIn(again.state, again.code);
  for (let i = 0; i < 100 && mgr.status()[0]!.status !== "connected"; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(mgr.status()[0]!.auth?.state, "ok");

  srv.revokeAll();
  const call = await mgr.call("t3", "hello", {});
  assert.equal(call.isError, true);
  assert.equal(mgr.status()[0]!.auth?.state, "expired");
});

test("health check notices a token the server stopped accepting and emits it", async (t) => {
  const srv = await oauthMcpServer();
  t.after(srv.close);
  const dir = setup(t);
  const events: DaemonEvent[] = [];
  const mgr = new McpManager({ t3: { url: srv.url, oauth: true } }, { oauth: new McpOAuthStore(dir), healthIntervalMs: 100, events: { emit: (e) => events.push(e) } });
  t.after(() => mgr.stop());
  mgr.start();
  await mgr.settled();
  const { code, state } = await approve((await mgr.signIn("t3", REDIRECT)).authorizationUrl!);
  await mgr.finishSignIn(state, code);
  for (let i = 0; i < 100 && mgr.status()[0]!.status !== "connected"; i++) await new Promise((r) => setTimeout(r, 20));
  srv.revokeAll();
  for (let i = 0; i < 100 && mgr.status()[0]!.auth?.state !== "expired"; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(mgr.status()[0]!.auth?.state, "expired");
  assert.ok(events.some((e) => e.type === "mcp" && e.servers[0]?.auth?.state === "expired"));
});

test("sign-out forgets the tokens; removing the server deletes them from mcp-oauth.json", async (t) => {
  const srv = await oauthMcpServer();
  t.after(srv.close);
  const dir = setup(t);
  const mgr = new McpManager({ t3: { url: srv.url, oauth: true } }, { oauth: new McpOAuthStore(dir) });
  t.after(() => mgr.stop());
  mgr.start();
  await mgr.settled();
  const { code, state } = await approve((await mgr.signIn("t3", REDIRECT)).authorizationUrl!);
  await mgr.finishSignIn(state, code);
  await mgr.signOut("t3");
  assert.equal(mgr.status()[0]!.auth?.state, "signin_required");
  const again = await approve((await mgr.signIn("t3", REDIRECT)).authorizationUrl!);
  await mgr.finishSignIn(again.state, again.code);
  await mgr.set("t3", undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "mcp-oauth.json"), "utf8")).servers, {});
});

test("Test on a header-token server reports OK, and a refused token as 'token' expired", async (t) => {
  const srv = await oauthMcpServer();
  t.after(srv.close);
  const mgr = new McpManager({ plain: { url: srv.url, headers: { Authorization: "Bearer nope" } } });
  t.after(() => mgr.stop());
  mgr.start();
  await mgr.settled();
  const r = await mgr.test("plain");
  assert.equal(r.ok, false);
  assert.deepEqual(r.auth, { kind: "token", state: "expired" });
  assert.ok(!JSON.stringify(r).includes("nope"));
});
