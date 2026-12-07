/**
 * MCP client manager: connects every configured server (stdio or streamable HTTP) in the background, tracks
 * status, reconnects with backoff, and exposes each server tool as a `ToolSpec` named `mcp__<server>__<tool>`.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { McpServerConfig } from "../config.ts";
import type { EventSink, McpServerAuth, McpServerStatus, McpServerEventsStatus, McpTestResult } from "../contracts.ts";
import { McpOAuthLogins, OAUTH_EXPIRING_MS, SpencerOAuthProvider, type McpOAuthStore } from "./mcp-oauth.ts";
import { spencerVersion } from "../version.ts";
import type { ToolSpec } from "./runtime.ts";

export const MCP_RESULT_CAP = 32 * 1024;
const CALL_TIMEOUT_MS = 120_000;
const CONNECT_TIMEOUT_MS = 30_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
/** Ping connected HTTP servers this often, so an expired or revoked token shows up before a tool call needs it. */
const HEALTH_INTERVAL_MS = 5 * 60_000;
const PING_TIMEOUT_MS = 15_000;

interface McpTool {
  /** Exposed (sanitized) name. */
  name: string;
  /** Name on the server. */
  remote: string;
  description?: string;
  inputSchema: object;
}

interface ServerState {
  name: string;
  config: McpServerConfig;
  transport: "stdio" | "http";
  status: McpServerStatus["status"];
  error?: string;
  tools: McpTool[];
  client?: Client;
  closeTransport?: () => Promise<void>;
  attempt: number;
  revoked?: boolean;
  events?: McpServerEventsStatus;
  timer?: ReturnType<typeof setTimeout>;
  /** Bumped on every (re)connect, so stale callbacks from an old client do nothing. */
  generation: number;
}

const on = (s: ServerState, remote: string) => !s.config.disabledTools?.includes(remote);

/** True when two configs differ only in `disabledTools`. */
function sameConnection(a: McpServerConfig, b: McpServerConfig): boolean {
  const strip = ({ disabledTools: _, ...rest }: McpServerConfig) => canonical(rest);
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

/** Sorted keys; empty lists/maps and `disabled: false` dropped (hand-written config.json may have them). */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (!v || typeof v !== "object") return v;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v).sort()) {
    const x = (v as Record<string, unknown>)[k];
    if (x === undefined || x === false || (Array.isArray(x) && !x.length) || (x && typeof x === "object" && !Object.keys(x).length)) continue;
    out[k] = canonical(x);
  }
  return out;
}

/** `mcp__<server>__<tool>`, characters outside [A-Za-z0-9_] replaced by `_`, at most 64 chars. */
export function mcpToolName(server: string, tool: string): string {
  return `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 64);
}

/** Format transport errors without exposing configured credentials or URL query strings. */
export function formatMcpError(error: unknown, config: McpServerConfig): string {
  const secrets = "url" in config ? Object.values(config.headers ?? {}).filter(Boolean) : Object.values(config.env ?? {}).filter(Boolean);
  if ("url" in config) {
    try { secrets.push(...new URL(config.url).searchParams.values()); } catch { /* Invalid URL is reported by the transport. */ }
  }
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current) && parts.length < 4) {
    seen.add(current);
    if (current instanceof Error) {
      const code = "code" in current && (typeof current.code === "string" || typeof current.code === "number") ? ` (${current.code})` : "";
      parts.push(`${current.message}${code}`);
      current = current.cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  let message = parts.join(": ");
  for (const secret of secrets) {
    message = message.split(secret).join("[redacted]");
    for (const token of secret.split(/\s+/).filter((v) => v.length >= 6)) message = message.split(token).join("[redacted]");
  }
  return message.replace(/https?:\/\/[^\s"'<>]+/gi, (url) => url.replace(/\?[^#\s]*/, "?[redacted]").replace(/\/\/[^/@\s]+@/, "//[redacted]@"))
    .replace(/(bearer\s+)[^\s,;"']+/gi, "$1[redacted]")
    .replace(/(["']?(?:token|password|secret|authorization|api[_-]?key)["']?\s*[:=]\s*["']?)[^\s,;"'}&]+/gi, "$1[redacted]")
    .replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 1000);
}

export function isAuthRevocationError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const e = current as { code?: unknown; status?: unknown; statusCode?: unknown; cause?: unknown };
    if (current instanceof UnauthorizedError) return true;
    if ([e.code, e.status, e.statusCode].some((v) => v === 401 || v === 403 || v === "401" || v === "403")) return true;
    current = e.cause;
  }
  return false;
}

export class McpManager {
  private servers = new Map<string, ServerState>();
  private setQueue = new Map<string, Promise<void>>();
  private events?: EventSink;
  private log: (msg: string) => void;
  private listeners = new Set<() => void>();
  private stopped = false;
  private healthIntervalMs: number;
  private oauth?: McpOAuthStore;
  private logins?: McpOAuthLogins;
  private healthTimer?: ReturnType<typeof setInterval>;
  /** Auth states last sent to listeners, so the health check only emits when one changed (for example "expiring"). */
  private authSig = "";

  constructor(configs: Record<string, McpServerConfig>, opts: { events?: EventSink; log?: (msg: string) => void; oauth?: McpOAuthStore; healthIntervalMs?: number } = {}) {
    this.events = opts.events;
    this.log = opts.log ?? (() => {});
    this.oauth = opts.oauth;
    if (opts.oauth) this.logins = new McpOAuthLogins(opts.oauth);
    this.healthIntervalMs = opts.healthIntervalMs ?? HEALTH_INTERVAL_MS;
    for (const [name, config] of Object.entries(configs)) {
      this.servers.set(name, {
        name,
        config,
        transport: "url" in config ? "http" : "stdio",
        status: config.disabled ? "disabled" : "connecting",
        tools: [],
        attempt: 0,
        generation: 0,
      });
    }
  }

  /** Add, replace (reconnecting it) or, with `undefined`, remove a server while running. */
  set(name: string, config: McpServerConfig | undefined): Promise<void> {
    // Calls for one name run in order, so overlapping edits can't orphan a child process.
    const run = (this.setQueue.get(name) ?? Promise.resolve()).then(() => this.applySet(name, config));
    const tail = run.catch(() => {});
    this.setQueue.set(name, tail);
    void tail.then(() => {
      if (this.setQueue.get(name) === tail) this.setQueue.delete(name);
    });
    return run;
  }

  private async applySet(name: string, config: McpServerConfig | undefined): Promise<void> {
    const old = this.servers.get(name);
    if (old && config && !old.revoked && sameConnection(old.config, config)) {
      // Only the tool switches changed: keep the connection.
      old.config = config;
      this.changed();
      return;
    }
    if (old) {
      this.servers.delete(name);
      await this.teardown(old);
      const oldUrl = "url" in old.config ? old.config.url : undefined;
      const newUrl = config && "url" in config && config.oauth ? config.url : undefined;
      if (oldUrl && oldUrl !== newUrl) this.oauth?.delete(name);
    }
    if (config && !this.stopped) {
      const s: ServerState = {
        name,
        config,
        transport: "url" in config ? "http" : "stdio",
        status: config.disabled ? "disabled" : "connecting",
        tools: [],
        attempt: 0,
        generation: 0,
      };
      this.servers.set(name, s);
      if (!config.disabled) void this.connect(s);
    }
    this.changed();
  }

  /** Start connecting every enabled server; returns at once. */
  start(): void {
    for (const s of this.servers.values()) if (s.status !== "disabled") void this.connect(s);
    if (this.healthIntervalMs > 0 && !this.healthTimer) {
      this.healthTimer = setInterval(() => void this.health(), this.healthIntervalMs);
      this.healthTimer.unref?.();
    }
  }

  /** Called whenever a server's status or tool list changes. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  status(): McpServerStatus[] {
    return [...this.servers.values()].map((s) => {
      const out: McpServerStatus = {
        name: s.name,
        transport: s.transport,
        status: s.status,
        tools: s.tools.map((t) => ({ name: t.name, remote: t.remote, ...(t.description ? { description: t.description } : {}), enabled: on(s, t.remote) })),
      };
      if (s.error) out.error = s.error;
      if (s.events !== undefined) out.events = s.events;
      const auth = this.authOf(s);
      if (auth) out.auth = auth;
      return out;
    });
  }

  /** The server's config with its current OAuth access token as an `Authorization` header (for MCP Events). */
  serverConfig(name: string): McpServerConfig | undefined {
    const s = this.servers.get(name);
    return s && !s.config.disabled ? this.effectiveConfig(s) : undefined;
  }

  httpServers(): { name: string; url: string; headers?: Record<string, string>; status: McpServerStatus["status"]; revoked: boolean }[] {
    return [...this.servers.values()].flatMap((s) => {
      const c = this.effectiveConfig(s);
      return "url" in c && !c.disabled ? [{ name: s.name, url: c.url, ...(c.headers ? { headers: { ...c.headers } } : {}), status: s.status, revoked: !!s.revoked }] : [];
    });
  }

  /**
   * Check a server now. A connected server is pinged and its tools listed again; any other server (including one whose
   * sign-in failed) gets a fresh connection. Resolves with the outcome; never throws for a known server.
   */
  async test(name: string): Promise<McpTestResult> {
    const s = this.servers.get(name);
    if (!s) throw new Error(`unknown MCP server: ${name}`);
    const t0 = Date.now();
    const done = (error?: string): McpTestResult => {
      const auth = this.authOf(s);
      const ok = !error && s.status === "connected";
      const err = error ?? (ok ? undefined : s.error ?? `status: ${s.status}`);
      return { ok, status: s.status, ms: Date.now() - t0, ...(ok ? { tools: s.tools.length } : {}), ...(err ? { error: err } : {}), ...(auth ? { auth } : {}) };
    };
    if (s.config.disabled) return done("The server is turned off.");
    if (s.status === "connected" && s.client) {
      const client = s.client;
      const generation = s.generation;
      try {
        await client.ping({ timeout: PING_TIMEOUT_MS });
        const tools = await this.listTools(s.name, client);
        if (s.generation === generation) {
          s.tools = tools;
          this.changed();
        }
        return done();
      } catch (e) {
        if (s.generation !== generation) return done();
        if (isAuthRevocationError(e)) {
          this.authFailed(s, e);
          return done();
        }
        // Anything else: try a fresh connection below.
      }
    }
    await this.reconnectState(s);
    return done();
  }

  /** Drop the connection (and a failed sign-in) and connect again now. */
  async reconnect(name: string): Promise<void> {
    const s = this.servers.get(name);
    if (s && !s.config.disabled) await this.reconnectState(s);
  }

  /** Start an OAuth sign-in for an HTTP server that has `oauth: true`. */
  async signIn(name: string, redirectUrl: string): Promise<{ authorizationUrl?: string; authorized?: boolean }> {
    const s = this.servers.get(name);
    if (!s) throw new Error(`unknown MCP server: ${name}`);
    if (!("url" in s.config) || !s.config.oauth) throw new Error(`MCP server ${name} does not use OAuth sign-in`);
    if (!this.logins) throw new Error("OAuth sign-in is not available");
    const r = await this.logins.start(name, s.config.url, redirectUrl);
    if (r.authorized) void this.reconnectState(s);
    return r;
  }

  /** Finish a sign-in from the browser callback and reconnect the server. Returns the server name. */
  async finishSignIn(state: string, code: string): Promise<string> {
    if (!this.logins) throw new Error("OAuth sign-in is not available");
    const name = await this.logins.finish(state, code);
    const s = this.servers.get(name);
    if (s && !s.config.disabled) void this.reconnectState(s);
    return name;
  }

  /** Forget a server's OAuth tokens; it then shows "sign-in required". */
  async signOut(name: string): Promise<void> {
    this.oauth?.delete(name);
    const s = this.servers.get(name);
    if (s && !s.config.disabled) await this.reconnectState(s);
    else this.changed();
  }

  setEventsStatus(name: string, events: McpServerEventsStatus | undefined): void {
    const s = this.servers.get(name);
    if (!s || JSON.stringify(s.events) === JSON.stringify(events)) return;
    s.events = events;
    this.changed();
  }

  private async reconnectState(s: ServerState): Promise<void> {
    s.revoked = false;
    s.attempt = 0;
    await this.teardown(s);
    if (this.servers.get(s.name) === s && !s.config.disabled) await this.connect(s);
  }

  /** The server refused our credentials: stop retrying until the owner signs in again or presses Test. */
  private authFailed(s: ServerState, error: unknown): void {
    const formatted = formatMcpError(error, this.effectiveConfig(s));
    s.revoked = true;
    s.status = "error";
    s.error = `authorization failed / revoked: ${formatted}`;
    s.tools = [];
    void this.teardown(s);
    this.changed();
  }

  /** Ping connected HTTP servers; emit when an auth state changed with time (a token is now expiring or expired). */
  private async health(): Promise<void> {
    if (this.stopped) return;
    for (const s of [...this.servers.values()]) {
      if (s.transport !== "http" || s.status !== "connected" || !s.client) continue;
      const generation = s.generation;
      try {
        await s.client.ping({ timeout: PING_TIMEOUT_MS });
      } catch (e) {
        if (this.stopped || s.generation !== generation) continue;
        if (isAuthRevocationError(e)) {
          this.authFailed(s, e);
          continue;
        }
        s.status = "error";
        s.error = `health check failed: ${formatMcpError(e, this.effectiveConfig(s))}`;
        s.tools = [];
        await this.teardown(s);
        this.changed();
        this.schedule(s);
      }
    }
    if (!this.stopped && this.authSignature() !== this.authSig) this.changed();
  }

  private authSignature(): string {
    return JSON.stringify([...this.servers.values()].map((s) => [s.name, this.authOf(s)?.state]));
  }

  private authOf(s: ServerState): McpServerAuth | undefined {
    if (!("url" in s.config) || s.config.disabled) return undefined;
    if (s.config.oauth) {
      const info = this.oauth?.info(s.name, s.config.url) ?? { signedIn: false, refreshable: false };
      const now = Date.now();
      const left = info.expiresAt !== undefined ? info.expiresAt - now : undefined;
      const state: McpServerAuth["state"] = !info.signedIn
        ? "signin_required"
        : s.revoked || (left !== undefined && left <= 0 && !info.refreshable)
          ? "expired"
          : left !== undefined && left < OAUTH_EXPIRING_MS && !info.refreshable
            ? "expiring"
            : "ok";
      return {
        kind: "oauth",
        state,
        ...(info.expiresAt !== undefined ? { expiresAt: new Date(info.expiresAt).toISOString() } : {}),
        ...(info.refreshable ? { refreshable: true } : {}),
      };
    }
    const hasToken = Object.keys(s.config.headers ?? {}).some((k) => k.toLowerCase() === "authorization");
    if (!hasToken && !s.revoked) return undefined;
    return { kind: "token", state: s.revoked ? "expired" : "ok" };
  }

  private effectiveConfig(s: ServerState): McpServerConfig {
    if (!("url" in s.config) || !s.config.oauth) return { ...s.config };
    const token = this.oauth?.accessToken(s.name, s.config.url);
    return token ? { ...s.config, headers: { ...(s.config.headers ?? {}), Authorization: `Bearer ${token}` } } : { ...s.config };
  }

  markRevoked(name: string, error: string): void {
    const s = this.servers.get(name); if (!s) return;
    const formatted = formatMcpError(error, this.effectiveConfig(s));
    s.revoked = true;
    s.status = "error";
    s.error = /^authorization failed/i.test(formatted) ? formatted : `authorization failed / revoked: ${formatted}`;
    s.events = { status: "revoked", error: formatted };
    s.tools = [];
    void this.teardown(s);
    this.changed();
  }

  /** Tools of connected servers. */
  tools(): ToolSpec[] {
    const out: ToolSpec[] = [];
    for (const s of this.servers.values()) {
      if (s.status !== "connected") continue;
      for (const t of s.tools) if (on(s, t.remote)) out.push(this.spec(s.name, t));
    }
    return out;
  }

  /** Resolves when every enabled server is connected or has failed at least once (tests). */
  async settled(timeoutMs = 10_000): Promise<void> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if ([...this.servers.values()].every((s) => s.status !== "connecting")) return;
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = undefined;
    await Promise.all([...this.servers.values()].map((s) => this.teardown(s)));
    this.listeners.clear();
  }

  private spec(server: string, t: McpTool): ToolSpec {
    return {
      name: t.name,
      description: `[MCP ${server}] ${t.description ?? t.remote}`.slice(0, 1024),
      parameters: t.inputSchema,
      execute: (args, ctx) => this.call(server, t.remote, args ?? {}, ctx.signal),
    };
  }

  /** Call a tool; text content joined and capped, `isError` respected. Never throws. */
  async call(server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<{ text: string; isError?: boolean }> {
    const s = this.servers.get(server);
    if (!s || s.status !== "connected" || !s.client) return { text: `MCP server ${server} is not connected.`, isError: true };
    if (!on(s, tool)) return { text: `The ${tool} tool of MCP server ${server} is turned off.`, isError: true };
    try {
      const res = await s.client.callTool({ name: tool, arguments: args }, undefined, { signal, timeout: CALL_TIMEOUT_MS });
      const parts: string[] = [];
      const content = Array.isArray(res.content) ? res.content : [];
      for (const c of content as { type: string; text?: string; resource?: { uri?: string; text?: string } }[]) {
        if (c.type === "text" && typeof c.text === "string") parts.push(c.text);
        else if (c.type === "resource" && c.resource) parts.push(c.resource.text ?? `[resource ${c.resource.uri ?? ""}]`);
        else parts.push(`[${c.type}]`);
      }
      if (parts.length === 0 && res.structuredContent !== undefined) parts.push(JSON.stringify(res.structuredContent));
      return { text: cap(parts.join("\n")), isError: res.isError === true };
    } catch (e) {
      const text = `MCP call failed: ${formatMcpError(e, this.effectiveConfig(s))}`;
      if (s.transport === "http" && isAuthRevocationError(e)) this.authFailed(s, e);
      return { text, isError: true };
    }
  }

  private changed(): void {
    if (this.stopped) return;
    this.authSig = this.authSignature();
    this.events?.emit({ type: "mcp", servers: this.status() });
    for (const l of [...this.listeners]) {
      try {
        l();
      } catch (e) {
        this.log(`mcp listener failed: ${(e as Error).message}`);
      }
    }
  }

  private async connect(s: ServerState): Promise<void> {
    if (this.stopped || s.revoked) return;
    const generation = ++s.generation;
    s.status = "connecting";
    s.error = undefined;
    this.changed();
    const client = new Client({ name: "spencer", version: spencerVersion() });
    let stderrTail = "";
    try {
      let transport: StdioClientTransport | StreamableHTTPClientTransport;
      if ("url" in s.config) {
        let authProvider: SpencerOAuthProvider | undefined;
        if (s.config.oauth) {
          const store = this.oauth;
          if (!store || !store.info(s.name, s.config.url).signedIn) {
            s.revoked = true;
            s.status = "error";
            s.error = "sign-in required: open MCP servers and press Sign in";
            s.tools = [];
            this.changed();
            return;
          }
          authProvider = new SpencerOAuthProvider(store, s.name, s.config.url);
        }
        transport = new StreamableHTTPClientTransport(new URL(s.config.url), { requestInit: { headers: s.config.headers ?? {} }, ...(authProvider ? { authProvider } : {}) });
      } else {
        transport = new StdioClientTransport({
          command: s.config.command,
          args: s.config.args ?? [],
          env: { ...getDefaultEnvironment(), ...(s.config.env ?? {}) },
          cwd: s.config.cwd,
          stderr: "pipe",
        });
        // Drain stderr (a full pipe would block the child); keep a short tail for error messages.
        transport.stderr?.on("data", (d: Buffer) => {
          stderrTail = (stderrTail + d.toString("utf8")).slice(-2000);
        });
      }
      s.client = client;
      s.closeTransport = () => transport.close();
      client.onclose = () => {
        if (this.stopped || s.generation !== generation) return;
        s.status = "error";
        s.error = "connection closed" + (stderrTail ? `: ${stderrTail.trim().split("\n").pop()}` : "");
        s.tools = [];
        s.client = undefined;
        this.changed();
        this.schedule(s);
      };
      client.onerror = (e) => this.log(`mcp ${s.name}: ${formatMcpError(e, this.effectiveConfig(s))}`);
      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
      if (this.stopped || s.generation !== generation) {
        await client.close().catch(() => {});
        return;
      }
      if (client.getServerCapabilities()?.tools?.listChanged) {
        client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
          if (s.generation !== generation) return;
          try {
            s.tools = await this.listTools(s.name, client);
            this.changed();
          } catch (e) {
            this.log(`mcp ${s.name}: relisting tools failed: ${formatMcpError(e, this.effectiveConfig(s))}`);
          }
        });
      }
      s.tools = await this.listTools(s.name, client);
      s.status = "connected";
      s.attempt = 0;
      this.changed();
    } catch (e) {
      if (this.stopped || s.generation !== generation) return;
      const msg = formatMcpError(e, this.effectiveConfig(s));
      s.revoked = s.transport === "http" && isAuthRevocationError(e);
      s.status = "error";
      s.error = (s.revoked ? "authorization failed / revoked: " : "") + msg + (stderrTail ? ` (${stderrTail.trim().split("\n").pop()})` : "");
      s.tools = [];
      await this.teardown(s, !!s.revoked);
      this.changed();
      this.schedule(s);
    }
  }

  private async listTools(server: string, client: Client): Promise<McpTool[]> {
    const out: McpTool[] = [];
    const used = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined);
      for (const t of page.tools) {
        let name = mcpToolName(server, t.name);
        for (let i = 2; used.has(name); i++) name = name.slice(0, 64 - String(i).length - 1) + "_" + i;
        used.add(name);
        const schema: Record<string, unknown> = { ...(t.inputSchema as Record<string, unknown>) };
        delete schema.$schema;
        if (schema.type !== "object") schema.type = "object";
        out.push({ name, remote: t.name, description: t.description, inputSchema: schema });
      }
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  }

  private schedule(s: ServerState): void {
    if (this.stopped || s.timer || s.revoked) return;
    const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** s.attempt);
    s.attempt++;
    s.timer = setTimeout(() => {
      s.timer = undefined;
      void this.teardown(s, false).then(() => this.connect(s));
    }, delay);
    s.timer.unref?.();
  }

  private async teardown(s: ServerState, clearTimer = true): Promise<void> {
    if (clearTimer && s.timer) {
      clearTimeout(s.timer);
      s.timer = undefined;
    }
    const client = s.client;
    const closeTransport = s.closeTransport;
    // Retire the old client first, so its onclose (fired by close() below) is ignored.
    s.generation++;
    s.client = undefined;
    s.closeTransport = undefined;
    // Client.close() closes the transport; for stdio that ends stdin, then SIGTERM/SIGKILL the child.
    if (client) await client.close().catch(() => {});
    else if (closeTransport) await closeTransport().catch(() => {});
    if (this.stopped && s.status !== "disabled") {
      s.status = "error";
      s.error = "stopped";
    }
  }
}

function cap(s: string): string {
  if (Buffer.byteLength(s, "utf8") <= MCP_RESULT_CAP) return s;
  const buf = Buffer.from(s, "utf8").subarray(0, MCP_RESULT_CAP);
  return buf.toString("utf8").replace(/�$/, "") + "\n[truncated to 32 KB]";
}
