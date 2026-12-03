import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileCredentialStore } from "../../src/agent/credentials.ts";
import { ModelManager } from "../../src/agent/model-manager.ts";
import { resolveConfig, type CustomProviderSetup, type ModelConfig } from "../../src/config.ts";
import type { CoreServices, ModelStatus } from "../../src/contracts.ts";

/**
 * Replace `fetch` for one test and always put the real one back. `t.mock.method` cannot be stacked twice on the same
 * method: the second mock restores to the first, which then leaks into the next test.
 */
const realFetch = globalThis.fetch;
function mockFetch(t: TestContext, impl: (url: string, init: RequestInit) => Promise<Response>) {
  globalThis.fetch = impl as unknown as typeof globalThis.fetch;
  // Always the real one, never the mock a previous call in this test installed.
  t.after(() => {
    globalThis.fetch = realFetch;
  });
}

const ENDPOINT = "http://localhost:11434/v1";
const OTHER = "https://models.example.test/active/v1";

function makeManager(dir: string, model: ModelConfig, customProvider?: CustomProviderSetup, conversationModel?: ModelConfig) {
  let cfg = resolveConfig({ model, ...(customProvider ? { customProvider } : {}), ...(conversationModel ? { conversationModel } : {}) } as never);
  const core = {
    dataDir: dir,
    config: () => cfg,
    saveModel: (m: ModelConfig, custom?: import("../../src/config.ts").CustomProviderSetup | null) => {
      cfg = { ...cfg, model: m, ...(custom === undefined ? {} : custom ? { customProvider: custom } : { customProvider: undefined }) };
    },
    saveCustomProvider: (custom: import("../../src/config.ts").CustomProviderSetup | null) => {
      cfg = { ...cfg, ...(custom ? { customProvider: custom } : { customProvider: undefined }) };
    },
    saveConversationModel: (m: ModelConfig | undefined) => {
      cfg = { ...cfg, conversationModel: m };
    },
    events: { emit() {} },
  } as unknown as CoreServices;
  const mm = new ModelManager({ core, name: () => "Synthetic test", log: () => {}, autoRefreshCopilot: false, onReload: async () => {} });
  return mm;
}

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "spencer-custom-creds-"));
  dirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const custom = (status: ModelStatus) => status.providers?.find((p) => p.id === "openai-compatible");
const modelsBody = (...ids: string[]) => new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), { status: 200 });
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a keyless remembered endpoint never receives the active model's literal key", async (t) => {
  const dir = tempDir();
  const activeKey = "synthetic-literal-active-key";
  const mm = makeManager(
    dir,
    { provider: "openai-compatible", baseUrl: OTHER, modelId: "active-model", apiKey: activeKey },
    { baseUrl: ENDPOINT, authMode: "keyless", ready: true },
  );
  const authorization: (string | null)[] = [];
  const urls: string[] = [];
  mockFetch(t, async (url: string, init: RequestInit) => {
    urls.push(String(url));
    authorization.push(new Headers(init.headers).get("authorization"));
    return modelsBody("listed-model");
  });
  try {
    await mm.init();
    const status = await mm.refreshCustomModels();
    assert.deepEqual(urls, [`${ENDPOINT}/models`], "the remembered keyless endpoint is what is asked");
    assert.deepEqual(authorization, [null], "a key belonging to another endpoint is never sent");
    assert.deepEqual(custom(status)?.models.map((m) => m.id), ["listed-model"]);
    assert.equal(JSON.stringify(status).includes(activeKey), false);
  } finally {
    mm.stop();
  }
});

test("a credentialed endpoint with no usable credential asks for setup instead of borrowing a key from another endpoint", async (t) => {
  const dir = tempDir();
  const activeKey = "synthetic-literal-active-key";
  const mm = makeManager(
    dir,
    { provider: "openai-compatible", baseUrl: OTHER, modelId: "active-model", apiKey: activeKey },
    { baseUrl: ENDPOINT, authMode: "credentialed", ready: true },
  );
  let called = 0;
  mockFetch(t, async () => {
    called++;
    return modelsBody("must-not-be-asked");
  });
  try {
    await mm.init();
    await assert.rejects(mm.refreshCustomModels(), /Set up access to this endpoint first/);
    assert.equal(called, 0);
  } finally {
    mm.stop();
  }
});

test("a replaced saved key drops the old list, and a late answer for the old key cannot repopulate it", async (t) => {
  const dir = tempDir();
  const keyOne = "synthetic-account-one-key";
  const keyTwo = "synthetic-account-two-key";
  await new FileCredentialStore(dir).modify("openai-compatible", async () => ({ type: "api_key", key: keyOne }));
  const mm = makeManager(dir, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, { baseUrl: ENDPOINT, authMode: "credentialed", ready: true });
  const pending: ((res: Response) => void)[] = [];
  const authorization: (string | null)[] = [];
  mockFetch(t, (_url: string, init: RequestInit) => {
    authorization.push(new Headers(init.headers).get("authorization"));
    return new Promise<Response>((resolve) => pending.push(resolve));
  });
  try {
    await mm.init();
    pending.length = 0;
    const first = mm.refreshCustomModels();
    await tick();
    pending[0](modelsBody("account-one-model"));
    assert.deepEqual(custom(await first)?.models.map((m) => m.id), ["account-one-model"]);
    assert.deepEqual(authorization, [`Bearer ${keyOne}`]);

    const inFlight = mm.refreshCustomModels();
    await tick();
    const replaced = await mm.setProviderAuth("openai-compatible", { apiKey: keyTwo });
    assert.deepEqual(custom(replaced)?.models, [], "the previous account's models are not kept");
    pending[1](modelsBody("late-account-one-model"));
    const after = await inFlight;
    assert.deepEqual(custom(after)?.models, [], "a late answer for the replaced key is dropped");
    assert.equal(JSON.stringify(after).includes("late-account-one-model"), false);
    assert.equal(JSON.stringify(after).includes(keyOne), false);
    assert.equal(JSON.stringify(after).includes(keyTwo), false);

    const fresh = mm.refreshCustomModels();
    await tick();
    pending[2](modelsBody("account-two-model"));
    const refreshed = await fresh;
    assert.deepEqual(custom(refreshed)?.models.map((m) => m.id), ["account-two-model"], "the new key lists its own models");
    assert.equal(authorization[2], `Bearer ${keyTwo}`, "the replacement key is the one sent");
    assert.equal(JSON.stringify(refreshed).includes(keyTwo), false);
  } finally {
    mm.stop();
  }
});

test("a setup change during the saved-key read never sends a request for the old endpoint", async (t) => {
  const dir = tempDir();
  await new FileCredentialStore(dir).modify("openai-compatible", async () => ({ type: "api_key", key: "synthetic-old-key" }));
  const mm = makeManager(dir, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, { baseUrl: ENDPOINT, authMode: "credentialed", ready: true });
  let calls = 0;
  const auths: (string | null)[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    calls++;
    auths.push(new Headers(init.headers).get("authorization"));
    return modelsBody("must-not-be-asked");
  });
  let release: (value: unknown) => void = () => {};
  const gate = new Promise((resolve) => (release = resolve));
  const realRead = mm.credentials.read.bind(mm.credentials);
  const credentials = mm.credentials as unknown as { read: (id: string) => Promise<unknown> };
  const originalRead = credentials.read;
  credentials.read = async (id: string) => (id === "openai-compatible" ? gate : realRead(id));
  try {
    await mm.init();
    const pending = mm.refreshCustomModels();
    await tick();
    // The owner saves a replacement key while the credential read is still outstanding.
    await mm.setProviderAuth("openai-compatible", { apiKey: "synthetic-new-key" });
    release({ type: "api_key", key: "synthetic-old-key" });
    const after = await pending;
    assert.equal(calls, 0, "the superseded request is not sent at all");
    assert.deepEqual(auths, []);
    assert.deepEqual(custom(after)?.models, []);
  } finally {
    credentials.read = originalRead;
    mm.stop();
  }
});

test("an unsafe active endpoint URL never reaches the browser through a status", async (t) => {
  const dir = tempDir();
  const unsafe = "https://synthetic-user:synthetic-pass@models.example.test/v1?api-version=1";
  const mm = makeManager(dir, { provider: "openai-compatible", baseUrl: unsafe, modelId: "active-model" });
  mockFetch(t, async () => modelsBody("must-not-be-asked"));
  try {
    await mm.init();
    const status = mm.status();
    const text = JSON.stringify(status);
    assert.equal(text.includes("synthetic-pass"), false, "credentials in a config URL are not echoed to the browser");
    assert.equal(text.includes("api-version"), false, "a query string from a config URL is not echoed either");
    assert.equal(status.baseUrl, undefined);
    const conversation = await mm.setConversationModel("openai-compatible", "conversation-model", { baseUrl: unsafe }).catch(() => undefined);
    if (conversation) assert.equal(JSON.stringify(conversation).includes("synthetic-pass"), false);
    const refused = await mm.refreshCustomModels();
    assert.match(String(custom(refused)?.modelsError), /ordinary http\(s\) URL/, "discovery still refuses the URL");
    assert.deepEqual(custom(refused)?.models, []);
    assert.equal(JSON.stringify(refused).includes("synthetic-pass"), false);
  } finally {
    mm.stop();
  }
});

test("an active endpoint with a literal key is ready in the picker and keeps its key across a same-endpoint Switch", async (t) => {
  const dir = tempDir();
  const key = "synthetic-literal-active-key";
  const mm = makeManager(
    dir,
    { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "active-model", apiKey: key },
  );
  const auths: (string | null)[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization"));
    return modelsBody("listed-model");
  });
  try {
    await mm.init();
    const entry = custom(mm.status());
    assert.equal(entry?.customSetup?.authMode, "credentialed", "the page sees a working credential, without the key");
    assert.equal(entry?.customSetup?.ready, true, "so the provider is offered in the picker");
    assert.equal(JSON.stringify(mm.status()).includes(key), false);
    assert.deepEqual(custom(await mm.refreshCustomModels())?.models.map((m) => m.id), ["listed-model"]);
    assert.deepEqual(auths, [`Bearer ${key}`], "discovery used the same-endpoint literal key");

    await mm.setModel("openai-compatible", "another-active-model");
    const savedModel = (mm as unknown as { opts: { core: { config: () => { model: { apiKey?: string; baseUrl?: string } } } } }).opts.core.config().model;
    assert.equal(savedModel.apiKey, key, "switching models on the same endpoint keeps the literal key");
    assert.equal(savedModel.baseUrl, ENDPOINT);
    const afterSwitch = custom(mm.status());
    assert.equal(afterSwitch?.customSetup?.authMode, "credentialed");
    assert.equal(JSON.stringify(mm.status()).includes(key), false, "the key is still never part of the status");
  } finally {
    mm.stop();
  }
});

test("a same-URL credential change through Switch invalidates the list and its setup revision", async (t) => {
  const dir = tempDir();
  const mm = makeManager(dir, { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "active-model", apiKeyEnv: "SPENCER_TEST_SWITCH_KEY_A" });
  const pending: ((res: Response) => void)[] = [];
  mockFetch(t, () => new Promise<Response>((resolve) => pending.push(resolve)));
  process.env.SPENCER_TEST_SWITCH_KEY_A = "synthetic-key-a";
  process.env.SPENCER_TEST_SWITCH_KEY_B = "synthetic-key-b";
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  try {
    await mm.init();
    const before = mm.status();
    const revisionBefore = custom(before)?.setupRevision;
    assert.equal(typeof revisionBefore, "number");

    const first = mm.refreshCustomModels();
    await tick();
    pending[0](modelsBody("listed-model"));
    assert.deepEqual(custom(await first)?.models.map((m) => m.id), ["listed-model"]);

    // A refresh under credential A is still in flight when the owner switches the model and names credential B.
    const inFlight = mm.refreshCustomModels();
    await tick();
    assert.equal(pending.length, 2);
    const switched = await mm.setModel("openai-compatible", "other-model", { apiKeyEnv: "SPENCER_TEST_SWITCH_KEY_B" });
    assert.deepEqual(custom(switched)?.models, [], "the previous credential's list is dropped");
    assert.notEqual(custom(switched)?.setupRevision, revisionBefore, "the setup revision moved, so a late answer can be spotted");

    pending[1](modelsBody("late-model"));
    const after = await inFlight;
    assert.deepEqual(custom(after)?.models, [], "an answer produced for credential A is dropped after the Switch");
    assert.equal(JSON.stringify(after).includes("late-model"), false);

    const fresh = mm.refreshCustomModels();
    await tick();
    assert.equal(pending.length, 3);
    pending[2](modelsBody("new-credential-model"));
    assert.deepEqual(custom(await fresh)?.models.map((m) => m.id), ["new-credential-model"], "the new credential asks again");
  } finally {
    mm.stop();
    delete process.env.SPENCER_TEST_SWITCH_KEY_A;
    delete process.env.SPENCER_TEST_SWITCH_KEY_B;
  }
});

test("padded credentials are normalized by the manager for the request and for the echo filter", async (t) => {
  const dir = tempDir();
  const padded = "synthetic-padded-saved-key\n";
  await new FileCredentialStore(dir).modify("openai-compatible", async () => ({ type: "api_key", key: padded }));
  const mm = makeManager(dir, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, { baseUrl: ENDPOINT, authMode: "credentialed", ready: true });
  const auths: (string | null)[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get("authorization") ?? "";
    auths.push(auth);
    // The endpoint echoes the credential exactly as HTTP delivered it.
    return new Response(JSON.stringify({ data: [{ id: auth.replace(/^Bearer /, "") }, { id: "listed-model" }] }), { status: 200 });
  });
  try {
    await mm.init();
    const status = await mm.refreshCustomModels();
    assert.deepEqual(auths, [`Bearer ${padded.trim()}`], "the header carries the trimmed key");
    assert.deepEqual(custom(status)?.models.map((m) => m.id), ["listed-model"], "the echo of what was sent is dropped");
    assert.equal(JSON.stringify(status).includes(padded.trim()), false);
  } finally {
    mm.stop();
  }
});

test("discovery uses the same credential inference would use for a literal-key endpoint", async (t) => {
  const dir = tempDir();
  const literal = "synthetic-literal-key";
  const saved = "synthetic-saved-key";
  await new FileCredentialStore(dir).modify("openai-compatible", async () => ({ type: "api_key", key: saved }));
  const mm = makeManager(dir, { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "active-model", apiKey: literal });
  const auths: (string | null)[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization"));
    return modelsBody("listed-model");
  });
  try {
    await mm.init();
    // models.ts resolveKey reads the model's own literal first, so inference runs on it; discovery must match.
    await mm.refreshCustomModels();
    assert.deepEqual(auths.slice(-1), [`Bearer ${literal}`], "discovery asked with the credential inference uses");
    assert.equal(JSON.stringify(mm.status()).includes(literal), false);
    assert.equal(JSON.stringify(mm.status()).includes(saved), false);
  } finally {
    mm.stop();
  }
});

test("a Switch that names a replacement credential does not keep an older literal key", async (t) => {
  const dir = tempDir();
  const literal = "synthetic-literal-key";
  const mm = makeManager(dir, { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "active-model", apiKey: literal });
  mockFetch(t, async () => modelsBody("listed-model"));
  try {
    await mm.init();
    await mm.setModel("openai-compatible", "other-model", { apiKey: "synthetic-replacement-key" });
    const model = (mm as unknown as { opts: { core: { config: () => { model: { apiKey?: string } } } } }).opts.core.config().model;
    assert.equal(model.apiKey, undefined, "the old literal is not left behind to shadow the replacement");
    assert.equal(JSON.stringify(mm.status()).includes(literal), false);
    assert.equal(JSON.stringify(mm.status()).includes("synthetic-replacement-key"), false);
  } finally {
    mm.stop();
  }
});

test("switching away from a literal-key endpoint invalidates its list and bumps the revision", async (t) => {
  const dir = tempDir();
  const literal = "synthetic-literal-key";
  const mm = makeManager(dir, { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "active-model", apiKey: literal });
  mockFetch(t, async () => modelsBody("listed-model"));
  try {
    await mm.init();
    const before = mm.status();
    assert.deepEqual(custom(await mm.refreshCustomModels())?.models.map((m) => m.id), ["listed-model"]);
    const switched = await mm.setModel("anthropic", "claude-sonnet-5-5");
    assert.notEqual(custom(switched)?.setupRevision, custom(before)?.setupRevision, "the setup revision moved");
    assert.deepEqual(custom(switched)?.models, [], "the literal-key endpoint's list is gone with the literal");
  } finally {
    mm.stop();
  }
});

test("a Switch that keeps the endpoint's existing environment association does not drop its literal key", async (t) => {
  const dir = tempDir();
  const literal = "synthetic-literal-key";
  const envName = "SPENCER_TEST_CUSTOM_ENV_ASSOC";
  process.env[envName] = "synthetic-env-value";
  const mm = makeManager(dir, { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "active-model", apiKey: literal, apiKeyEnv: envName });
  mockFetch(t, async () => modelsBody("listed-model"));
  const model = () => (mm as unknown as { opts: { core: { config: () => { model: { apiKey?: string; apiKeyEnv?: string } } } } }).opts.core.config().model;
  try {
    await mm.init();
    // The picker sends the association it already knows about; that is not a replacement.
    await mm.setModel("openai-compatible", "other-model", { apiKeyEnv: envName });
    assert.equal(model().apiKey, literal, "the literal key stays when the association is unchanged");
    assert.equal(model().apiKeyEnv, envName);

    await mm.setModel("openai-compatible", "third-model", { apiKeyEnv: "SPENCER_TEST_CUSTOM_OTHER_ENV" });
    assert.equal(model().apiKey, undefined, "a different association is a replacement, so the literal goes");
    assert.equal(model().apiKeyEnv, "SPENCER_TEST_CUSTOM_OTHER_ENV");
  } finally {
    mm.stop();
    delete process.env[envName];
  }
});

test("padded environment and literal credentials are trimmed for the request and the echo filter", async (t) => {
  for (const variant of ["env", "literal"] as const) {
    const dir = tempDir();
    const envName = "SPENCER_TEST_PADDED_CUSTOM_KEY";
    const padded = "synthetic-padded-key\n";
    process.env[envName] = padded;
    const model: ModelConfig = variant === "env"
      ? { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "active-model", apiKeyEnv: envName }
      : { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "active-model", apiKey: padded };
    const mm = makeManager(dir, model);
    const auths: (string | null)[] = [];
    mockFetch(t, async (_url: string, init: RequestInit) => {
      const auth = new Headers(init.headers).get("authorization") ?? "";
      auths.push(auth);
      return new Response(JSON.stringify({ data: [{ id: auth.replace(/^Bearer /, "") }, { id: "listed-model" }] }), { status: 200 });
    });
    try {
      await mm.init();
      const status = await mm.refreshCustomModels();
      assert.deepEqual(auths, [`Bearer ${padded.trim()}`], `${variant}: the header carries the trimmed key`);
      assert.deepEqual(custom(status)?.models.map((m) => m.id), ["listed-model"], `${variant}: the echo is dropped`);
      assert.equal(JSON.stringify(status).includes(padded.trim()), false, `${variant}: the key never reaches the status`);
    } finally {
      mm.stop();
      delete process.env[envName];
    }
  }
});

test("an explicit credential change through Auth also clears a literal key that would shadow it", async (t) => {
  const dir = tempDir();
  const literal = "synthetic-literal-config-key";
  const mm = makeManager(dir, { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "active-model", apiKey: literal });
  const auths: (string | null)[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization"));
    return modelsBody("listed-model");
  });
  const model = () => (mm as unknown as { opts: { core: { config: () => { model: { apiKey?: string; modelId?: string } } } } }).opts.core.config().model;
  try {
    await mm.init();
    await mm.setProviderAuth("openai-compatible", { apiKey: "synthetic-new-saved-key" });
    assert.equal(model().apiKey, undefined, "the shadowing literal is gone");
    assert.equal(model().modelId, "active-model", "the selected model is untouched by an Auth save");
    await mm.refreshCustomModels();
    assert.deepEqual(auths.slice(-1), ["Bearer synthetic-new-saved-key"], "discovery now asks with the saved key");
    assert.equal(JSON.stringify(mm.status()).includes(literal), false);

    // Marking the endpoint keyless removes the literal too, so inference and discovery agree on "no credential".
    await mm.setProviderAuth("openai-compatible", { baseUrl: ENDPOINT, clearApiKey: true, clearApiKeyEnv: true });
    assert.equal(model().apiKey, undefined);
    await mm.refreshCustomModels();
    assert.deepEqual(auths.slice(-1), [null], "a keyless setup sends no Authorization header");
  } finally {
    mm.stop();
  }
});

test("an explicit keyless save also drops the active model's environment association", async (t) => {
  const dir = tempDir();
  const envName = "SPENCER_TEST_KEYLESS_DROP_ENV";
  process.env[envName] = "synthetic-env-value";
  const mm = makeManager(dir, { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "active-model", apiKeyEnv: envName });
  const auths: (string | null)[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization"));
    return modelsBody("listed-model");
  });
  const model = () => (mm as unknown as { opts: { core: { config: () => { model: { apiKeyEnv?: string; modelId?: string } } } } }).opts.core.config().model;
  try {
    await mm.init();
    await mm.setProviderAuth("openai-compatible", { baseUrl: ENDPOINT, clearApiKeyEnv: true });
    assert.equal(model().apiKeyEnv, undefined, "the association inference would still use is gone");
    assert.equal(model().modelId, "active-model", "the selected model is untouched");
    await mm.refreshCustomModels();
    assert.deepEqual(auths.slice(-1), [null], "discovery and inference now agree on a keyless endpoint");
  } finally {
    mm.stop();
    delete process.env[envName];
  }
});

test("saving a different environment association replaces a shadowing literal key", async (t) => {
  const dir = tempDir();
  const literal = "synthetic-literal-shadow";
  const envName = "SPENCER_TEST_ENV_REPLACES_LITERAL";
  process.env[envName] = "synthetic-env-replacement";
  const mm = makeManager(dir, { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "active-model", apiKey: literal });
  const auths: (string | null)[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization"));
    return modelsBody("listed-model");
  });
  const model = () => (mm as unknown as { opts: { core: { config: () => { model: { apiKey?: string; apiKeyEnv?: string } } } } }).opts.core.config().model;
  try {
    await mm.init();
    await mm.setProviderAuth("openai-compatible", { baseUrl: ENDPOINT, apiKeyEnv: envName });
    assert.equal(model().apiKey, undefined, "the literal no longer shadows the newly named variable");
    assert.equal(model().apiKeyEnv, envName);
    await mm.refreshCustomModels();
    assert.deepEqual(auths.slice(-1), [`Bearer ${process.env[envName]}`], "discovery uses the new credential");
    assert.equal(JSON.stringify(mm.status()).includes(literal), false);
  } finally {
    mm.stop();
    delete process.env[envName];
  }
});

test("an explicit keyless save also clears the Conversations model's credential association", async (t) => {
  const dir = tempDir();
  const literal = "synthetic-conversation-literal";
  const envName = "SPENCER_TEST_CONVERSATION_ENV";
  process.env[envName] = "synthetic-conversation-env";
  const mm = makeManager(
    dir,
    { provider: "anthropic", modelId: "claude-sonnet-5-5" },
    undefined,
    { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "conversation-model", apiKeyEnv: envName },
  );
  const auths: (string | null)[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization"));
    return modelsBody("listed-model");
  });
  const cfg = () => (mm as unknown as { opts: { core: { config: () => { conversationModel?: { apiKey?: string; apiKeyEnv?: string; modelId?: string } } } } }).opts.core.config();
  try {
    await mm.init();
    await mm.setProviderAuth("openai-compatible", { baseUrl: ENDPOINT, clearApiKeyEnv: true });
    assert.deepEqual(
      cfg().conversationModel,
      { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "conversation-model" },
      "the Conversations model keeps its selection but loses the association the save replaced",
    );
    await mm.refreshCustomModels();
    assert.deepEqual(auths.slice(-1), [null], "discovery and Conversations inference agree on a keyless endpoint");

    // A saved key that replaces a literal reaches the Conversations model too.
    await mm.setProviderAuth("openai-compatible", { baseUrl: ENDPOINT, apiKey: "synthetic-conversation-saved" });
    (cfg().conversationModel as { apiKey?: string }).apiKey = literal;
    await mm.setProviderAuth("openai-compatible", { baseUrl: ENDPOINT, apiKey: "synthetic-conversation-saved-2" });
    assert.equal((cfg().conversationModel as { apiKey?: string }).apiKey, undefined);
    await mm.refreshCustomModels();
    assert.deepEqual(auths.slice(-1), ["Bearer synthetic-conversation-saved-2"]);
  } finally {
    mm.stop();
    delete process.env[envName];
  }
});

test("clearing an environment association works even while a saved key remains", async (t) => {
  const dir = tempDir();
  const envName = "SPENCER_TEST_CLEAR_ENV_WITH_SAVED";
  process.env[envName] = "synthetic-stale-env";
  const mm = makeManager(dir, { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "active-model", apiKeyEnv: envName });
  const auths: (string | null)[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization"));
    return modelsBody("listed-model");
  });
  const model = () => (mm as unknown as { opts: { core: { config: () => { model: { apiKeyEnv?: string } } } } }).opts.core.config().model;
  try {
    await mm.init();
    await mm.setProviderAuth("openai-compatible", { apiKey: "synthetic-kept-key" });
    await mm.setProviderAuth("openai-compatible", { baseUrl: ENDPOINT, clearApiKeyEnv: true, apiKey: "synthetic-kept-key" });
    assert.equal(model().apiKeyEnv, undefined, "the forgotten association is gone from the active model");
    const setup = custom(mm.status())?.customSetup;
    assert.equal(setup?.authMode, "credentialed");
    assert.equal(setup?.apiKeyEnv, undefined);
    await mm.refreshCustomModels();
    assert.deepEqual(auths.slice(-1), ["Bearer synthetic-kept-key"], "discovery uses only the saved key");

    // Removing the saved key must not resurrect the variable the owner cleared: the endpoint has no credential now,
    // which is refused rather than quietly falling back to the stale association.
    await mm.setProviderAuth("openai-compatible", { baseUrl: ENDPOINT, clearApiKey: true });
    await assert.rejects(() => mm.refreshCustomModels(), /Set up access to this endpoint first/);
    assert.equal(model().apiKeyEnv, undefined, "no stale environment credential comes back");
  } finally {
    mm.stop();
    delete process.env[envName];
  }
});

test("clearing only an environment association keeps the model's literal key", async (t) => {
  const dir = tempDir();
  const literal = "synthetic-literal-kept";
  const envName = "SPENCER_TEST_ENV_CLEARED_ALONE";
  process.env[envName] = "synthetic-env-alongside";
  // A saved key that predates this manager, so the request can clear only the association.
  await new FileCredentialStore(dir).modify("openai-compatible", async () => ({ type: "api_key", key: "synthetic-saved-key" }));
  const mm = makeManager(dir, { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "active-model", apiKey: literal, apiKeyEnv: envName });
  const auths: (string | null)[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization"));
    return modelsBody("listed-model");
  });
  const model = () => (mm as unknown as { opts: { core: { config: () => { model: { apiKey?: string; apiKeyEnv?: string } } } } }).opts.core.config().model;
  try {
    await mm.init();
    await mm.setProviderAuth("openai-compatible", { baseUrl: ENDPOINT, clearApiKeyEnv: true });
    assert.equal(model().apiKey, literal, "clearing an association is not a licence to delete the literal key");
    assert.equal(model().apiKeyEnv, undefined);
    await mm.refreshCustomModels();
    assert.deepEqual(auths.slice(-1), [`Bearer ${literal}`], "the literal still wins, as inference does");
  } finally {
    mm.stop();
    delete process.env[envName];
  }
});

test("a Switch that clears a key with nothing saved keeps the literal", async (t) => {
  const dir = tempDir();
  const literal = "synthetic-literal-survives-switch";
  const mm = makeManager(dir, { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "active-model", apiKey: literal });
  const auths: (string | null)[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization"));
    return modelsBody("listed-model");
  });
  const model = () => (mm as unknown as { opts: { core: { config: () => { model: { apiKey?: string; modelId?: string } } } } }).opts.core.config().model;
  try {
    await mm.init();
    await mm.setModel("openai-compatible", "next-model", { baseUrl: ENDPOINT, clearApiKey: true });
    assert.equal(model().apiKey, literal, "a clear with no saved key must not drop the literal");
    assert.equal(model().modelId, "next-model");
    await mm.refreshCustomModels();
    assert.deepEqual(auths.slice(-1), [`Bearer ${literal}`]);
  } finally {
    mm.stop();
  }
});

test("a Switch that replaces the shared credential also clears the other same-endpoint model", async (t) => {
  const dir = tempDir();
  const conversationLiteral = "synthetic-conversation-shadow";
  const mm = makeManager(
    dir,
    { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "main-model", apiKey: "synthetic-main-literal" },
    undefined,
    { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "conversation-model", apiKey: conversationLiteral },
  );
  const cfg = () => (mm as unknown as { opts: { core: { config: () => { conversationModel?: { apiKey?: string; modelId?: string } } } } }).opts.core.config();
  try {
    await mm.init();
    await mm.setModel("openai-compatible", "main-model", { baseUrl: ENDPOINT, apiKey: "synthetic-shared-replacement" });
    assert.equal(cfg().conversationModel?.apiKey, undefined, "the Conversations model no longer shadows the shared key");
    assert.equal(cfg().conversationModel?.modelId, "conversation-model", "its selection is untouched");
  } finally {
    mm.stop();
  }
});

test("a Switch that only clears an environment association keeps the literal key", async (t) => {
  const dir = tempDir();
  const literal = "synthetic-literal-across-switch";
  const envName = "SPENCER_TEST_SWITCH_CLEARS_ENV";
  process.env[envName] = "synthetic-switch-env";
  await new FileCredentialStore(dir).modify("openai-compatible", async () => ({ type: "api_key", key: "synthetic-switch-saved" }));
  const mm = makeManager(dir, { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "active-model", apiKey: literal, apiKeyEnv: envName });
  const auths: (string | null)[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization"));
    return modelsBody("listed-model");
  });
  const model = () => (mm as unknown as { opts: { core: { config: () => { model: { apiKey?: string; apiKeyEnv?: string } } } } }).opts.core.config().model;
  try {
    await mm.init();
    await mm.setModel("openai-compatible", "next-model", { baseUrl: ENDPOINT, clearApiKeyEnv: true });
    assert.equal(model().apiKey, literal, "clearing an association does not replace the literal key");
    assert.equal(model().apiKeyEnv, undefined);
    await mm.refreshCustomModels();
    assert.deepEqual(auths.slice(-1), [`Bearer ${literal}`], "the literal still wins, as inference does");
  } finally {
    mm.stop();
    delete process.env[envName];
  }
});

test("a Conversations Switch that clears the saved key leaves the other model's literal alone", async (t) => {
  const dir = tempDir();
  const mainLiteral = "synthetic-main-literal-kept";
  await new FileCredentialStore(dir).modify("openai-compatible", async () => ({ type: "api_key", key: "synthetic-cleared-saved" }));
  const mm = makeManager(
    dir,
    { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "main-model", apiKey: mainLiteral },
    undefined,
    { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "conversation-model" },
  );
  const auths: (string | null)[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization"));
    return modelsBody("listed-model");
  });
  const cfg = () => (mm as unknown as { opts: { core: { config: () => { model: { apiKey?: string; modelId?: string } } } } }).opts.core.config();
  try {
    await mm.init();
    await mm.setConversationModel("openai-compatible", "conversation-model", { baseUrl: ENDPOINT, clearApiKey: true });
    assert.equal(cfg().model.apiKey, mainLiteral, "the literal is not dropped: it is the credential that still wins");
    assert.equal(cfg().model.modelId, "main-model", "the main model is untouched");
    await mm.refreshCustomModels();
    assert.deepEqual(auths.slice(-1), [`Bearer ${mainLiteral}`], "discovery and inference still agree");
  } finally {
    mm.stop();
  }
});

test("a literal that survives a saved-key clear keeps the endpoint usable in the picker", async (t) => {
  const dir = tempDir();
  const literal = "synthetic-surviving-literal";
  await new FileCredentialStore(dir).modify("openai-compatible", async () => ({ type: "api_key", key: "synthetic-cleared-later" }));
  const mm = makeManager(dir, { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "active-model", apiKey: literal });
  const auths: (string | null)[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization"));
    return modelsBody("listed-model");
  });
  try {
    await mm.init();
    const status = await mm.setProviderAuth("openai-compatible", { baseUrl: ENDPOINT, clearApiKey: true });
    const setup = custom(status)?.customSetup;
    assert.equal(setup?.authMode, "credentialed", "a surviving literal still authenticates the endpoint");
    assert.equal(setup?.ready, true, "so the picker must not hide it");
    assert.equal(custom(status)?.hasSavedKey, false);
    await mm.refreshCustomModels();
    assert.deepEqual(auths.slice(-1), [`Bearer ${literal}`]);
    assert.deepEqual(custom(mm.status())?.models?.map((model) => model.id), ["listed-model"]);
  } finally {
    mm.stop();
  }
});

test("a Conversations Switch that names a credential updates the remembered setup and discovery", async (t) => {
  const dir = tempDir();
  const mm = makeManager(
    dir,
    { provider: "anthropic", modelId: "claude-sonnet-5-5" },
    { baseUrl: ENDPOINT, authMode: "keyless", ready: true },
    { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "conversation-model" },
  );
  const auths: (string | null)[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization"));
    return modelsBody("listed-model");
  });
  try {
    await mm.init();
    await mm.setConversationModel("openai-compatible", "conversation-model", { baseUrl: ENDPOINT, apiKey: "synthetic-conversation-switch-key" });
    const setup = custom(mm.status())?.customSetup;
    assert.equal(setup?.authMode, "credentialed", "the remembered keyless state is gone");
    assert.equal(setup?.ready, true);
    await mm.refreshCustomModels();
    assert.deepEqual(auths.slice(-1), ["Bearer synthetic-conversation-switch-key"], "discovery uses the key inference uses");
  } finally {
    mm.stop();
  }
});

test("a Conversations Switch that names a new environment variable reaches discovery", async (t) => {
  const dir = tempDir();
  const oldEnv = "SPENCER_TEST_CONV_OLD_ENV";
  const newEnv = "SPENCER_TEST_CONV_NEW_ENV";
  process.env[oldEnv] = "synthetic-old-env-value";
  process.env[newEnv] = "synthetic-new-env-value";
  const mm = makeManager(
    dir,
    { provider: "anthropic", modelId: "claude-sonnet-5-5" },
    { baseUrl: ENDPOINT, apiKeyEnv: oldEnv, authMode: "credentialed", ready: true },
    { provider: "openai-compatible", baseUrl: ENDPOINT, modelId: "conversation-model", apiKeyEnv: oldEnv },
  );
  const auths: (string | null)[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization"));
    return modelsBody("listed-model");
  });
  try {
    await mm.init();
    await mm.setConversationModel("openai-compatible", "conversation-model", { baseUrl: ENDPOINT, apiKeyEnv: newEnv });
    const setup = custom(mm.status())?.customSetup;
    assert.equal(setup?.apiKeyEnv, newEnv, "the remembered association is the new one");
    await mm.refreshCustomModels();
    assert.deepEqual(auths.slice(-1), [`Bearer ${process.env[newEnv]}`], "discovery uses the variable inference uses");
  } finally {
    mm.stop();
    delete process.env[oldEnv];
    delete process.env[newEnv];
  }
});
