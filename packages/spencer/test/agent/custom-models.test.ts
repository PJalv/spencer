import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  CustomModelsError,
  customModelsUrl,
  fetchCustomProviderModels,
  parseCustomModelList,
  safeCustomEndpoint,
} from "../../src/agent/custom-models.ts";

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

async function failure(promise: Promise<unknown>): Promise<CustomModelsError> {
  try {
    await promise;
  } catch (e) {
    return e as CustomModelsError;
  }
  throw new Error("expected the discovery request to fail");
}

test("the models URL keeps an API base path such as /v1 instead of duplicating it", () => {
  assert.equal(customModelsUrl("http://localhost:11434/v1"), "http://localhost:11434/v1/models");
  assert.equal(customModelsUrl("http://localhost:11434/v1/"), "http://localhost:11434/v1/models");
  assert.equal(customModelsUrl("http://localhost:11434/v1///"), "http://localhost:11434/v1/models");
  assert.equal(customModelsUrl("https://models.example.test/cliproxy/openai/v1"), "https://models.example.test/cliproxy/openai/v1/models");
  assert.equal(customModelsUrl("https://models.example.test/"), "https://models.example.test/models");
  for (const base of ["http://localhost:11434/v1", "https://models.example.test/a/b/v1"]) {
    assert.equal(customModelsUrl(base).includes("/v1/v1"), false);
    assert.equal(customModelsUrl(base).endsWith("/models"), true);
  }
});

test("only ordinary HTTP(S) endpoints without user info, query, or fragment are ever called", () => {
  assert.equal(safeCustomEndpoint("http://localhost:11434/v1"), "http://localhost:11434/v1");
  assert.equal(safeCustomEndpoint("https://models.example.test/v1?api-version=1"), undefined);
  assert.equal(safeCustomEndpoint("https://models.example.test/v1#frag"), undefined);
  assert.equal(safeCustomEndpoint("https://synthetic-user:synthetic-pass@models.example.test/v1"), undefined);
  assert.equal(safeCustomEndpoint("ftp://models.example.test/v1"), undefined);
  assert.equal(safeCustomEndpoint("not a url"), undefined);
});

test("an advertised model list is parsed from the OpenAI shape and local-server variants", () => {
  assert.deepEqual(parseCustomModelList({ object: "list", data: [{ id: "gpt-x" }, { id: "llama3.1", name: "Llama 3.1" }] }), [
    { id: "gpt-x", name: "gpt-x" },
    { id: "llama3.1", name: "Llama 3.1" },
  ]);
  assert.deepEqual(parseCustomModelList({ models: [{ model: "qwen3:8b" }, { name: "mistral" }] }), [
    { id: "mistral", name: "mistral" },
    { id: "qwen3:8b", name: "qwen3:8b" },
  ]);
  assert.deepEqual(parseCustomModelList({ data: [{ id: " a " }, { id: "a" }, { id: "b" }, { id: "  " }, { nope: 1 }, null] }), [
    { id: "a", name: "a" },
    { id: "b", name: "b" },
  ]);
  assert.deepEqual(parseCustomModelList({ data: [] }), [], "an empty list is a real answer, not a failure");
  assert.equal(parseCustomModelList({ data: "not-a-list" }), undefined);
  assert.equal(parseCustomModelList({ message: "nope" }), undefined);
  assert.equal(parseCustomModelList("plain text"), undefined);
  assert.equal(parseCustomModelList(undefined), undefined);
});

test("discovery asks <baseUrl>/models and sends the key only as a bearer header", async (t) => {
  const calls: { url: string; headers: Headers }[] = [];
  mockFetch(t, async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), headers: new Headers(init.headers) });
    return new Response(JSON.stringify({ data: [{ id: "llama3.1" }] }), { status: 200 });
  });
  const models = await fetchCustomProviderModels({ baseUrl: "https://models.example.test/gw/v1/", apiKey: "synthetic-custom-key" });
  assert.deepEqual(models, [{ id: "llama3.1", name: "llama3.1" }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://models.example.test/gw/v1/models");
  assert.equal(calls[0].headers.get("authorization"), "Bearer synthetic-custom-key");
  assert.equal(calls[0].headers.get("accept"), "application/json");

  calls.length = 0;
  await fetchCustomProviderModels({ baseUrl: "http://localhost:11434/v1" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.get("authorization"), null, "a keyless endpoint gets no Authorization header at all");
});

test("discovery reports unsupported, failed, and malformed answers without leaking the key", async (t) => {
  const key = "synthetic-key-that-must-not-leak";
  const cases: { response: () => Promise<Response>; code: CustomModelsError["code"]; message: RegExp }[] = [
    { response: async () => new Response("", { status: 404 }), code: "status", message: /does not list its models \(HTTP 404\); type the model ID instead/ },
    { response: async () => new Response("", { status: 405 }), code: "status", message: /does not list its models \(HTTP 405\)/ },
    { response: async () => new Response("", { status: 500 }), code: "status", message: /could not list its models \(HTTP 500\)/ },
    // A server that echoes the Authorization header back in its error body must not get it into the browser.
    { response: async () => new Response(JSON.stringify({ error: `bad key ${key}` }), { status: 401 }), code: "status", message: /HTTP 401/ },
    { response: async () => new Response("<html>not json</html>", { status: 200 }), code: "shape", message: /answered something other than a model list/ },
  ];
  for (const c of cases) {
    mockFetch(t, async () => c.response());
    const err = await failure(fetchCustomProviderModels({ baseUrl: "https://models.example.test/v1", apiKey: key }));
    assert.equal(err.code, c.code);
    assert.match(err.message, c.message);
    assert.equal(err.message.includes(key), false, "the saved key never reaches the browser through an error");
  }
});

test("discovery reports an unreachable endpoint, its own timeout, and a cancelled request", async (t) => {
  mockFetch(t, async () => {
    throw new TypeError("fetch failed");
  });
  const unreachable = await failure(fetchCustomProviderModels({ baseUrl: "https://models.example.test/v1" }));
  assert.equal(unreachable.code, "network");
  assert.match(unreachable.message, /could not reach models\.example\.test to list its models/);

  mockFetch(t, async (_url: string, init: RequestInit) => {
    // What undici does when AbortSignal.timeout fires: it rejects with the signal's TimeoutError reason.
    assert.ok(init.signal, "discovery always passes a timeout signal");
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  });
  const timedOut = await failure(fetchCustomProviderModels({ baseUrl: "https://models.example.test/v1" }, { timeoutMs: 5 }));
  assert.equal(timedOut.code, "timeout");
  assert.match(timedOut.message, /did not list its models in time/);

  mockFetch(t, (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
  }));
  const controller = new AbortController();
  const pending = failure(fetchCustomProviderModels({ baseUrl: "https://models.example.test/v1" }, { signal: controller.signal }));
  controller.abort(new Error("the owner moved on"));
  const cancelled = await pending;
  assert.equal(cancelled.code, "network");
  assert.match(cancelled.message, /was cancelled/);
});

test("an unrememberable endpoint is refused before any request is made", async (t) => {
  let called = 0;
  mockFetch(t, async () => {
    called++;
    return new Response("{}", { status: 200 });
  });
  const err = await failure(fetchCustomProviderModels({ baseUrl: "https://models.example.test/v1?api_key=synthetic", apiKey: "synthetic-custom-key" }));
  assert.equal(err.code, "url");
  assert.equal(err.message.includes("synthetic-custom-key"), false);
  assert.equal(called, 0);
});

test("a successful answer that echoes the key back cannot carry it into the picker", async (t) => {
  const key = "synthetic-echoed-key";
  mockFetch(t, async () =>
    new Response(JSON.stringify({ data: [{ id: "good-model" }, { id: `Bearer ${key}` }, { id: "other", name: key }] }), { status: 200 }),
  );
  const models = await fetchCustomProviderModels({ baseUrl: "https://models.example.test/v1", apiKey: key });
  assert.deepEqual(models, [{ id: "good-model", name: "good-model" }], "only the honest entries survive");
  assert.equal(JSON.stringify(models).includes(key), false);

  mockFetch(t, async () => new Response(JSON.stringify({ data: [{ id: `Bearer ${key}` }] }), { status: 200 }));
  const err = await failure(fetchCustomProviderModels({ baseUrl: "https://models.example.test/v1", apiKey: key }));
  assert.equal(err.code, "shape");
  assert.equal(err.message.includes(key), false);
});

test("discovery never follows a redirect away from the configured endpoint", async () => {
    // A synthetic endpoint on loopback only: it answers its model list with a redirect to a URL Spencer never validated.
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? "");
    if (req.url === "/v1/models") {
      res.writeHead(302, { Location: "/v1/models?redirected=1" });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "redirect-target-model" }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  try {
    const err = await failure(fetchCustomProviderModels({ baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "synthetic-redirect-key" }));
    assert.equal(err.code, "status");
    assert.match(err.message, /redirect/i);
    assert.deepEqual(seen, ["/v1/models"], "the redirect target is never requested");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a key with surrounding whitespace is sent and matched after the same normalization", async (t) => {
  const rawKey = "synthetic-padded-key\n";
  // HTTP strips surrounding whitespace from a header, and the parser trims IDs, so the echo carries the trimmed key.
  const sent: string[] = [];
  mockFetch(t, async (_url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get("authorization") ?? "";
    sent.push(auth);
    const received = auth.replace(/^Bearer /, "");
    return new Response(JSON.stringify({ data: [{ id: received }, { id: "honest-model" }] }), { status: 200 });
  });
  const models = await fetchCustomProviderModels({ baseUrl: "https://models.example.test/v1", apiKey: rawKey.trim() });
  assert.deepEqual(sent, [`Bearer ${rawKey.trim()}`], "the key is sent as the header will carry it");
  assert.deepEqual(models, [{ id: "honest-model", name: "honest-model" }], "an echo of the key that was actually sent is dropped");
  assert.equal(JSON.stringify(models).includes(rawKey.trim()), false);
});

test("an oversized answer is refused instead of buffered", async (t) => {
  const host = "models.example.test";
  // 3 MiB of model IDs: past the 2 MiB bound, and never parsed into memory as a string.
  const row = JSON.stringify({ id: "x".repeat(1024) });
  const body = `{"data":[${Array.from({ length: 3072 }, () => row).join(",")}]}`;
  mockFetch(t, async () => new Response(body, { status: 200, headers: { "content-type": "application/json" } }));
  const err = await failure(fetchCustomProviderModels({ baseUrl: `https://${host}/v1` }));
  assert.equal(err.code, "shape");
  assert.match(err.message, /far more than a model list/);
  assert.equal(err.message.length < 300, true);
});
