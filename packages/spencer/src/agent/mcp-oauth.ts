/**
 * OAuth sign-in for HTTP MCP servers (MCP authorization spec: discovery, dynamic client registration, PKCE).
 *
 * The owner starts a sign-in on the MCP servers page; the browser comes back to the daemon's own
 * `/mcp-oauth/callback`, and the tokens are kept in `<dataDir>/mcp-oauth.json` (mode 0600), never in config.json.
 * Background connections use a non-interactive provider: it sends the saved token, refreshes it when the server
 * gave a refresh token, and otherwise reports that a new sign-in is needed (it never opens anything itself).
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auth, type OAuthClientProvider, type OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";

/** Warn this long before an access token that cannot be refreshed runs out. */
export const OAUTH_EXPIRING_MS = 3 * 24 * 60 * 60 * 1000;
const PENDING_TTL_MS = 15 * 60 * 1000;
const FILE = "mcp-oauth.json";

interface Entry {
  /** The server URL the client and tokens belong to; a different URL drops them. */
  serverUrl: string;
  redirectUrl?: string;
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  /** Epoch ms when the access token runs out, from `expires_in`. */
  expiresAt?: number;
  discovery?: OAuthDiscoveryState;
}

export interface OAuthAuthInfo {
  signedIn: boolean;
  expiresAt?: number;
  refreshable: boolean;
}

export class McpOAuthStore {
  private file: string;
  private data: Record<string, Entry> = {};

  constructor(dataDir: string) {
    this.file = join(dataDir, FILE);
    if (existsSync(this.file)) {
      try {
        const raw = JSON.parse(readFileSync(this.file, "utf8")) as { servers?: Record<string, Entry> };
        if (raw && typeof raw.servers === "object" && raw.servers) this.data = raw.servers;
      } catch {
        this.data = {};
      }
    }
  }

  get(name: string, serverUrl: string): Entry | undefined {
    const e = Object.hasOwn(this.data, name) ? this.data[name] : undefined;
    return e && e.serverUrl === serverUrl ? e : undefined;
  }

  update(name: string, serverUrl: string, patch: Partial<Entry>): void {
    const cur = this.get(name, serverUrl) ?? { serverUrl };
    const next: Entry = { ...cur, ...patch, serverUrl };
    for (const k of Object.keys(next) as (keyof Entry)[]) if (next[k] === undefined) delete next[k];
    this.data[name] = next;
    this.save();
  }

  delete(name: string): void {
    if (!Object.hasOwn(this.data, name)) return;
    delete this.data[name];
    this.save();
  }

  info(name: string, serverUrl: string): OAuthAuthInfo {
    const e = this.get(name, serverUrl);
    return { signedIn: !!e?.tokens?.access_token, ...(e?.expiresAt ? { expiresAt: e.expiresAt } : {}), refreshable: !!e?.tokens?.refresh_token };
  }

  /** The current access token, for side channels (MCP Events) that open their own connection. */
  accessToken(name: string, serverUrl: string): string | undefined {
    return this.get(name, serverUrl)?.tokens?.access_token;
  }

  private save(): void {
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ servers: this.data }, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

function clientMetadata(redirectUrl: string | undefined): OAuthClientMetadata {
  return {
    client_name: "Spencer",
    redirect_uris: redirectUrl ? [redirectUrl] : [],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

/** Provider for one server. `login` set: an interactive sign-in that ignores saved tokens; unset: background use. */
export class SpencerOAuthProvider implements OAuthClientProvider {
  authorizationUrl?: URL;
  private verifier?: string;
  private store: McpOAuthStore;
  private name: string;
  private serverUrl: string;
  private login?: { redirectUrl: string; state: string };

  constructor(store: McpOAuthStore, name: string, serverUrl: string, login?: { redirectUrl: string; state: string }) {
    this.store = store;
    this.name = name;
    this.serverUrl = serverUrl;
    this.login = login;
  }

  get redirectUrl(): string | undefined {
    return this.login?.redirectUrl ?? this.store.get(this.name, this.serverUrl)?.redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return clientMetadata(this.redirectUrl);
  }

  state(): string {
    return this.login?.state ?? "";
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    const e = this.store.get(this.name, this.serverUrl);
    // A client registered for another callback URL (the UI moved to another port) must register again.
    if (this.login && e?.redirectUrl !== this.login.redirectUrl) return undefined;
    return e?.client;
  }

  saveClientInformation(client: OAuthClientInformationMixed): void {
    this.store.update(this.name, this.serverUrl, { client, ...(this.login ? { redirectUrl: this.login.redirectUrl } : {}) });
  }

  tokens(): OAuthTokens | undefined {
    return this.login ? undefined : this.store.get(this.name, this.serverUrl)?.tokens;
  }

  saveTokens(tokens: OAuthTokens): void {
    const expiresAt = typeof tokens.expires_in === "number" && tokens.expires_in > 0 ? Date.now() + tokens.expires_in * 1000 : undefined;
    // A refresh response may leave out the refresh token: keep the one we have.
    const old = this.store.get(this.name, this.serverUrl)?.tokens;
    const merged = !tokens.refresh_token && old?.refresh_token && !this.login ? { ...tokens, refresh_token: old.refresh_token } : tokens;
    this.store.update(this.name, this.serverUrl, { tokens: merged, expiresAt });
  }

  redirectToAuthorization(url: URL): void {
    // Background connections never open a browser; the MCP servers page shows "Sign in" instead.
    if (this.login) this.authorizationUrl = url;
  }

  saveCodeVerifier(v: string): void {
    if (this.login) this.verifier = v;
  }

  codeVerifier(): string {
    if (!this.verifier) throw new Error("no sign-in in progress");
    return this.verifier;
  }

  saveDiscoveryState(discovery: OAuthDiscoveryState): void {
    this.store.update(this.name, this.serverUrl, { discovery });
  }

  discoveryState(): OAuthDiscoveryState | undefined {
    return this.store.get(this.name, this.serverUrl)?.discovery;
  }

  invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery"): void {
    if (scope === "verifier") this.verifier = undefined;
    const drop: Partial<Entry> = {};
    if (scope === "all" || scope === "client") drop.client = undefined;
    if (scope === "all" || scope === "tokens") Object.assign(drop, { tokens: undefined, expiresAt: undefined });
    if (scope === "all" || scope === "discovery") drop.discovery = undefined;
    // During a sign-in, keep the old tokens until the new ones arrive.
    if (this.login) {
      delete drop.tokens;
      delete drop.expiresAt;
    }
    if (Object.keys(drop).length) this.store.update(this.name, this.serverUrl, drop);
  }
}

interface Pending {
  name: string;
  serverUrl: string;
  provider: SpencerOAuthProvider;
  at: number;
}

/** Interactive sign-ins in progress, keyed by the OAuth `state`. */
export class McpOAuthLogins {
  private pending = new Map<string, Pending>();
  private store: McpOAuthStore;

  constructor(store: McpOAuthStore) {
    this.store = store;
  }

  /** Start a sign-in. Returns the URL to open, or `authorized` when the server needs no browser step. */
  async start(name: string, serverUrl: string, redirectUrl: string): Promise<{ authorizationUrl?: string; authorized?: boolean }> {
    this.prune();
    for (const [k, p] of this.pending) if (p.name === name) this.pending.delete(k);
    const state = randomBytes(24).toString("base64url");
    const provider = new SpencerOAuthProvider(this.store, name, serverUrl, { redirectUrl, state });
    const result = await auth(provider, { serverUrl });
    if (result === "AUTHORIZED") return { authorized: true };
    if (!provider.authorizationUrl) throw new Error("the server did not give a sign-in URL");
    this.pending.set(state, { name, serverUrl, provider, at: Date.now() });
    return { authorizationUrl: provider.authorizationUrl.toString() };
  }

  /** Finish a sign-in from the browser callback. Returns the server name. */
  async finish(state: string, code: string): Promise<string> {
    this.prune();
    const p = this.pending.get(state);
    if (!p) throw new Error("This sign-in link is unknown or expired. Start the sign-in again on the MCP servers page.");
    this.pending.delete(state);
    const result = await auth(p.provider, { serverUrl: p.serverUrl, authorizationCode: code });
    if (result !== "AUTHORIZED") throw new Error("the server did not accept the sign-in");
    return p.name;
  }

  /** The server a pending sign-in belongs to (for error pages). */
  serverFor(state: string): string | undefined {
    return this.pending.get(state)?.name;
  }

  cancel(state: string): void {
    this.pending.delete(state);
  }

  private prune(): void {
    const now = Date.now();
    for (const [k, p] of this.pending) if (now - p.at > PENDING_TTL_MS) this.pending.delete(k);
  }
}
