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

const ENDPOINT_A = "http://localhost:11434/v1";
const ENDPOINT_B = "https://models.example.test/gw/v1";

function makeManager(dir: string, model: ModelConfig, customProvider?: CustomProviderSetup) {
  let cfg = resolveConfig({ model, ...(customProvider ? { customProvider } : {}) } as never);
  const saved: ModelConfig[] = [];
  const core = {
    dataDir: dir,
    config: () => cfg,
    saveModel: (m: ModelConfig, custom?: import("../../src/config.ts").CustomProviderSetup | null) => {
      cfg = { ...cfg, model: m, ...(custom === undefined ? {} : custom ? { customProvider: custom } : { customProvider: undefined }) };
      saved.push(m);
    },
    saveCustomProvider: (custom: import("../../src/config.ts").CustomProviderSetup | null) => {
      cfg = { ...cfg, ...(custom ? { customProvider: custom } : { customProvider: undefined }) };
    },
    events: { emit() {} },
  } as unknown as CoreServices;
  const mm = new ModelManager({ core, name: () => "Synthetic test", log: () => {}, autoRefreshCopilot: false, onReload: async () => {} });
  return { mm, saved, getConfig: () => cfg };
}

const custom = (status: ModelStatus) => status.providers?.find((p) => p.id === "openai-compatible");

const modelsBody = (...ids: string[]) => new Response(JSON.stringify({ object: "list", data: ids.map((id) => ({ id })) }), { status: 200 });

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "spencer-custom-discovery-"));
  tempDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

test("a keyless endpoint lists its models without an Authorization header and without switching the model", async (t) => {
  const dir = tempDir();
  const { mm, saved, getConfig } = makeManager(dir, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, { baseUrl: ENDPOINT_A, authMode: "keyless", ready: true });
  const calls: { url: string; headers: Headers }[] = [];
  mockFetch(t, async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), headers: new Headers(init.headers) });
    return modelsBody("z-model", "a-model");
  });
  try {
    await mm.init();
    const status = await mm.refreshCustomModels();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${ENDPOINT_A}/models`, "the /v1 base path is kept, never duplicated");
    assert.equal(calls[0].headers.get("authorization"), null);
    const entry = custom(status);
    assert.deepEqual(entry?.models, [{ id: "a-model", name: "a-model" }, { id: "z-model", name: "z-model" }]);
    assert.equal(typeof entry?.modelsRefreshedAt, "number");
    assert.equal(entry?.modelsError, undefined);
    assert.equal(status.provider, "anthropic", "discovery never switches the active model");
    assert.deepEqual(saved, [], "discovery saves no model");
    assert.equal(getConfig().model.provider, "anthropic");
  } finally {
    mm.stop();
  }
});

test("a saved API key is sent to the endpoint but never appears in the status the browser sees", async (t) => {
  const dir = tempDir();
  const key = "synthetic-saved-key-that-stays-server-side";
  await new FileCredentialStore(dir).modify("openai-compatible", async () => ({ type: "api_key", key }));
  const { mm } = makeManager(dir, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, {
    baseUrl: ENDPOINT_B,
    authMode: "credentialed",
    ready: true,
  });
  const auths: string[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization") ?? "");
    return modelsBody("some-model");
  });
  try {
    await mm.init();
    const status = await mm.refreshCustomModels();
    assert.deepEqual(auths, [`Bearer ${key}`]);
    assert.deepEqual(custom(status)?.models.map((m) => m.id), ["some-model"]);
    assert.equal(JSON.stringify(status).includes(key), false, "the saved key is never part of a model status");
    mockFetch(t, async () => new Response(JSON.stringify({ error: key }), { status: 401 }));
    const failed = await mm.refreshCustomModels();
    assert.equal(JSON.stringify(failed).includes(key), false, "a server echoing the key back cannot leak it");
    assert.match(String(custom(failed)?.modelsError), /HTTP 401/);
  } finally {
    mm.stop();
  }
});

test("an environment-variable key is used, and a credentialed endpoint with no key asks for setup instead of calling out", async (t) => {
  const dir = tempDir();
  const envName = "SPENCER_TEST_CUSTOM_DISCOVERY_KEY";
  const key = "synthetic-env-key";
  process.env[envName] = key;
  const { mm } = makeManager(dir, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, {
    baseUrl: ENDPOINT_A,
    apiKeyEnv: envName,
    authMode: "credentialed",
    ready: true,
  });
  const auths: string[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    auths.push(new Headers(init.headers).get("authorization") ?? "");
    return modelsBody("env-model");
  });
  try {
    await mm.init();
    const withEnv = await mm.refreshCustomModels();
    assert.deepEqual(auths, [`Bearer ${key}`]);
    assert.deepEqual(custom(withEnv)?.models.map((m) => m.id), ["env-model"]);

    delete process.env[envName];
    let called = 0;
    mockFetch(t, async () => {
      called++;
      return modelsBody("must-not-be-asked");
    });
    await assert.rejects(mm.refreshCustomModels(), /Set up access to this endpoint first/);
    assert.equal(called, 0, "no request is made without the credential the setup names");
    assert.deepEqual(custom(mm.status())?.models, [], "a list fetched with a credential that is gone is not offered");
  } finally {
    mm.stop();
    delete process.env[envName];
  }
});

test("without a configured endpoint discovery explains what to do; a ready keyless setup may ask", async (t) => {
  const dir = tempDir();
  const { mm } = makeManager(dir, { provider: "anthropic", modelId: "claude-sonnet-5-5" });
  mockFetch(t, async () => modelsBody("keyless-model"));
  try {
    await mm.init();
    await assert.rejects(mm.refreshCustomModels(), /Add an OpenAI-compatible endpoint first/);
  } finally {
    mm.stop();
  }
  const dir2 = tempDir();
  const { mm: keyless } = makeManager(dir2, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, { baseUrl: ENDPOINT_A, authMode: "keyless", ready: true });
  try {
    await keyless.init();
    assert.deepEqual(custom(await keyless.refreshCustomModels())?.models.map((m) => m.id), ["keyless-model"]);
  } finally {
    keyless.stop();
  }
});

test("changing the endpoint or its credential drops the cached list, and the new endpoint lists its own", async (t) => {
  const dir = tempDir();
  const { mm } = makeManager(dir, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, { baseUrl: ENDPOINT_A, authMode: "keyless", ready: true });
  const requested: string[] = [];
  mockFetch(t, async (url: string) => {
    requested.push(String(url));
    return String(url).startsWith(ENDPOINT_A) ? modelsBody("endpoint-a-model") : modelsBody("endpoint-b-model");
  });
  try {
    await mm.init();
    assert.deepEqual(custom(await mm.refreshCustomModels())?.models.map((m) => m.id), ["endpoint-a-model"]);

    const moved = await mm.setProviderAuth("openai-compatible", { baseUrl: ENDPOINT_B, clearApiKeyEnv: true });
    assert.deepEqual(custom(moved)?.models, [], "endpoint A's models are not offered for endpoint B");
    assert.equal(custom(moved)?.modelsRefreshedAt, undefined);
    assert.equal(moved.provider, "anthropic", "saving endpoint setup still does not switch the active model");

    assert.deepEqual(custom(await mm.refreshCustomModels())?.models.map((m) => m.id), ["endpoint-b-model"]);
    assert.deepEqual(requested, [`${ENDPOINT_A}/models`, `${ENDPOINT_B}/models`]);

    const credentialed = await mm.setProviderAuth("openai-compatible", { baseUrl: ENDPOINT_B, apiKey: "synthetic-key" });
    assert.deepEqual(custom(credentialed)?.models, [], "a new credential re-asks; the keyless list is not assumed");
  } finally {
    mm.stop();
  }
});

test("a late response for an endpoint the owner replaced is dropped, and the newer request wins", async (t) => {
  const dir = tempDir();
  const { mm } = makeManager(dir, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, { baseUrl: ENDPOINT_A, authMode: "keyless", ready: true });
  const pending: ((res: Response) => void)[] = [];
  mockFetch(t, () => new Promise<Response>((resolve) => pending.push(resolve)));
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  try {
    await mm.init();
    const first = mm.refreshCustomModels();
    await tick();
    await mm.setProviderAuth("openai-compatible", { baseUrl: ENDPOINT_B, apiKey: "synthetic-key" });
    const second = mm.refreshCustomModels();
    await tick();
    assert.equal(pending.length, 2);

    pending[0](modelsBody("endpoint-a-model"));
    pending[1](modelsBody("endpoint-b-model"));
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(custom(a)?.models, [], "endpoint A's late answer fills nothing once the setup moved on");
    assert.deepEqual(custom(b)?.models.map((m) => m.id), ["endpoint-b-model"]);
    assert.equal(JSON.stringify(b).includes("endpoint-a-model"), false);
  } finally {
    mm.stop();
  }
});

test("a failed refresh keeps the last list for that endpoint and reports why", async (t) => {
  const dir = tempDir();
  const { mm } = makeManager(dir, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, { baseUrl: ENDPOINT_A, authMode: "keyless", ready: true });
  try {
    await mm.init();
    mockFetch(t, async () => modelsBody("listed-model"));
    assert.deepEqual(custom(await mm.refreshCustomModels())?.models.map((m) => m.id), ["listed-model"]);

    mockFetch(t, async () => new Response("", { status: 503 }));
    const failed = await mm.refreshCustomModels();
    assert.deepEqual(custom(failed)?.models.map((m) => m.id), ["listed-model"], "the known list stays usable while the endpoint is down");
    assert.match(String(custom(failed)?.modelsError), /could not list its models \(HTTP 503\)/);
  } finally {
    mm.stop();
  }
});

test("returning to an endpoint does not resurrect its earlier list, and neither does an answer left in flight", async (t) => {
  const dir = tempDir();
  const { mm } = makeManager(dir, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, { baseUrl: ENDPOINT_A, authMode: "keyless", ready: true });
  const pending: ((res: Response) => void)[] = [];
  mockFetch(t, () => new Promise<Response>((resolve) => pending.push(resolve)));
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  try {
    await mm.init();
    const first = mm.refreshCustomModels();
    await tick();
    pending[0](modelsBody("endpoint-a-model"));
    assert.deepEqual(custom(await first)?.models.map((m) => m.id), ["endpoint-a-model"]);

    await mm.setProviderAuth("openai-compatible", { baseUrl: ENDPOINT_B, clearApiKeyEnv: true });
    const back = await mm.setProviderAuth("openai-compatible", { baseUrl: ENDPOINT_A, clearApiKeyEnv: true });
    assert.deepEqual(custom(back)?.models, [], "coming back to an endpoint asks again instead of trusting an old list");

    const inFlight = mm.refreshCustomModels();
    await tick();
    await mm.setProviderAuth("openai-compatible", { baseUrl: ENDPOINT_B, clearApiKeyEnv: true });
    await mm.setProviderAuth("openai-compatible", { baseUrl: ENDPOINT_A, clearApiKeyEnv: true });
    pending[1](modelsBody("late-endpoint-a-model"));
    const after = await inFlight;
    assert.deepEqual(custom(after)?.models, [], "an answer for the endpoint from before the detour is dropped");
    assert.equal(JSON.stringify(after).includes("late-endpoint-a-model"), false);
  } finally {
    mm.stop();
  }
});
