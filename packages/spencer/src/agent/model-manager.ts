/**
 * The model Spencer thinks with, chosen and signed in from the web UI's Model page:
 *
 *  - builds the pi-ai `Models` from config.json's `model` (models.ts), and rebuilds it live when the owner
 *    switches model or signs in, so no restart is needed;
 *  - runs "Sign in with GitHub" (Copilot device flow) and "use my Copilot CLI sign-in", saving the result in
 *    `<dataDir>/secrets/credentials.json`;
 *  - reports all of it as `ModelStatus` (GET /api/model and `model` events).
 */
import type { Models } from "@earendil-works/pi-ai";
import { createHash } from "node:crypto";
import { rememberableCustomProviderSetup, type CustomProviderSetup, type ModelConfig, type ThinkingLevel } from "../config.ts";
import type { CoreServices, LoginState, ModelProviderOption, ModelStatus, ProviderAuthOptions, SetModelOptions } from "../contracts.ts";
import {
  COPILOT_PROVIDER,
  CopilotAuthError,
  PREFERRED_COPILOT_MODELS,
  connectCopilot,
  copilotCliAccounts,
  copilotCliToken,
  githubClientId,
  isCopilotCredential,
  pickCopilotModel,
  pollDeviceFlow,
  spencerCopilotProvider,
  startDeviceFlow,
  type CopilotCredential,
  type CopilotKeyring,
} from "./copilot.ts";
import { FileCredentialStore } from "./credentials.ts";
import { CustomModelsError, fetchCustomProviderModels, type DiscoveredCustomModel } from "./custom-models.ts";
import type { FakeBrainHooks } from "./fake-brain.ts";
import { defaultApiKeyEnvFor, loadBuiltinProvider, PICKER_PROVIDERS, setupModels, withExtraModel, type ModelSetup } from "./models.ts";
import { BUILTIN_PROVIDERS } from "./providers.ts";

const THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high"]);
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

class ModelError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Copilot's Claude models refuse requests with thinking turned off (they want "between_tools"), so a Copilot
 * Claude model gets "medium" unless the owner picked another level. Other Copilot models (like GPT-4o) respect
 * "off".
 */
function copilotModelConfig(modelId: string, thinking: string | undefined): ModelConfig {
  const needsThinking = /^claude-/i.test(modelId);
  const level = thinking && thinking !== "off" ? thinking : needsThinking ? "medium" : undefined;
  return { provider: COPILOT_PROVIDER, modelId, ...(level ? { thinking: level } : {}) } as ModelConfig;
}

/**
 * A short, one-way tag for a credential: enough to notice that it changed (so a model list is not reused for another
 * key), never enough to reveal it. It is only ever compared in memory, never logged, shown, or returned.
 */
function credentialTag(secret: string): string {
  return createHash("sha256").update(secret).digest("hex").slice(0, 12);
}

/** A URL the page may show: only one that is safe to remember (no user info, query string, or fragment). */
function displayableEndpoint(url: string | undefined): string | undefined {
  if (!url) return undefined;
  return rememberableCustomProviderSetup({ baseUrl: url, authMode: "keyless", ready: true })?.baseUrl;
}

function normalizeHttpUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new ModelError(400, "baseUrl must be a valid http(s) URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ModelError(400, "baseUrl must use http:// or https://");
  return raw.trim();
}

/** The last model list an OpenAI-compatible endpoint advertised, and the endpoint/credential it belongs to. */
interface CustomModelsCache {
  baseUrl: string;
  /** A fingerprint such as `saved`, `env:MY_KEY`, `keyless` — never the key itself. */
  auth: string;
  models: DiscoveredCustomModel[];
  modelsRefreshedAt?: number;
  modelsError?: string;
}

export interface ModelManagerOptions {
  core: CoreServices;
  name: () => string;
  fakeHooks?: FakeBrainHooks;
  log: (m: string) => void;
  /** The model changed: reconfigure every conversation. */
  onReload: () => Promise<void>;
  /** Automatically refresh Copilot's live model list in the background on startup (default true). */
  autoRefreshCopilot?: boolean;
  /** The Copilot CLI's config.json (tests; default `copilotCliConfigPath()`). */
  copilotCliConfig?: string;
  /** Keyring backend for Copilot CLI tokens (tests; default OS keyring when using the real config path). */
  copilotKeyring?: CopilotKeyring;
}

export class ModelManager {
  private opts: ModelManagerOptions;
  readonly credentials: FileCredentialStore;
  private setup: ModelSetup | undefined;
  /** The Conversations model, when it is set apart from the main one. */
  private convSetup: ModelSetup | undefined;
  private combined: Models | undefined;
  private catalog: { id: string; name: string; reasoning?: boolean }[] = [];
  private catalogs = new Map<string, { name: string; models: { id: string; name: string; reasoning?: boolean }[] }>();
  private savedKeys = new Set<string>();
  /** Bumped whenever the custom provider's saved key is written or removed; part of the discovery cache key. */
  private savedKeyGeneration = 0;
  /** Bumped whenever the custom endpoint setup or its credential changes; shown to the UI to spot a late answer. */
  private customSetupRevision = 0;
  private copilot: CopilotCredential | undefined;
  private copilotModelsError: string | undefined;
  private customCache: CustomModelsCache | undefined;
  private customRefresh: AbortController | undefined;
  private customSeq = 0;
  private refreshAbort: AbortController | undefined;
  private signIn: (LoginState & { abort?: AbortController }) | undefined;
  private stopped = false;

  constructor(opts: ModelManagerOptions) {
    this.opts = opts;
    this.credentials = new FileCredentialStore(opts.core.dataDir);
  }

  private clientId(): string | undefined {
    return githubClientId(this.opts.core.config().auth?.githubClientId);
  }

  private async ensureCatalog(providerId: string): Promise<{ name: string; models: { id: string; name: string; reasoning?: boolean }[] } | undefined> {
    const existing = this.catalogs.get(providerId);
    if (existing) return existing;
    const p = await loadBuiltinProvider(providerId).catch(() => undefined);
    if (!p) return undefined;
    const entry = {
      name: p.name || providerId,
      models: p.getModels().map((m) => ({ id: m.id, name: m.name, ...(m.reasoning ? { reasoning: true } : {}) })),
    };
    this.catalogs.set(providerId, entry);
    return entry;
  }

  async init(): Promise<void> {
    const saved = await this.credentials.read(COPILOT_PROVIDER);
    this.copilot = isCopilotCredential(saved) ? saved : undefined;
    const credList = await this.credentials.list();
    this.savedKeys = new Set(credList.filter((c) => c.type === "api_key").map((c) => c.providerId));
    const base = await loadBuiltinProvider(COPILOT_PROVIDER).catch(() => undefined);
    if (base) {
      this.catalog = spencerCopilotProvider(base, () => undefined)
        .getModels()
        .map((m) => ({ id: m.id, name: m.name, ...(m.reasoning ? { reasoning: true } : {}) }));
    }
    const toLoad = new Set(PICKER_PROVIDERS.filter((p) => !p.custom && p.id !== COPILOT_PROVIDER).map((p) => p.id));
    for (const m of [this.opts.core.config().model, this.opts.core.config().conversationModel]) {
      const prov = m?.provider;
      if (prov && prov !== "fake" && prov !== "openai-compatible" && prov !== COPILOT_PROVIDER && Object.hasOwn(BUILTIN_PROVIDERS, prov)) toLoad.add(prov);
    }
    await Promise.all([...toLoad].map((id) => this.ensureCatalog(id)));
    await this.build();
    if (this.copilot && this.opts.autoRefreshCopilot !== false) {
      void this.refreshCopilotModels({ silent: true });
    }
  }

  stop(): void {
    this.stopped = true;
    this.signIn?.abort?.abort(new Error("stopping"));
    this.refreshAbort?.abort(new Error("stopping"));
    this.customRefresh?.abort(new Error("stopping"));
  }

  models(): Models | undefined {
    return this.combined;
  }
  ref(): { provider: string; modelId: string } | undefined {
    return this.setup?.ref;
  }
  error(): string | undefined {
    return this.setup?.error;
  }
  /** The model Conversations channels run with: their own one if it is set and works, else the main one. */
  conversationRef(): { provider: string; modelId: string } | undefined {
    return this.convSetup?.ref ?? this.ref();
  }
  /** The reasoning effort that goes with `conversationRef()`. */
  conversationThinking(): string | undefined {
    const m = (this.convSetup?.ref ? this.opts.core.config().conversationModel : this.opts.core.config().model) as { thinking?: string } | undefined;
    return typeof m?.thinking === "string" ? m.thinking : undefined;
  }

  private async build(): Promise<void> {
    const opts = {
      name: this.opts.name,
      ...(this.opts.fakeHooks ? { fakeHooks: this.opts.fakeHooks } : {}),
      credentials: this.credentials,
      githubClientId: () => this.clientId(),
    };
    this.setup = await setupModels(this.opts.core.config().model, opts);
    if (this.setup.error) this.opts.log(`model not available: ${this.setup.error}`);
    const conv = this.opts.core.config().conversationModel;
    this.convSetup = conv ? await setupModels(conv, opts) : undefined;
    if (this.convSetup?.error) this.opts.log(`Conversations model not available (using the main model): ${this.convSetup.error}`);
    const ref = this.convSetup?.ref;
    const main = this.setup.ref;
    if (ref && main && ref.provider === main.provider && ref.modelId === main.modelId) {
      // The same model as the main one: its requests cannot be told apart, so it runs as the main model.
      const a = this.opts.core.config().model as { baseUrl?: string; apiKeyEnv?: string };
      const b = conv as { baseUrl?: string; apiKeyEnv?: string };
      if (a.baseUrl !== b.baseUrl || a.apiKeyEnv !== b.apiKeyEnv) {
        this.convSetup = { models: this.setup.models, error: "same provider and model as the main model but other settings; using the main model" };
        this.opts.log(`Conversations model not available: ${this.convSetup.error}`);
      }
      this.combined = this.setup.models;
      return;
    }
    this.combined = withExtraModel(this.setup.models, ref ? { models: this.convSetup!.models, ref } : undefined);
  }

  private async reload(opts: { rememberCustomSetup?: boolean; preserveCredentialed?: boolean; clearApiKeyEnv?: boolean } = {}): Promise<void> {
    await this.build();
    await this.opts.onReload();
    if (opts.rememberCustomSetup) {
      const model = this.opts.core.config().model;
      const setup = this.customSetupFromModel(model, !!this.setup?.ref, true, opts.preserveCredentialed, opts.clearApiKeyEnv);
      this.opts.core.saveCustomProvider?.(setup ?? null);
    }
    this.emit();
  }

  private customSetupFromModel(model: ModelConfig, ready: boolean, explicitlyConfigured = false, preserveCredentialed = false, clearApiKeyEnv = false): CustomProviderSetup | undefined {
    if (model.provider !== "openai-compatible") return undefined;
    const custom = model as Extract<ModelConfig, { provider: "openai-compatible" }>;
    const previous = this.opts.core.config().customProvider;
    const currentSetup = rememberableCustomProviderSetup({ baseUrl: custom.baseUrl, modelId: custom.modelId, authMode: "unavailable", ready: false });
    const sameEndpoint = previous?.baseUrl === currentSetup?.baseUrl;
    const hasLiteralKey = typeof custom.apiKey === "string" && custom.apiKey.trim().length > 0;
    const apiKeyEnv = clearApiKeyEnv ? undefined : custom.apiKeyEnv ?? (sameEndpoint && previous?.authMode === "credentialed" ? previous.apiKeyEnv : undefined);
    const authMode = hasLiteralKey
      ? "credentialed"
      : preserveCredentialed || apiKeyEnv || this.savedKeys.has("openai-compatible")
        ? "credentialed"
        : explicitlyConfigured
          ? "keyless"
          : sameEndpoint && previous?.authMode === "credentialed"
            ? "credentialed"
            : sameEndpoint && previous?.authMode === "keyless"
              ? "keyless"
              : !previous && !apiKeyEnv ? "keyless" : "unavailable";
    const missingEnvironmentKey = authMode === "credentialed" && !!apiKeyEnv && !!this.setup?.error?.includes(`environment variable ${apiKeyEnv}`);
    return rememberableCustomProviderSetup({
      baseUrl: custom.baseUrl,
      modelId: custom.modelId,
      ...(apiKeyEnv ? { apiKeyEnv } : {}),
      authMode,
      ready: ready || missingEnvironmentKey,
    });
  }

  private hasCustomCredentials(setup: CustomProviderSetup): boolean {
    if (setup.authMode === "keyless") return true;
    if (setup.authMode !== "credentialed") return false;
    if (this.savedKeys.has("openai-compatible") || Boolean(setup.apiKeyEnv && process.env[setup.apiKeyEnv])) return true;
    // A literal key in config.json for this same endpoint already works for inference; the page just cannot manage it.
    const model = this.opts.core.config().model as { provider: string; baseUrl?: string; apiKey?: string };
    return model.provider === "openai-compatible" && model.baseUrl === setup.baseUrl && !!model.apiKey?.trim();
  }

  private customSetupForSave(current: ModelConfig): CustomProviderSetup | undefined {
    return this.opts.core.config().customProvider ?? (current.provider === "openai-compatible" ? this.customSetupFromModel(current, !!this.setup?.ref) : undefined);
  }

  /**
   * The endpoint model discovery asks and a fingerprint of the credential it would use (never the key itself), so a
   * cached list is dropped as soon as the endpoint, the credential, or the way it authenticates changes.
   */
  private customEndpointState(): { baseUrl: string; auth: string; apiKey?: string; apiKeyEnv?: string } | undefined {
    const cfg = this.opts.core.config();
    const model = cfg.model as { provider: string; baseUrl?: string; apiKey?: string; apiKeyEnv?: string };
    const active = model.provider === "openai-compatible" ? model : undefined;
    const remembered = cfg.customProvider;
    const baseUrl = remembered?.baseUrl ?? active?.baseUrl;
    if (!baseUrl) return undefined;
    const apiKeyEnv = remembered ? (remembered.authMode === "credentialed" ? remembered.apiKeyEnv : undefined) : active?.apiKeyEnv;
    // The owner declared this endpoint keyless: send no credential at all. A key saved afterwards is newer and wins.
    if (remembered?.authMode === "keyless" && !this.savedKeys.has("openai-compatible")) return { baseUrl, auth: "keyless" };
    // A literal key in config.json belongs to the endpoint it was configured with: never send it to another one. When it
    // is this endpoint's, discovery uses exactly what inference uses (models.ts resolveKey reads the literal first), so
    // an advertised list never comes from a different credential than the one that runs the model.
    const literal = active?.apiKey?.trim();
    if (literal && active?.baseUrl === baseUrl) {
      return { baseUrl, auth: `literal:${credentialTag(literal)}`, apiKey: literal, ...(apiKeyEnv ? { apiKeyEnv } : {}) };
    }
    if (this.savedKeys.has("openai-compatible")) {
      return { baseUrl, auth: `saved:${this.savedKeyGeneration}`, ...(apiKeyEnv ? { apiKeyEnv } : {}) };
    }
    const envValue = apiKeyEnv ? process.env[apiKeyEnv]?.trim() : undefined;
    if (envValue) return { baseUrl, auth: `env:${apiKeyEnv}:${credentialTag(envValue)}`, apiKey: envValue, apiKeyEnv };
    return { baseUrl, auth: remembered || apiKeyEnv ? "unavailable" : "keyless", ...(apiKeyEnv ? { apiKeyEnv } : {}) };
  }

  /**
   * The remembered setup implied by the credential this endpoint actually resolves (the one discovery and inference
   * use), so a status or a remembered keyless state can never disagree with it.
   */
  private customSetupForState(baseUrl: string): CustomProviderSetup | undefined {
    const state = this.customEndpointState();
    if (!state || state.baseUrl !== baseUrl) return undefined;
    const previous = this.opts.core.config().customProvider;
    const keyless = state.auth === "keyless";
    const available = state.auth !== "unavailable";
    return rememberableCustomProviderSetup({
      baseUrl: state.baseUrl,
      ...(previous?.baseUrl === state.baseUrl && previous.modelId ? { modelId: previous.modelId } : {}),
      ...(state.apiKeyEnv && !keyless ? { apiKeyEnv: state.apiKeyEnv } : {}),
      authMode: keyless ? "keyless" : available || state.apiKeyEnv ? "credentialed" : "unavailable",
      ready: keyless || available,
    });
  }

  /** The advertised models for the current endpoint, when the cached list still belongs to it and its credential. */
  private customDiscovery(): { models: DiscoveredCustomModel[]; modelsRefreshedAt?: number; modelsError?: string } {
    const state = this.customEndpointState();
    const cache = this.customCache;
    if (!state || !cache || cache.baseUrl !== state.baseUrl || cache.auth !== state.auth) return { models: [] };
    return {
      models: cache.models,
      ...(cache.modelsRefreshedAt ? { modelsRefreshedAt: cache.modelsRefreshedAt } : {}),
      ...(cache.modelsError ? { modelsError: cache.modelsError } : {}),
    };
  }

  /**
   * Asks the configured OpenAI-compatible endpoint for its model list (`GET <baseUrl>/models`).
   *
   * Deliberate only: the Model page calls it when the owner picks this provider or presses Refresh. A response that
   * arrives after the endpoint or its credential changed is dropped, so it can never fill the picker with another
   * endpoint's models. A failure keeps the last list (if it was this endpoint's) and reports why.
   */
  async refreshCustomModels(): Promise<ModelStatus> {
    const state = this.customEndpointState();
    if (!state) throw new ModelError(409, "Add an OpenAI-compatible endpoint first.");
    if (state.auth === "unavailable") {
      throw new ModelError(409, "Set up access to this endpoint first: save an API key, name its environment variable, or mark it keyless.");
    }
    this.customRefresh?.abort(new Error("superseded"));
    const abort = new AbortController();
    this.customRefresh = abort;
    const seq = ++this.customSeq;
    const sameEndpoint = () => {
      const now = this.customEndpointState();
      return !!now && now.baseUrl === state.baseUrl && now.auth === state.auth;
    };
    try {
      // Reading the saved key is asynchronous: the owner may change the setup, replace the key, or stop Spencer in the
      // meantime. The request generation is registered first, so a change during the read both aborts and is noticed.
      const savedKey = state.auth.startsWith("saved:") ? await this.savedCustomKey() : undefined;
      if (this.stopped || abort.signal.aborted || seq !== this.customSeq || !sameEndpoint()) return this.status();
      const apiKey = savedKey ?? state.apiKey;
      const models = await fetchCustomProviderModels({ baseUrl: state.baseUrl, ...(apiKey ? { apiKey } : {}) }, { signal: abort.signal });
      if (this.stopped || abort.signal.aborted || seq !== this.customSeq || !sameEndpoint()) return this.status();
      this.customCache = { baseUrl: state.baseUrl, auth: state.auth, models, modelsRefreshedAt: Date.now() };
      this.opts.log(`OpenAI-compatible endpoint ${state.baseUrl} lists ${models.length} models`);
    } catch (e) {
      if (this.stopped || abort.signal.aborted || seq !== this.customSeq || !sameEndpoint()) return this.status();
      const message = e instanceof CustomModelsError ? e.message : `could not list this endpoint's models: ${e instanceof Error ? e.message : String(e)}`;
      const kept = this.customCache?.baseUrl === state.baseUrl && this.customCache.auth === state.auth ? this.customCache.models : [];
      this.customCache = { baseUrl: state.baseUrl, auth: state.auth, models: kept, modelsError: message };
      this.opts.log(`OpenAI-compatible model discovery failed: ${message}`);
    } finally {
      if (this.customRefresh === abort) this.customRefresh = undefined;
    }
    return this.status();
  }

  /**
   * Whether a request names a replacement credential for this endpoint. A clear does not: once the saved key or the
   * association is gone, a literal key wins in discovery and inference alike, so deleting it would only lose it.
   */
  private replacesCredential(opts: SetModelOptions, currentApiKeyEnv: string | undefined): boolean {
    const namedEnv = typeof opts.apiKeyEnv === "string" && opts.apiKeyEnv.trim() ? opts.apiKeyEnv.trim() : undefined;
    return !!opts.apiKey?.trim() || (namedEnv !== undefined && namedEnv !== currentApiKeyEnv);
  }

  /**
   * Reconciles the custom model configurations with the credential the owner just saved for this endpoint, without
   * changing which model is selected: a literal key or an environment association that the save replaced would keep
   * shadowing it, because models.ts resolveKey reads the literal and then the environment variable, independently of
   * the remembered setup. Both the main and the Conversations model are covered. Returns whether anything changed
   * (and therefore whether the runtime needs a rebuild).
   */
  private reconcileCustomCredential(
    baseUrl: string,
    change: { replace: boolean; keyless: boolean; clearEnv: boolean; apiKeyEnv?: string },
    skip?: "model" | "conversationModel",
  ): boolean {
    if (!change.replace && !change.keyless && !change.clearEnv) return false;
    const plan = (candidate: unknown): ModelConfig | undefined => {
      const current = candidate as (ModelConfig & { provider?: string; baseUrl?: string; apiKey?: string; apiKeyEnv?: string }) | undefined;
      if (!current || current.provider !== "openai-compatible" || current.baseUrl !== baseUrl) return undefined;
      const dropLiteral = (change.replace || change.keyless) && !!current.apiKey?.trim();
      // An explicit keyless setup or a cleared association both mean "no environment variable", whatever is saved.
      const nextEnv = change.keyless || change.clearEnv ? undefined : change.apiKeyEnv ?? current.apiKeyEnv;
      if (!dropLiteral && nextEnv === current.apiKeyEnv) return undefined;
      const next = { ...current } as ModelConfig & { apiKey?: string; apiKeyEnv?: string };
      // Clearing an association says nothing about a literal key: it stays unless the credential was really replaced.
      if (dropLiteral) delete next.apiKey;
      if (nextEnv) next.apiKeyEnv = nextEnv;
      else delete next.apiKeyEnv;
      return next;
    };

    const config = this.opts.core.config();
    const nextMain = skip === "model" ? undefined : plan(config.model);
    const nextConversation = skip === "conversationModel" ? undefined : plan(config.conversationModel);
    if (nextMain && this.opts.core.saveModel) this.opts.core.saveModel(nextMain);
    if (nextConversation && this.opts.core.saveConversationModel) this.opts.core.saveConversationModel(nextConversation);
    const changed = [nextMain, nextConversation].filter(Boolean).length;
    if (changed) {
      this.opts.log(
        `aligned ${changed === 2 ? "the active and Conversations models" : "a model"} with the credential just saved, ` +
          "so a literal key or environment association cannot shadow it",
      );
    }
    return changed > 0;
  }

  private async savedCustomKey(): Promise<string | undefined> {
    const saved = await this.credentials.read("openai-compatible");
    // Trimmed, because HTTP strips surrounding whitespace from the header: the header and the echo filter must agree.
    return saved?.type === "api_key" && typeof saved.key === "string" && saved.key.trim() ? saved.key.trim() : undefined;
  }

  /**
   * The custom endpoint or its credential changed: drop the list it produced and ignore any answer still in flight, so
   * the previous endpoint's or account's models cannot outlive or outrun the change.
   */
  private forgetCustomModels(): void {
    this.customCache = undefined;
    this.customRefresh?.abort(new Error("custom provider setup changed"));
    this.customRefresh = undefined;
    this.customSeq++;
    this.customSetupRevision++;
  }

  /** A saved key for the custom provider was written or removed. */
  private customKeyChanged(): void {
    this.savedKeyGeneration++;
    this.forgetCustomModels();
  }

  private emit(): void {
    if (this.stopped) return;
    this.opts.core.events.emit({ type: "model", model: this.status() });
  }

  private copilotModels(): { id: string; name: string; reasoning?: boolean }[] {
    const byId = new Map(this.catalog.map((m) => [m.id, m]));
    const rank = (id: string) => {
      const i = PREFERRED_COPILOT_MODELS.indexOf(id);
      return i === -1 ? Number.MAX_SAFE_INTEGER : i;
    };
    const sortPref = (list: { id: string; name: string; reasoning?: boolean }[]) =>
      [...list].sort((a, b) => rank(a.id) - rank(b.id));

    const discovered = this.copilot?.availableModels;
    if (discovered?.length) {
      return sortPref(
        discovered.map((d) => byId.get(d.id) ?? { id: d.id, name: d.name || d.id, ...(d.reasoning ? { reasoning: true } : {}) }),
      );
    }
    const ids = this.copilot?.availableModelIds;
    if (ids?.length) {
      return sortPref(ids.map((id) => byId.get(id) ?? { id, name: id }));
    }
    return this.catalog;
  }

  private providerOptions(...configured: ({ provider: string; apiKeyEnv?: string } | undefined)[]): ModelProviderOption[] {
    const cur = configured[0]!;
    const list: ModelProviderOption[] = PICKER_PROVIDERS.map((p) => {
      if (p.id === COPILOT_PROVIDER) {
        return { id: p.id, name: p.name, models: this.copilot ? this.copilotModels() : [] };
      }
      if (p.custom) {
        const customSetup = this.opts.core.config().customProvider ?? (cur.provider === p.id
          ? this.customSetupFromModel(this.opts.core.config().model, !!this.setup?.ref)
          : undefined);
        const status = customSetup ? { ...customSetup, ready: customSetup.ready && this.hasCustomCredentials(customSetup) } : undefined;
        const envName = status?.apiKeyEnv ?? (cur.provider === p.id ? cur.apiKeyEnv : undefined);
        const discovery = this.customDiscovery();
        return {
          id: p.id,
          name: p.name,
          custom: true,
          ...(status ? { customSetup: status } : {}),
          hasEnvKey: envName ? Boolean(process.env[envName]) : false,
          hasSavedKey: this.savedKeys.has(p.id),
          setupRevision: this.customSetupRevision,
          models: discovery.models,
          ...(discovery.modelsRefreshedAt ? { modelsRefreshedAt: discovery.modelsRefreshedAt } : {}),
          ...(discovery.modelsError ? { modelsError: discovery.modelsError } : {}),
        };
      }
      const envName = cur.provider === p.id && cur.apiKeyEnv ? cur.apiKeyEnv : p.defaultApiKeyEnv;
      return {
        id: p.id,
        name: p.name,
        ...(p.defaultApiKeyEnv ? { defaultApiKeyEnv: p.defaultApiKeyEnv } : {}),
        hasEnvKey: envName ? Boolean(process.env[envName]) : false,
        hasSavedKey: this.savedKeys.has(p.id),
        models: this.catalogs.get(p.id)?.models ?? [],
      };
    });
    // Providers set in config.json that the picker does not offer (the main model's, then the Conversations model's).
    for (const c of configured) {
      if (!c?.provider || c.provider === "fake" || list.some((p) => p.id === c.provider)) continue;
      const cat = this.catalogs.get(c.provider);
      list.push({
        id: c.provider,
        name: cat?.name ?? c.provider,
        ...(c.apiKeyEnv ? { defaultApiKeyEnv: c.apiKeyEnv, hasEnvKey: Boolean(process.env[c.apiKeyEnv]) } : {}),
        hasSavedKey: this.savedKeys.has(c.provider),
        models: cat?.models ?? [],
      });
    }
    return list;
  }

  status(): ModelStatus {
    const m = this.opts.core.config().model as {
      provider: string;
      modelId?: string;
      thinking?: ThinkingLevel;
      baseUrl?: string;
      apiKeyEnv?: string;
    };
    const c = this.copilot;
    const signIn = this.signIn ? (({ abort: _a, ...rest }) => rest)(this.signIn) : undefined;
    return {
      provider: m.provider,
      ...(m.modelId ? { modelId: m.modelId } : {}),
      ...(m.thinking ? { thinking: m.thinking } : {}),
      ...(m.provider === "openai-compatible"
        ? displayableEndpoint(m.baseUrl)
          ? { baseUrl: displayableEndpoint(m.baseUrl) }
          : {}
        : m.baseUrl
          ? { baseUrl: m.baseUrl }
          : {}),
      ...(m.apiKeyEnv ? { apiKeyEnv: m.apiKeyEnv } : {}),
      ready: !!this.setup?.ref,
      ...(this.setup?.error ? { error: this.setup.error } : {}),
      providers: this.providerOptions(m, this.opts.core.config().conversationModel as { provider: string; apiKeyEnv?: string } | undefined),
      copilot: {
        connected: !!c,
        ...(c ? { login: c.login, via: c.source, ...(c.plan ? { plan: c.plan } : {}) } : {}),
        models: c ? this.copilotModels().map(({ id, name }) => ({ id, name })) : [],
        ...(c?.modelsRefreshedAt ? { modelsRefreshedAt: c.modelsRefreshedAt } : {}),
        ...(this.copilotModelsError ? { modelsError: this.copilotModelsError } : {}),
        deviceLogin: !!this.clientId(),
        cliAccounts: copilotCliAccounts(this.opts.copilotCliConfig, this.opts.copilotKeyring),
        ...(signIn ? { signIn } : {}),
      },
      ...this.conversationStatus(),
    };
  }

  private conversationStatus(): Pick<ModelStatus, "conversation"> {
    const c = this.opts.core.config().conversationModel as
      | { provider: string; modelId?: string; thinking?: ThinkingLevel; baseUrl?: string; apiKeyEnv?: string }
      | undefined;
    if (!c) return {};
    return {
      conversation: {
        provider: c.provider,
        ...(c.modelId ? { modelId: c.modelId } : {}),
        ...(c.thinking ? { thinking: c.thinking } : {}),
        ...(c.provider === "openai-compatible"
          ? displayableEndpoint(c.baseUrl)
            ? { baseUrl: displayableEndpoint(c.baseUrl) }
            : {}
          : c.baseUrl
            ? { baseUrl: c.baseUrl }
            : {}),
        ...(c.apiKeyEnv ? { apiKeyEnv: c.apiKeyEnv } : {}),
        ready: !!this.convSetup?.ref,
        ...(this.convSetup?.error ? { error: this.convSetup.error } : {}),
      },
    };
  }

  async setProviderAuth(provider: string, opts: ProviderAuthOptions = {}): Promise<ModelStatus> {
    if (typeof provider !== "string" || !provider.trim()) throw new ModelError(400, "provider is required");
    const prov = provider.trim();
    if (prov === COPILOT_PROVIDER) throw new ModelError(409, "Use the GitHub Copilot sign-in controls to manage this provider.");
    const isCustom = prov === "openai-compatible";
    if (!isCustom && !Object.hasOwn(BUILTIN_PROVIDERS, prov)) throw new ModelError(400, `unknown model provider "${prov}"`);
    if (!isCustom && (opts.baseUrl !== undefined || opts.apiKeyEnv !== undefined || opts.clearApiKeyEnv !== undefined)) {
      throw new ModelError(400, "endpoint settings are only supported for openai-compatible");
    }
    if (opts.apiKey !== undefined && typeof opts.apiKey !== "string") throw new ModelError(400, "apiKey must be a string");
    if (opts.clearApiKey !== undefined && typeof opts.clearApiKey !== "boolean") throw new ModelError(400, "clearApiKey must be a boolean");
    if (opts.clearApiKey && opts.apiKey?.trim()) throw new ModelError(400, "apiKey and clearApiKey cannot be used together");
    if (opts.clearApiKeyEnv !== undefined && typeof opts.clearApiKeyEnv !== "boolean") throw new ModelError(400, "clearApiKeyEnv must be a boolean");
    if (opts.baseUrl !== undefined && typeof opts.baseUrl !== "string") throw new ModelError(400, "baseUrl must be a string");

    let apiKeyEnv: string | undefined;
    if (opts.apiKeyEnv !== undefined && opts.apiKeyEnv.trim() !== "") {
      apiKeyEnv = opts.apiKeyEnv.trim();
      if (!ENV_NAME_RE.test(apiKeyEnv)) throw new ModelError(400, "apiKeyEnv must be an environment variable name");
    }
    const baseUrl = opts.baseUrl?.trim() ? normalizeHttpUrl(opts.baseUrl) : undefined;
    const config = this.opts.core.config();
    const current = config.model as ModelConfig & { provider: string; baseUrl?: string };
    const conversation = config.conversationModel;
    let existingCustom: CustomProviderSetup | undefined;
    let savedBaseUrl: string | undefined;

    if (isCustom) {
      if (!this.opts.core.saveCustomProvider) throw new ModelError(501, "this Spencer cannot save custom provider setup");
      existingCustom = this.opts.core.config().customProvider ?? (current.provider === prov ? this.customSetupFromModel(current, !!this.setup?.ref) : undefined);
      savedBaseUrl = baseUrl ?? existingCustom?.baseUrl ?? (current.provider === prov ? current.baseUrl : undefined);
      if (!savedBaseUrl) throw new ModelError(400, 'baseUrl is required for "openai-compatible" setup');
      if (!rememberableCustomProviderSetup({ baseUrl: savedBaseUrl, authMode: "unavailable", ready: false })) {
        throw new ModelError(400, "custom endpoint URL cannot be remembered; remove userinfo, query strings, or fragments");
      }
    } else if (opts.clearApiKeyEnv !== undefined || opts.apiKeyEnv !== undefined) {
      throw new ModelError(400, "apiKeyEnv options are only supported for openai-compatible");
    }

    const key = opts.apiKey?.trim();
    let credentialChanged = false;
    if (opts.clearApiKey) {
      if (this.savedKeys.has(prov)) {
        await this.credentials.delete(prov);
        this.savedKeys.delete(prov);
        credentialChanged = true;
      }
    } else if (key) {
      await this.credentials.modify(prov, async () => ({ type: "api_key", key }));
      this.savedKeys.add(prov);
      credentialChanged = true;
    }
    if (credentialChanged && prov === "openai-compatible") this.customKeyChanged();

    if (isCustom) {
      const sameEndpoint = existingCustom?.baseUrl === savedBaseUrl;
      const envName = opts.clearApiKeyEnv === true ? undefined : apiKeyEnv ?? (sameEndpoint ? existingCustom?.apiKeyEnv : undefined);
      const hasSavedKey = this.savedKeys.has(prov);
      const hasEnvKey = !!envName && !!process.env[envName];
      const explicitlyKeyless = opts.clearApiKeyEnv === true && !hasSavedKey && !envName;
      const preserveKeyless = opts.clearApiKeyEnv !== true && sameEndpoint && existingCustom?.authMode === "keyless" && !hasSavedKey && !envName;
      const active = this.opts.core.config().model as { provider?: string; baseUrl?: string; apiKey?: string };
      const survivingLiteral = active.provider === "openai-compatible" && active.baseUrl === savedBaseUrl && !!active.apiKey?.trim();
      const authMode = explicitlyKeyless || preserveKeyless
        ? "keyless"
        : hasSavedKey || envName || survivingLiteral ? "credentialed" : "unavailable";
      const setup = rememberableCustomProviderSetup({
        baseUrl: savedBaseUrl,
        ...(sameEndpoint && existingCustom?.modelId ? { modelId: existingCustom.modelId } : {}),
        ...(authMode === "credentialed" && envName ? { apiKeyEnv: envName } : {}),
        authMode,
        // A literal key that survived the save still authenticates this endpoint, so it stays selectable and refreshable.
        ready: authMode === "keyless" || (authMode === "credentialed" && (hasSavedKey || hasEnvKey || survivingLiteral)),
      });
      if (!setup) throw new ModelError(400, "invalid custom provider setup");
      const changedSetup = existingCustom?.baseUrl !== setup.baseUrl || existingCustom?.authMode !== setup.authMode || existingCustom?.apiKeyEnv !== setup.apiKeyEnv;
      this.opts.core.saveCustomProvider!(setup);
      // The owner just said what this endpoint's credential is, so a literal key in config.json for the same endpoint
      // must not keep shadowing it (models.ts resolveKey reads the literal first, and so does discovery).
      const endpointUrl = savedBaseUrl;
      if (!endpointUrl) throw new ModelError(400, 'baseUrl is required for "openai-compatible" setup');
      const reconciled = this.reconcileCustomCredential(endpointUrl, {
        replace: this.replacesCredential(opts, existingCustom?.apiKeyEnv),
        keyless: explicitlyKeyless,
        clearEnv: opts.clearApiKeyEnv === true,
        ...(apiKeyEnv ? { apiKeyEnv } : {}),
      });
      if (reconciled) credentialChanged = true;
      if (changedSetup) this.forgetCustomModels();
    }

    if (credentialChanged && (current.provider === prov || conversation?.provider === prov)) {
      await this.build();
      await this.opts.onReload();
    }
    this.emit();
    return this.status();
  }

  async setModel(provider: string, modelId: string, opts: SetModelOptions = {}): Promise<ModelStatus> {
    const current = this.opts.core.config().model;
    const hadSavedCustomKey = this.savedKeys.has("openai-compatible");
    const next = await this.modelConfig(provider, modelId, opts, current);
    const clearedCustomKey = provider === "openai-compatible" && opts.clearApiKey === true && hadSavedCustomKey;
    const customProvider = provider === "openai-compatible"
      ? this.customSetupFromModel(next, false, true, clearedCustomKey, opts.clearApiKeyEnv === true)
      : this.customSetupForSave(current);
    const discoveryBefore = this.customEndpointState();
    this.save(next, customProvider ?? null);
    if (provider === "openai-compatible") {
      // The credential is shared by both models on this endpoint, so the other one must not keep shadowing it.
      const switched = next as Extract<ModelConfig, { provider: "openai-compatible" }>;
      this.reconcileCustomCredential(switched.baseUrl, {
        replace: this.replacesCredential(opts, (current as { apiKeyEnv?: string }).apiKeyEnv),
        keyless: customProvider?.authMode === "keyless",
        clearEnv: opts.clearApiKeyEnv === true,
        ...(customProvider?.apiKeyEnv ? { apiKeyEnv: customProvider.apiKeyEnv } : {}),
      }, "model");
    }
    const discoveryAfter = this.customEndpointState();
    // Any change of the endpoint or of the credential discovery would use invalidates the list and answers in flight,
    // including a Switch away from a literal-key custom model (its literal stops applying to the endpoint).
    if (discoveryBefore?.baseUrl !== discoveryAfter?.baseUrl || discoveryBefore?.auth !== discoveryAfter?.auth) {
      this.forgetCustomModels();
    }
    await this.reload(provider === "openai-compatible" ? {
      rememberCustomSetup: true,
      preserveCredentialed: clearedCustomKey,
      clearApiKeyEnv: opts.clearApiKeyEnv === true,
    } : undefined);
    return this.status();
  }

  /** The model Conversations channels use; `provider: null` goes back to the main model. */
  async setConversationModel(provider: string | null, modelId: string, opts: SetModelOptions = {}): Promise<ModelStatus> {
    if (!this.opts.core.saveConversationModel) throw new ModelError(501, "this Spencer cannot change its model at runtime");
    if (provider === null) {
      this.opts.core.saveConversationModel(undefined);
    } else {
      const cfg = this.opts.core.config();
      const current = cfg.conversationModel;
      const next = await this.modelConfig(provider, modelId, opts, cfg.conversationModel ?? cfg.model);
      this.opts.core.saveConversationModel(next);
      if (provider === "openai-compatible") {
        const switched = next as Extract<ModelConfig, { provider: "openai-compatible" }> & { apiKey?: string };
        const discoveryBefore = this.customEndpointState();
        const replaced = this.replacesCredential(opts, (current as { apiKeyEnv?: string } | undefined)?.apiKeyEnv);
        // The endpoint's remembered setup is shared with the main model: a credential named here must reach discovery
        // too, or a remembered keyless or old association would decide what discovery sends.
        if (replaced || opts.clearApiKey === true || opts.clearApiKeyEnv === true) {
          // A credential named by this request is what inference for this model will use, so it decides the setup. A
          // clear leaves the endpoint state authoritative, because it can see a surviving main-model literal.
          const setup = replaced
            ? this.customSetupFromModel(
                switched,
                !!switched.apiKey?.trim() || (!!switched.apiKeyEnv && !!process.env[switched.apiKeyEnv]) || this.savedKeys.has("openai-compatible"),
                true,
                false,
                opts.clearApiKeyEnv === true,
              )
            : this.customSetupForState(switched.baseUrl);
          if (setup) this.opts.core.saveCustomProvider?.(setup);
        }
        // Same shared credential as the main model: a replacement here must not leave a literal key shadowing it.
        this.reconcileCustomCredential(switched.baseUrl, {
          replace: replaced,
          keyless: false,
          clearEnv: opts.clearApiKeyEnv === true,
          ...(switched.apiKeyEnv ? { apiKeyEnv: switched.apiKeyEnv } : {}),
        }, "conversationModel");
        const discoveryAfter = this.customEndpointState();
        if (discoveryBefore?.auth !== discoveryAfter?.auth) this.forgetCustomModels();
      }
    }
    await this.reload();
    return this.status();
  }

  /** Validate a model choice and turn it into its config (saving or clearing an API key on the way). */
  private async modelConfig(provider: string, modelId: string, opts: SetModelOptions, currentConfig: ModelConfig): Promise<ModelConfig> {
    if (typeof provider !== "string" || typeof modelId !== "string" || !provider.trim() || !modelId.trim()) {
      throw new ModelError(400, "provider and modelId are required");
    }
    const prov = provider.trim();
    const mid = modelId.trim();
    if (opts.clearApiKeyEnv !== undefined && typeof opts.clearApiKeyEnv !== "boolean") throw new ModelError(400, "clearApiKeyEnv must be a boolean");
    if (opts.clearApiKeyEnv === true && prov !== "openai-compatible") throw new ModelError(400, "clearApiKeyEnv is only supported for openai-compatible");
    if (opts.thinking !== undefined && !THINKING_LEVELS.has(opts.thinking)) {
      throw new ModelError(400, `thinking must be one of ${[...THINKING_LEVELS].join(", ")}`);
    }
    let apiKeyEnv: string | undefined;
    if (opts.apiKeyEnv !== undefined && opts.apiKeyEnv.trim() !== "") {
      apiKeyEnv = opts.apiKeyEnv.trim();
      if (!ENV_NAME_RE.test(apiKeyEnv)) throw new ModelError(400, "apiKeyEnv must be an environment variable name");
    }
    const baseUrl = opts.baseUrl !== undefined && opts.baseUrl.trim() !== "" ? normalizeHttpUrl(opts.baseUrl) : undefined;
    const current = currentConfig as ModelConfig & {
      modelId?: string;
      thinking?: ThinkingLevel;
      baseUrl?: string;
      apiKeyEnv?: string;
    };

    const updateKey = async (target: string): Promise<boolean> => {
      if (opts.clearApiKey) {
        const existed = this.savedKeys.has(target);
        await this.credentials.delete(target);
        this.savedKeys.delete(target);
        return existed;
      }
      if (typeof opts.apiKey === "string" && opts.apiKey.trim()) {
        await this.credentials.modify(target, async () => ({ type: "api_key", key: opts.apiKey!.trim() }));
        this.savedKeys.add(target);
        return true;
      }
      return false;
    };
    // A new or removed key for the custom provider makes the old account's advertised list wrong.
    const replaceKey = async (target: string) => {
      if (await updateKey(target) && target === "openai-compatible") this.customKeyChanged();
    };

    const hadSavedKey = this.savedKeys.has(prov);
    let next: ModelConfig;
    if (prov === COPILOT_PROVIDER) {
      if (!this.copilot) throw new ModelError(409, "Sign in to GitHub Copilot first.");
      if (!this.copilotModels().some((m) => m.id === mid)) throw new ModelError(400, `GitHub Copilot has no model "${mid}" for @${this.copilot.login}`);
      const thinking = opts.thinking ?? (current.provider === COPILOT_PROVIDER ? current.thinking : undefined);
      next = copilotModelConfig(mid, thinking);
    } else if (prov === "openai-compatible") {
      const url = baseUrl ?? (current.provider === "openai-compatible" ? current.baseUrl : undefined);
      if (!url) throw new ModelError(400, 'baseUrl is required for "openai-compatible"');
      await replaceKey(prov);
      const remembered = this.opts.core.config().customProvider;
      const rememberedKeyless = remembered?.baseUrl === url && remembered.authMode === "keyless";
      const env = opts.clearApiKeyEnv === true
        ? undefined
        : apiKeyEnv ?? (rememberedKeyless ? undefined :
          (current.provider === "openai-compatible" && current.baseUrl === url ? current.apiKeyEnv : undefined) ??
          (remembered?.baseUrl === url ? remembered.apiKeyEnv : undefined));
      const thinking = opts.thinking ?? (current.provider === "openai-compatible" ? current.thinking : undefined);
      // A literal key in config.json stays with its endpoint when switching models, unless this call names a
      // replacement (a new saved key, an env var, or clearing them): then the literal must go, or inference would keep
      // using it while discovery and the page use the new credential.
      const currentEnv = current.provider === "openai-compatible" && current.baseUrl === url ? current.apiKeyEnv : undefined;
      const replaceCredential = this.replacesCredential(opts, currentEnv);
      const literalKey = current.provider === "openai-compatible" && current.baseUrl === url && !replaceCredential
        ? (current as { apiKey?: string }).apiKey
        : undefined;
      next = {
        provider: "openai-compatible",
        baseUrl: url,
        modelId: mid,
        ...(literalKey ? { apiKey: literalKey } : {}),
        ...(env ? { apiKeyEnv: env } : {}),
        ...(thinking && thinking !== "off" ? { thinking } : {}),
      };
    } else if (Object.hasOwn(BUILTIN_PROVIDERS, prov)) {
      const cat = await this.ensureCatalog(prov);
      if (!cat) throw new ModelError(400, `unknown model provider "${prov}"`);
      if (!cat.models.some((m) => m.id === mid)) throw new ModelError(400, `provider "${prov}" has no model "${mid}"`);
      await replaceKey(prov);
      const defEnv = defaultApiKeyEnvFor(prov);
      const env = apiKeyEnv ?? (current.provider === prov ? current.apiKeyEnv : undefined) ?? (this.savedKeys.has(prov) ? undefined : defEnv);
      const url = baseUrl ?? (current.provider === prov && opts.baseUrl === undefined ? current.baseUrl : undefined);
      const thinking = opts.thinking ?? (current.provider === prov ? current.thinking : undefined);
      next = {
        provider: prov,
        modelId: mid,
        ...(env ? { apiKeyEnv: env } : {}),
        ...(url ? { baseUrl: url } : {}),
        ...(thinking && thinking !== "off" ? { thinking } : {}),
      };
    } else {
      throw new ModelError(400, `unknown model provider "${prov}"`);
    }
    return next;
  }

  private save(model: ModelConfig, customProvider: CustomProviderSetup | null = this.opts.core.config().customProvider ?? null): void {
    if (!this.opts.core.saveModel) throw new ModelError(501, "this Spencer cannot change its model at runtime");
    this.opts.core.saveModel(model, customProvider);
  }

  /** A Copilot sign-in succeeded: save it, and if Spencer has no working model yet, start using Copilot. */
  private async connected(cred: CopilotCredential): Promise<void> {
    await this.credentials.modify(COPILOT_PROVIDER, async () => cred);
    this.copilot = cred;
    this.copilotModelsError = cred.availableModels?.length ? undefined : "Could not fetch live models from GitHub Copilot; click Refresh models to retry.";
    this.signIn = undefined;
    this.opts.log(
      `GitHub Copilot connected as @${cred.login}${cred.plan ? ` (${cred.plan})` : ""} (${cred.availableModels?.length ?? 0} live models from ${cred.apiBase})`,
    );
    const current = this.opts.core.config().model as { provider: string; modelId?: string };
    const available = this.copilotModels().map((model) => model.id);
    const keep = current.provider === COPILOT_PROVIDER && current.modelId && available.includes(current.modelId);
    if (!keep && (current.provider === COPILOT_PROVIDER || !this.setup?.ref)) {
      const pick = pickCopilotModel(available);
      if (pick) this.save(copilotModelConfig(pick, current.provider === COPILOT_PROVIDER ? (current as { thinking?: string }).thinking : undefined));
    }
    await this.reload();
  }

  /** Re-queries `/copilot_internal/user` and `${apiBase}/models` and updates the live model picker. */
  async refreshCopilotModels(opts?: { silent?: boolean }): Promise<ModelStatus> {
    const currentCred = this.copilot;
    if (!currentCred) {
      if (opts?.silent) return this.status();
      throw new ModelError(409, "Sign in to GitHub Copilot first.");
    }
    this.refreshAbort?.abort(new Error("superseded"));
    const abort = new AbortController();
    this.refreshAbort = abort;
    try {
      const next = await connectCopilot(currentCred.access, currentCred.source ?? "device", abort.signal, { strictModels: true });
      if (this.stopped || abort.signal.aborted || this.copilot?.access !== currentCred.access) return this.status();
      this.copilotModelsError = undefined;
      await this.credentials.modify(COPILOT_PROVIDER, async () => next);
      this.copilot = next;
      this.opts.log(`GitHub Copilot models refreshed: ${next.availableModels?.length ?? 0} models from ${next.apiBase}`);
      const current = this.opts.core.config().model as { provider: string; modelId?: string; thinking?: string };
      const available = this.copilotModels().map((model) => model.id);
      const keep = current.provider === COPILOT_PROVIDER && current.modelId && available.includes(current.modelId);
      if (!keep && (current.provider === COPILOT_PROVIDER || !this.setup?.ref)) {
        const pick = pickCopilotModel(available);
        if (pick) this.save(copilotModelConfig(pick, current.provider === COPILOT_PROVIDER ? current.thinking : undefined));
      }
      await this.reload();
      return this.status();
    } catch (e) {
      if (this.stopped || abort.signal.aborted) return this.status();
      const msg = e instanceof Error ? e.message : String(e);
      this.copilotModelsError = msg;
      this.opts.log(`GitHub Copilot model refresh failed: ${msg}`);
      this.emit();
      if (opts?.silent) return this.status();
      const status = e instanceof CopilotAuthError && e.code === "revoked" ? 401 : 502;
      throw new ModelError(status, msg);
    } finally {
      if (this.refreshAbort === abort) this.refreshAbort = undefined;
    }
  }

  async startCopilotLogin(): Promise<ModelStatus> {
    const clientId = this.clientId();
    if (!clientId) {
      throw new ModelError(409, "Sign in with GitHub needs a GitHub OAuth app id (auth.githubClientId in config.json).");
    }
    this.signIn?.abort?.abort(new Error("restarted"));
    const abort = new AbortController();
    let device;
    try {
      device = await startDeviceFlow(clientId, abort.signal);
    } catch (e) {
      throw new ModelError(502, (e as Error).message);
    }
    const state: LoginState & { abort?: AbortController } = {
      state: "waiting",
      userCode: device.userCode,
      verificationUri: device.verificationUri,
      expiresAt: device.expiresAt,
      abort,
    };
    this.signIn = state;
    this.emit();
    void (async () => {
      try {
        const token = await pollDeviceFlow(clientId, device, abort.signal);
        if (this.signIn !== state) return;
        state.state = "connecting";
        this.emit();
        const cred = await connectCopilot(token, "device", abort.signal);
        if (this.signIn !== state) return;
        await this.connected(cred);
      } catch (e) {
        if (this.signIn !== state || abort.signal.aborted) return;
        this.signIn = { state: "failed", error: e instanceof CopilotAuthError ? e.message : `Sign-in failed: ${(e as Error).message}` };
        this.emit();
      }
    })();
    return this.status();
  }

  cancelCopilotLogin(): ModelStatus {
    if (this.signIn?.state === "waiting" || this.signIn?.state === "connecting") {
      this.signIn.abort?.abort(new Error("cancelled"));
      this.signIn = { state: "cancelled" };
    } else {
      this.signIn = undefined;
    }
    this.emit();
    return this.status();
  }

  /** Reuse the GitHub Copilot CLI's saved sign-in for `login`. */
  async useCopilotCliLogin(login: string): Promise<ModelStatus> {
    if (typeof login !== "string" || !login) throw new ModelError(400, "login is required");
    let cred: CopilotCredential;
    try {
      const token = await copilotCliToken(login, this.opts.copilotCliConfig, this.opts.copilotKeyring);
      cred = await connectCopilot(token, "copilot-cli");
    } catch (e) {
      const status = e instanceof CopilotAuthError && e.code === "network" ? 502 : 400;
      throw new ModelError(status, (e as Error).message);
    }
    this.signIn?.abort?.abort(new Error("replaced"));
    this.signIn = undefined;
    await this.connected(cred);
    return this.status();
  }

  async copilotLogout(): Promise<ModelStatus> {
    this.signIn?.abort?.abort(new Error("signed out"));
    this.refreshAbort?.abort(new Error("signed out"));
    this.signIn = undefined;
    this.copilotModelsError = undefined;
    await this.credentials.delete(COPILOT_PROVIDER);
    this.copilot = undefined;
    this.opts.log("GitHub Copilot signed out");
    await this.reload();
    return this.status();
  }
}
