import { test } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";

const browser = new Window();
Object.assign(globalThis, {
  window: browser,
  document: browser.document,
  Node: browser.Node,
  Event: browser.Event,
  MutationObserver: browser.MutationObserver,
  KeyboardEvent: browser.KeyboardEvent,
  localStorage: browser.localStorage,
});
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = () => 0;
const { modelView } = await import("../public/model.js");
const { S, setModel: publishModel } = await import("../public/state.js");
const { api } = await import("../public/api.js");
globalThis.setInterval = realSetInterval;

const ENDPOINT = "http://localhost:11434/v1";

function status(over = {}) {
  return {
    provider: "anthropic",
    modelId: "anthropic-model",
    ready: true,
    providers: [
      { id: "anthropic", name: "Anthropic", hasEnvKey: true, defaultApiKeyEnv: "ANTHROPIC_API_KEY", models: [{ id: "anthropic-model", name: "Anthropic model" }] },
      {
        id: "openai-compatible",
        name: "OpenAI-compatible server",
        custom: true,
        hasSavedKey: false,
        hasEnvKey: false,
        customSetup: { baseUrl: ENDPOINT, authMode: "keyless", ready: true },
        models: [],
        ...over,
      },
    ],
    copilot: { connected: false, models: [], deviceLogin: true, cliAccounts: [] },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const settle = async () => {
  await new Promise((resolve) => setImmediate(resolve));
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

function mount(model = status()) {
  S.model = model;
  const main = document.createElement("main");
  document.body.append(main);
  return { main, view: modelView(main) };
}

/** Stubs the model API calls this view makes; returns the recorded calls and a restore function. */
function stubApi(t, { initial = status() } = {}) {
  const original = { model: api.model, setModel: api.setModel, refreshCustomModels: api.refreshCustomModels };
  const switches = [];
  const refreshes = [];
  const pending = [];
  api.model = async () => S.model;
  api.setModel = async (providerId, modelId, options) => {
    switches.push({ providerId, modelId, options });
    return { ...S.model, provider: providerId, modelId, baseUrl: options?.baseUrl, ready: true };
  };
  api.refreshCustomModels = (...args) => {
    refreshes.push(args);
    const next = deferred();
    pending.push(next);
    return next.promise;
  };
  if (typeof t.after === "function") t.after(() => Object.assign(api, original));
  return { initial, switches, refreshes, pending, restore: () => Object.assign(api, original) };
}

async function selectCustomProvider(main) {
  const picker = main.querySelector('[aria-labelledby="picker-title"]');
  const provider = picker.querySelector('[aria-label="Provider"]');
  provider.value = "openai-compatible";
  provider.dispatchEvent(new Event("change", { bubbles: true }));
  await settle();
  return picker;
}

test("picking the custom provider asks its endpoint once, shows it is loading, then lists what it advertises", async (t) => {
  const { switches, refreshes, pending } = stubApi(t);
  const { main, view } = mount();
  try {
    const picker = await selectCustomProvider(main);
    assert.equal(refreshes.length, 1, "a deliberate provider selection asks the endpoint once");
    assert.deepEqual(refreshes[0], [], "no base URL from the form is ever sent to look up models");
    assert.match(picker.textContent, /Loading models from this endpoint/);
    assert.equal(picker.querySelector('[role="combobox"]'), null, "no combobox is invented before the endpoint answers");
    assert.equal(picker.querySelector('[aria-label="Model ID"]').tagName, "INPUT", "a model ID can always be typed");
    assert.equal(picker.querySelector('button[type="submit"]').disabled, true, "nothing is switched without a model choice");

    const model = picker.querySelector('[aria-label="Model ID"]');
    model.value = "typed-draft-model";
    model.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(picker.querySelector('button[type="submit"]').disabled, false, "a typed model ID still works while discovery runs");
    assert.deepEqual(switches, [], "choosing an advertised model is a draft until Switch");

    pending[0].resolve({
      ...S.model,
      providers: S.model.providers.map((item) =>
        item.id === "openai-compatible" ? { ...item, models: [{ id: "llama3.1", name: "llama3.1" }, { id: "qwen3:8b", name: "qwen3:8b" }], modelsRefreshedAt: 1_700_000_000_000 } : item,
      ),
    });
    await settle();

    assert.ok(picker.querySelector('[role="combobox"]'), "advertised models arrive as a searchable combobox");
    assert.equal(picker.querySelector('select[aria-label="Model"]'), null, "there is no separate non-searchable dropdown");
    assert.match(picker.textContent, /2 models advertised by this endpoint/);
    assert.match(picker.textContent, /not a promise that this account can use it, or that it can chat/);
    assert.equal(picker.querySelector('[aria-label="Model ID"]').value, "typed-draft-model", "a late model list never overwrites a draft");
    assert.deepEqual(switches, [], "still a draft");
    publishModel({ ...S.model, error: "synthetic background model event" });
    assert.equal(picker.querySelector('[aria-label="Model ID"]').value, "typed-draft-model", "model events preserve the draft");

    picker.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle();
    assert.deepEqual(switches, [{ providerId: "openai-compatible", modelId: "typed-draft-model", options: { thinking: "off", baseUrl: ENDPOINT } }]);

    const anthropic = picker.querySelector('[aria-label="Provider"]');
    anthropic.value = "anthropic";
    anthropic.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    const again = picker.querySelector('[aria-label="Provider"]');
    again.value = "openai-compatible";
    again.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    assert.equal(refreshes.length, 1, "an answer that still stands is not fetched again on every selection");

    const refresh = [...picker.querySelectorAll("button")].find((button) => button.textContent === "Refresh models");
    assert.ok(refresh, "the owner can ask again");
    refresh.click();
    await settle();
    assert.equal(refreshes.length, 2, "Refresh models asks the endpoint again");
    pending[1].resolve({ ...S.model, providers: S.model.providers.map((item) => (item.id === "openai-compatible" ? { ...item, models: [], modelsRefreshedAt: 1_700_000_001_000 } : item)) });
    await settle();
    assert.match(picker.textContent, /This endpoint advertised no models\. Type the model ID/);
  } finally {
    view.destroy();
    main.remove();
  }
});

test("an endpoint that errors, or that lists nothing, keeps manual model IDs working", async (t) => {
  const { switches, refreshes, pending } = stubApi(t);
  const { main, view } = mount();
  try {
    let picker = await selectCustomProvider(main);
    pending[0].resolve({
      ...S.model,
      providers: S.model.providers.map((item) =>
        item.id === "openai-compatible" ? { ...item, modelsError: "localhost:11434 does not list its models (HTTP 404); type the model ID instead" } : item,
      ),
    });
    await settle();
    assert.match(picker.textContent, /does not list its models \(HTTP 404\); type the model ID instead You can still type a model ID\./);
    assert.equal(picker.querySelector('[role="combobox"]'), null, "no invented choices are offered");
    const model = picker.querySelector('[aria-label="Model ID"]');
    model.value = "manual-model";
    model.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(picker.querySelector('button[type="submit"]').disabled, false, "the manual fallback is not blocked by a failed lookup");
    picker.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle();
    assert.deepEqual(switches, [{ providerId: "openai-compatible", modelId: "manual-model", options: { thinking: "off", baseUrl: ENDPOINT } }]);

    publishModel({ ...S.model, providers: S.model.providers.map((item) => (item.id === "openai-compatible" ? { ...item, modelsError: undefined } : item)) });
    picker = main.querySelector('[aria-labelledby="picker-title"]');
    assert.equal(refreshes.length, 1);
  } finally {
    view.destroy();
    main.remove();
  }
});

test("an endpoint without a ready setup is never asked for models", async (t) => {
  const original = status();
  original.providers.find((item) => item.id === "openai-compatible").customSetup = { baseUrl: ENDPOINT, authMode: "unavailable", ready: false };
  const { refreshes } = stubApi(t, { initial: original });
  const { main, view } = mount(original);
  try {
    const picker = main.querySelector('[aria-labelledby="picker-title"]');
    const provider = picker.querySelector('[aria-label="Provider"]');
    assert.equal([...provider.options].some((option) => option.value === "openai-compatible"), false, "an unready endpoint is not offered in the picker");
    provider.value = "anthropic";
    provider.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    assert.equal(refreshes.length, 0, "nothing is fetched for a provider the owner has not set up");
  } finally {
    view.destroy();
    main.remove();
  }
});

test("saving Auth for the custom endpoint still never switches the model, and typing a base URL fetches nothing", async (t) => {
  const { initial, refreshes } = stubApi(t);
  const originalSave = api.saveProviderAuth;
  const saves = [];
  api.saveProviderAuth = async (providerId, options) => {
    saves.push({ providerId, options });
    return { ...S.model, providers: S.model.providers.map((item) => (item.id === providerId ? { ...item, customSetup: { baseUrl: options.baseUrl, authMode: "credentialed", ready: true }, hasSavedKey: true } : item)) };
  };
  t.after(() => (api.saveProviderAuth = originalSave));
  const { main, view } = mount(initial);
  try {
    const auth = main.querySelector('[aria-labelledby="auth-title"]');
    const provider = auth.querySelector('[aria-label="Authentication provider"]');
    provider.value = "openai-compatible";
    provider.dispatchEvent(new Event("change", { bubbles: true }));
    const keyless = auth.querySelector('input[type="checkbox"]');
    keyless.checked = false;
    keyless.dispatchEvent(new Event("change", { bubbles: true }));
    const endpoint = auth.querySelector('[aria-label="Base URL"]');
    endpoint.value = "https://models.example.test/gw/v1";
    endpoint.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
    assert.equal(refreshes.length, 0, "typing an endpoint never asks it for models");
    const key = auth.querySelector('[aria-label="API key"]');
    key.value = "synthetic-auth-key";
    key.dispatchEvent(new Event("input", { bubbles: true }));
    auth.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle();
    assert.deepEqual(saves, [{ providerId: "openai-compatible", options: { baseUrl: "https://models.example.test/gw/v1", clearApiKeyEnv: true, apiKey: "synthetic-auth-key" } }]);
    assert.equal(refreshes.length, 0, "saving setup is not a model-list request");
    assert.equal(S.model.provider, "anthropic", "Auth Save never switches the active model");
  } finally {
    view.destroy();
    main.remove();
  }
});

test("a failed refresh that keeps an advertised list still shows both the error and the caveat", async (t) => {
  const listed = status();
  const entry = listed.providers.find((item) => item.id === "openai-compatible");
  entry.models = [{ id: "llama3.1:latest", name: "llama3.1:latest" }];
  entry.modelsRefreshedAt = 1_700_000_000_000;
  entry.modelsError = "localhost:11434 could not list its models (HTTP 503)";
  const { refreshes } = stubApi(t, { initial: listed });
  const { main, view } = mount(listed);
  try {
    const picker = main.querySelector('[aria-labelledby="picker-title"]');
    const provider = picker.querySelector('[aria-label="Provider"]');
    provider.value = "openai-compatible";
    provider.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    assert.match(picker.textContent, /could not list its models \(HTTP 503\) You can still type a model ID\./);
    assert.match(picker.textContent, /1 models advertised by this endpoint\. An advertised model is not a promise/);
    const combo = picker.querySelector('[role="combobox"]');
    assert.ok(combo, "the retained list is still reachable through the combobox");
    combo.dispatchEvent(new Event("focus"));
    assert.deepEqual([...picker.querySelectorAll('[role="option"]:not([hidden])')].map((option) => option.dataset.id), ["llama3.1:latest"]);
    assert.equal(refreshes.length, 0, "a known answer is not re-asked just because the owner looked again");
  } finally {
    view.destroy();
    main.remove();
  }
});

test("a discovery answer for an endpoint the page already moved past never rewinds the picker", async (t) => {
  const { switches, refreshes, pending } = stubApi(t);
  const { main, view } = mount();
  try {
    const picker = await selectCustomProvider(main);
    assert.equal(refreshes.length, 1);
    // Auth Save (or a model event) moves the setup to another endpoint while the first answer is still in flight.
    const moved = status({ customSetup: { baseUrl: "https://models.example.test/gw/v1", authMode: "keyless", ready: true } });
    publishModel(moved);
    await settle();
    pending[0].resolve({
      ...status(),
      providers: status().providers.map((item) =>
        item.id === "openai-compatible" ? { ...item, models: [{ id: "old-endpoint-model", name: "old-endpoint-model" }], modelsRefreshedAt: 1_700_000_000_000 } : item,
      ),
    });
    await settle();
    const entry = S.model.providers.find((item) => item.id === "openai-compatible");
    assert.equal(entry.customSetup.baseUrl, "https://models.example.test/gw/v1", "the newer setup stands");
    assert.deepEqual(entry.models, [], "the old endpoint's list is not adopted");
    assert.equal(picker.querySelector('[role="combobox"]'), null, "no combobox appears from a dropped answer");
    assert.doesNotMatch(picker.textContent, /models advertised by this endpoint/);
    assert.equal(S.model.provider, "anthropic", "the active model is never rewound by a stale answer");
    assert.deepEqual(switches, []);
  } finally {
    view.destroy();
    main.remove();
  }
});

test("an answer for a replaced credential on the same endpoint is not adopted", async (t) => {
  const initial = status();
  initial.providers.find((item) => item.id === "openai-compatible").setupRevision = 1;
  const { refreshes, pending } = stubApi(t, { initial });
  const { main, view } = mount(initial);
  try {
    const picker = await selectCustomProvider(main);
    assert.equal(refreshes.length, 1);
    // Auth Save replaced the key: same URL, newer setup revision, and the server has cleared the list.
    const cleared = status({ hasSavedKey: true, customSetup: { baseUrl: ENDPOINT, authMode: "credentialed", ready: true } });
    cleared.providers.find((item) => item.id === "openai-compatible").setupRevision = 2;
    publishModel(cleared);
    await settle();
    pending[0].resolve({
      ...status(),
      providers: [{
        id: "openai-compatible",
        name: "OpenAI-compatible server",
        custom: true,
        hasSavedKey: false,
        hasEnvKey: false,
        customSetup: { baseUrl: ENDPOINT, authMode: "keyless", ready: true },
        setupRevision: 1,
        models: [{ id: "account-one-model", name: "account-one-model" }],
        modelsRefreshedAt: 1_700_000_000_000,
      }],
    });
    await settle();
    const entry = S.model.providers.find((item) => item.id === "openai-compatible");
    assert.equal(entry.setupRevision, 2, "the newer setup stands");
    assert.deepEqual(entry.models, [], "the replaced credential's list is not adopted");
    assert.equal(entry.modelsRefreshedAt, undefined);
    assert.equal(picker.querySelector('[role="combobox"]'), null);
    assert.doesNotMatch(picker.textContent, /models advertised by this endpoint/);
  } finally {
    view.destroy();
    main.remove();
  }
});

test("the combobox lists fetched models, filters as you type, and only ever fills the draft", async (t) => {
  const { switches, pending } = stubApi(t);
  const { main, view } = mount();
  const listOf = (picker) => [...picker.querySelectorAll('[role="option"]:not([hidden])')].map((option) => option.dataset.id);
  const key = (el, name) => el.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
  try {
    const picker = await selectCustomProvider(main);
    pending[0].resolve({
      ...S.model,
      providers: S.model.providers.map((item) =>
        item.id === "openai-compatible"
          ? { ...item, models: [{ id: "llama3.1:latest", name: "llama3.1:latest" }, { id: "qwen3-coder:30b", name: "Qwen3 Coder 30B" }], modelsRefreshedAt: 1_700_000_000_000 }
          : item,
      ),
    });
    await settle();

    const combo = picker.querySelector('[role="combobox"]');
    assert.ok(combo, "advertised models arrive as a searchable combobox, visible without knowing about datalist quirks");
    const list = picker.querySelector('[role="listbox"]');
    assert.equal(list.hidden, true, "the list starts closed");
    assert.equal(combo.getAttribute("aria-expanded"), "false");
    assert.equal(picker.querySelector('button[type="submit"]').disabled, true, "nothing is chosen yet");

    // Focusing shows every fetched model, without typing anything.
    combo.dispatchEvent(new Event("focus"));
    assert.equal(list.hidden, false);
    assert.equal(combo.getAttribute("aria-expanded"), "true");
    assert.deepEqual(listOf(picker), ["llama3.1:latest", "qwen3-coder:30b"]);
    assert.equal(picker.querySelector('button[type="submit"]').disabled, true, "opening the list chooses nothing");

    // Typing narrows the visible results; arrows and Enter choose one, into the draft only.
    combo.value = "coder";
    combo.dispatchEvent(new Event("input", { bubbles: true }));
    assert.deepEqual(listOf(picker), ["qwen3-coder:30b"], "a partial query filters on the ID and the display name");
    assert.equal(picker.querySelector('button[type="submit"]').disabled, false, "the typed draft can be switched to");
    key(combo, "ArrowDown");
    assert.equal(combo.getAttribute("aria-activedescendant"), picker.querySelector('[role="option"]:not([hidden])').id);
    key(combo, "Enter");
    assert.equal(combo.value, "qwen3-coder:30b", "Enter put the highlighted model into the field");
    assert.equal(list.hidden, true, "choosing closes the list");
    assert.deepEqual(switches, [], "choosing a model is still only a draft until Switch");

    // The explicit toggle reopens it with everything, whatever is in the field.
    picker.querySelector('[aria-label="Show models"]').click();
    assert.equal(list.hidden, false);
    assert.deepEqual(listOf(picker), ["llama3.1:latest", "qwen3-coder:30b"], "opening again shows every fetched model");
    key(combo, "Escape");
    assert.equal(list.hidden, true, "Escape closes the list");
    assert.equal(combo.value, "qwen3-coder:30b", "Escape never throws the draft away");

    // A query with no match says so, and a typed ID still works.
    combo.dispatchEvent(new Event("focus"));
    combo.value = "not-a-listed-model";
    combo.dispatchEvent(new Event("input", { bubbles: true }));
    const empty = picker.querySelector(".combo-empty");
    assert.equal(empty.hidden, false);
    assert.match(empty.textContent, /No advertised model matches “not-a-listed-model”\. Switch still uses the typed ID\./);
    assert.deepEqual(listOf(picker), []);
    assert.equal(picker.querySelector('button[type="submit"]').disabled, false, "an unlisted ID is still a valid draft");
    picker.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle();
    assert.deepEqual(switches, [{ providerId: "openai-compatible", modelId: "not-a-listed-model", options: { thinking: "off", baseUrl: ENDPOINT } }]);
  } finally {
    view.destroy();
    main.remove();
  }
});

test("clicking an advertised model in the combobox fills the draft and leaves switching to the Switch button", async (t) => {
  const { switches, pending } = stubApi(t);
  const { main, view } = mount();
  try {
    const picker = await selectCustomProvider(main);
    pending[0].resolve({
      ...S.model,
      providers: S.model.providers.map((item) =>
        item.id === "openai-compatible" ? { ...item, models: [{ id: "llama3.1:latest", name: "llama3.1:latest" }], modelsRefreshedAt: 1_700_000_000_000 } : item,
      ),
    });
    await settle();
    picker.querySelector('[role="combobox"]').dispatchEvent(new Event("focus"));
    const option = picker.querySelector('[role="option"]');
    option.dispatchEvent(new Event("mousedown", { bubbles: true }));
    option.dispatchEvent(new Event("click", { bubbles: true }));
    assert.equal(picker.querySelector('[role="combobox"]').value, "llama3.1:latest");
    assert.deepEqual(switches, [], "a click only fills the draft");
    assert.equal(S.model.provider, "anthropic", "the running model has not changed");
    const switchButton = picker.querySelector('button[type="submit"]');
    assert.equal(switchButton.disabled, false);
    switchButton.click();
    await settle();
    assert.deepEqual(switches, [{ providerId: "openai-compatible", modelId: "llama3.1:latest", options: { thinking: "off", baseUrl: ENDPOINT } }]);
  } finally {
    view.destroy();
    main.remove();
  }
});

test("opening the combobox with its toggle moves focus into the field, and Escape closes it from either control", async (t) => {
  const { pending } = stubApi(t);
  const { main, view } = mount();
  const key = (el, name) => el.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
  try {
    const picker = await selectCustomProvider(main);
    pending[0].resolve({
      ...S.model,
      providers: S.model.providers.map((item) =>
        item.id === "openai-compatible" ? { ...item, models: [{ id: "llama3.1:latest", name: "llama3.1:latest" }], modelsRefreshedAt: 1_700_000_000_000 } : item,
      ),
    });
    await settle();
    const toggle = picker.querySelector('[aria-label="Show models"]');
    const input = picker.querySelector('[role="combobox"]');
    toggle.click();
    assert.equal(picker.querySelector('[role="listbox"]').hidden, false, "the toggle opens the list");
    assert.equal(document.activeElement, input, "opening leaves the caret in the field, so typing filters straight away");
    key(toggle, "Escape");
    assert.equal(picker.querySelector('[role="listbox"]').hidden, true, "Escape closes the list from the toggle too");
    input.dispatchEvent(new Event("focus"));
    assert.equal(picker.querySelector('[role="listbox"]').hidden, false);
    key(input, "Escape");
    assert.equal(picker.querySelector('[role="listbox"]').hidden, true);
  } finally {
    view.destroy();
    main.remove();
  }
});

test("Enter in the model field never submits the form by itself", async (t) => {
  const { switches, pending } = stubApi(t);
  const { main, view } = mount();
  const enter = (el) => {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    el.dispatchEvent(event);
    return event;
  };
  try {
    const picker = await selectCustomProvider(main);
    pending[0].resolve({
      ...S.model,
      providers: S.model.providers.map((item) =>
        item.id === "openai-compatible" ? { ...item, models: [{ id: "llama3.1:latest", name: "llama3.1:latest" }], modelsRefreshedAt: 1_700_000_000_000 } : item,
      ),
    });
    await settle();
    const combo = picker.querySelector('[role="combobox"]');
    combo.dispatchEvent(new Event("focus"));
    // Pick with the keyboard, then a second Enter: that must not become an implicit form submit (Switch).
    combo.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    enter(combo);
    assert.equal(combo.value, "llama3.1:latest");
    const second = enter(combo);
    assert.equal(second.defaultPrevented, true, "Enter with the list closed does not submit the form");
    assert.deepEqual(switches, [], "nothing is switched without pressing Switch");
  } finally {
    view.destroy();
    main.remove();
  }
});

test("a discovery answer keeps focus and the caret in a draft the owner is typing", async (t) => {
  const { switches, refreshes, pending } = stubApi(t);
  const { main, view } = mount();
  try {
    const picker = await selectCustomProvider(main);
    const field = picker.querySelector('[aria-label="Model ID"]');
    field.focus();
    assert.equal(document.activeElement, field);
    field.value = "half-typed";
    field.setSelectionRange(4, 4);
    field.dispatchEvent(new Event("input", { bubbles: true }));

    pending[0].resolve({
      ...S.model,
      providers: S.model.providers.map((item) =>
        item.id === "openai-compatible" ? { ...item, models: [{ id: "llama3.1:latest", name: "llama3.1:latest" }], modelsRefreshedAt: 1_700_000_000_000 } : item,
      ),
    });
    await settle();

    const again = picker.querySelector('[role="combobox"]');
    assert.ok(again, "the answer turned the field into a combobox");
    assert.equal(again.value, "half-typed", "the draft survived");
    assert.equal(document.activeElement, again, "focus stays in the field, so typing can continue");
    assert.equal(again.selectionStart, 4, "the caret is where the owner left it");
    assert.equal(refreshes.length, 1);

    again.setSelectionRange(10, 10);
    again.value = "half-typed-model";
    again.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(picker.querySelector('button[type="submit"]').disabled, false, "typing after the answer still edits the draft");
    picker.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await settle();
    assert.deepEqual(switches, [{ providerId: "openai-compatible", modelId: "half-typed-model", options: { thinking: "off", baseUrl: ENDPOINT } }]);
  } finally {
    view.destroy();
    main.remove();
  }
});

test("a query with no match reports the combobox as collapsed, and typing again reopens it", async (t) => {
  const { pending } = stubApi(t);
  const { main, view } = mount();
  try {
    const picker = await selectCustomProvider(main);
    pending[0].resolve({
      ...S.model,
      providers: S.model.providers.map((item) =>
        item.id === "openai-compatible" ? { ...item, models: [{ id: "llama3.1:latest", name: "llama3.1:latest" }], modelsRefreshedAt: 1_700_000_000_000 } : item,
      ),
    });
    await settle();
    const combo = picker.querySelector('[role="combobox"]');
    const toggle = picker.querySelector('[aria-label="Show models"]');
    const list = picker.querySelector('[role="listbox"]');
    combo.dispatchEvent(new Event("focus"));
    combo.value = "zzz";
    combo.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(list.hidden, true);
    assert.equal(picker.querySelector(".combo-empty").hidden, false);
    assert.equal(combo.getAttribute("aria-expanded"), "false", "no popup is open, so the combobox is not expanded");
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    combo.value = "llama";
    combo.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(list.hidden, false);
    assert.equal(combo.getAttribute("aria-expanded"), "true", "a matching query opens the list again");
    assert.equal(picker.querySelector(".combo-empty").hidden, true);
  } finally {
    view.destroy();
    main.remove();
  }
});

test("after a rebuild restores a closed field, the next focus opens the list again", async (t) => {
  const { pending } = stubApi(t);
  const { main, view } = mount();
  try {
    const picker = await selectCustomProvider(main);
    const field = picker.querySelector('[aria-label="Model ID"]');
    field.focus();
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    pending[0].resolve({
      ...S.model,
      providers: S.model.providers.map((item) =>
        item.id === "openai-compatible" ? { ...item, models: [{ id: "llama3.1:latest", name: "llama3.1:latest" }], modelsRefreshedAt: 1_700_000_000_000 } : item,
      ),
    });
    await settle();
    const combo = picker.querySelector('[role="combobox"]');
    assert.equal(document.activeElement, combo, "focus survived the rebuild");
    assert.equal(picker.querySelector('[role="listbox"]').hidden, true, "a field that was closed stays closed for that restore");
    combo.blur();
    combo.focus();
    assert.equal(picker.querySelector('[role="listbox"]').hidden, false, "a later, deliberate focus opens the list as usual");
  } finally {
    view.destroy();
    main.remove();
  }
});

test("typing a query that matches an advertised ID exactly keeps filtering instead of showing everything", async (t) => {
  const { pending } = stubApi(t);
  const { main, view } = mount();
  try {
    const picker = await selectCustomProvider(main);
    pending[0].resolve({
      ...S.model,
      providers: S.model.providers.map((item) =>
        item.id === "openai-compatible"
          ? { ...item, models: [{ id: "llama3.1:latest", name: "llama3.1:latest" }, { id: "qwen3-coder:30b", name: "Qwen3 Coder 30B" }], modelsRefreshedAt: 1_700_000_000_000 }
          : item,
      ),
    });
    await settle();
    const combo = picker.querySelector('[role="combobox"]');
    combo.dispatchEvent(new Event("focus"));
    combo.value = "llama3.1:latest";
    combo.dispatchEvent(new Event("input", { bubbles: true }));
    assert.deepEqual(
      [...picker.querySelectorAll('[role="option"]:not([hidden])')].map((option) => option.dataset.id),
      ["llama3.1:latest"],
      "an exact match is still what the owner is typing, not a reason to show unrelated models",
    );
  } finally {
    view.destroy();
    main.remove();
  }
});

test("an arrow key that opens the list also highlights a model, so Enter picks it", async (t) => {
  const { switches, pending } = stubApi(t);
  const { main, view } = mount();
  try {
    const picker = await selectCustomProvider(main);
    pending[0].resolve({
      ...S.model,
      providers: S.model.providers.map((item) =>
        item.id === "openai-compatible" ? { ...item, models: [{ id: "llama3.1:latest", name: "llama3.1:latest" }], modelsRefreshedAt: 1_700_000_000_000 } : item,
      ),
    });
    await settle();
    const combo = picker.querySelector('[role="combobox"]');
    combo.blur();
    combo.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    assert.equal(picker.querySelector('[role="listbox"]').hidden, false, "the arrow opened the list");
    assert.ok(combo.getAttribute("aria-activedescendant"), "and highlighted the first model");
    combo.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    assert.equal(combo.value, "llama3.1:latest");
    assert.deepEqual(switches, [], "still only a draft");
  } finally {
    view.destroy();
    main.remove();
  }
});

test("a model picked from the catalog is dropped when the endpoint changes, and thinking resets with it", async (t) => {
  const endpointB = "https://models.example.test/gw/v1";
  const listed = status();
  const entry = listed.providers.find((item) => item.id === "openai-compatible");
  entry.models = [{ id: "llama3.1:latest", name: "llama3.1:latest" }];
  entry.modelsRefreshedAt = 1_700_000_000_000;
  const { switches } = stubApi(t, { initial: listed });
  const { main, view } = mount(listed);
  try {
    const picker = main.querySelector('[aria-labelledby="picker-title"]');
    const provider = picker.querySelector('[aria-label="Provider"]');
    provider.value = "openai-compatible";
    provider.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    const combo = picker.querySelector('[role="combobox"]');
    combo.dispatchEvent(new Event("focus"));
    picker.querySelector('[role="option"]').dispatchEvent(new Event("click", { bubbles: true }));
    assert.equal(combo.value, "llama3.1:latest");
    assert.deepEqual(switches, []);

    // Another tab moves the remembered endpoint: the picked draft belonged to A's catalog and goes with it.
    publishModel({
      ...S.model,
      providers: S.model.providers.map((item) =>
        item.id === "openai-compatible" ? { ...item, customSetup: { baseUrl: endpointB, authMode: "keyless", ready: true }, models: [] } : item,
      ),
    });
    await settle();
    const field = picker.querySelector('[aria-label="Model ID"]');
    assert.equal(field?.value ?? "", "", "a catalog pick is dropped with the catalog it came from");
    assert.equal(picker.querySelector('button[type="submit"]').disabled, true, "and nothing can be switched by accident");
  } finally {
    view.destroy();
    main.remove();
  }
});

test("typing an exact advertised ID after a no-match query keeps filtering", async (t) => {
  const { pending } = stubApi(t);
  const { main, view } = mount();
  try {
    const picker = await selectCustomProvider(main);
    pending[0].resolve({
      ...S.model,
      providers: S.model.providers.map((item) =>
        item.id === "openai-compatible"
          ? { ...item, models: [{ id: "llama3.1:latest", name: "llama3.1:latest" }, { id: "qwen3-coder:30b", name: "Qwen3 Coder 30B" }], modelsRefreshedAt: 1_700_000_000_000 }
          : item,
      ),
    });
    await settle();
    const combo = picker.querySelector('[role="combobox"]');
    combo.dispatchEvent(new Event("focus"));
    combo.value = "not-listed";
    combo.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(picker.querySelector(".combo-empty").hidden, false, "no match collapses the list");
    // The list is closed now: the next keystrokes go through the reopen path, which must not stop filtering.
    combo.value = "llama3.1:latest";
    combo.dispatchEvent(new Event("input", { bubbles: true }));
    assert.deepEqual(
      [...picker.querySelectorAll('[role="option"]:not([hidden])')].map((option) => option.dataset.id),
      ["llama3.1:latest"],
      "an exact match typed after a no-match query is still a filter, not a reason to list everything",
    );
    assert.equal(picker.querySelector(".combo-empty").hidden, true);
  } finally {
    view.destroy();
    main.remove();
  }
});

test("a credential replaced at the same endpoint drops a catalog pick but keeps a typed draft", async (t) => {
  const listed = status();
  const entry = listed.providers.find((item) => item.id === "openai-compatible");
  entry.models = [{ id: "llama3.1:latest", name: "llama3.1:latest" }];
  entry.modelsRefreshedAt = 1_700_000_000_000;
  entry.setupRevision = 1;
  stubApi(t, { initial: listed });
  const { main, view } = mount(listed);
  try {
    const picker = main.querySelector('[aria-labelledby="picker-title"]');
    const provider = picker.querySelector('[aria-label="Provider"]');
    provider.value = "openai-compatible";
    provider.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    picker.querySelector('[role="combobox"]').dispatchEvent(new Event("focus"));
    picker.querySelector('[role="option"]').dispatchEvent(new Event("click", { bubbles: true }));
    assert.equal(picker.querySelector('[role="combobox"]').value, "llama3.1:latest");

    // Auth replaces the key at the same URL: same endpoint, new revision, catalog cleared by the daemon.
    publishModel({
      ...S.model,
      providers: S.model.providers.map((item) =>
        item.id === "openai-compatible"
          ? { ...item, hasSavedKey: true, setupRevision: 2, models: [], modelsRefreshedAt: undefined, customSetup: { baseUrl: ENDPOINT, authMode: "credentialed", ready: true } }
          : item,
      ),
    });
    await settle();
    assert.equal(picker.querySelector('[role="combobox"]')?.value ?? "", "", "a pick from the replaced credential's catalog is not offered");
    assert.equal(picker.querySelector('button[type="submit"]').disabled, true);

    const manual = picker.querySelector('[aria-label="Model ID"]');
    manual.value = "hand-typed-for-new-key";
    manual.dispatchEvent(new Event("input", { bubbles: true }));
    publishModel({
      ...S.model,
      providers: S.model.providers.map((item) => (item.id === "openai-compatible" ? { ...item, setupRevision: 3 } : item)),
    });
    await settle();
    assert.equal(picker.querySelector('[aria-label="Model ID"]')?.value, "hand-typed-for-new-key", "a typed draft survives a credential change");
  } finally {
    view.destroy();
    main.remove();
  }
});

test("the toggle shows the catalog even after an unmatched manual ID", async (t) => {
  const { pending } = stubApi(t);
  const { main, view } = mount();
  try {
    const picker = await selectCustomProvider(main);
    pending[0].resolve({
      ...S.model,
      providers: S.model.providers.map((item) =>
        item.id === "openai-compatible"
          ? { ...item, models: [{ id: "llama3.1:latest", name: "llama3.1:latest" }, { id: "qwen3-coder:30b", name: "Qwen3 Coder 30B" }], modelsRefreshedAt: 1_700_000_000_000 }
          : item,
      ),
    });
    await settle();
    const combo = picker.querySelector('[role="combobox"]');
    combo.dispatchEvent(new Event("focus"));
    combo.value = "not-a-listed-model";
    combo.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(picker.querySelector(".combo-empty").hidden, false);

    picker.querySelector('[aria-label="Show models"]').click();
    assert.deepEqual(
      [...picker.querySelectorAll('[role="option"]:not([hidden])')].map((option) => option.dataset.id),
      ["llama3.1:latest", "qwen3-coder:30b"],
      "an explicit open lists the fetched models even though the field holds an unlisted ID",
    );
    assert.equal(combo.value, "not-a-listed-model", "and the typed draft is untouched");
    assert.equal(picker.querySelector(".combo-empty").hidden, true);
    assert.equal(combo.getAttribute("aria-expanded"), "true");
  } finally {
    view.destroy();
    main.remove();
  }
});

test("a model event while the list is filtered keeps the filter and the highlighted option", async (t) => {
  const listed = status();
  const entry = listed.providers.find((item) => item.id === "openai-compatible");
  entry.models = [{ id: "llama3.1:latest", name: "llama3.1:latest" }, { id: "qwen3-coder:30b", name: "Qwen3 Coder 30B" }];
  entry.modelsRefreshedAt = 1_700_000_000_000;
  entry.setupRevision = 1;
  stubApi(t, { initial: listed });
  const { main, view } = mount(listed);
  try {
    const picker = main.querySelector('[aria-labelledby="picker-title"]');
    const provider = picker.querySelector('[aria-label="Provider"]');
    provider.value = "openai-compatible";
    provider.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    let combo = picker.querySelector('[role="combobox"]');
    combo.focus();
    combo.value = "coder";
    combo.dispatchEvent(new Event("input", { bubbles: true }));
    combo.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    const highlighted = document.getElementById(combo.getAttribute("aria-activedescendant"))?.dataset.id;
    assert.equal(highlighted, "qwen3-coder:30b", "an option is highlighted while the owner navigates");
    assert.equal(document.activeElement, combo, "the field is focused while the owner navigates the filtered list");

    publishModel({ ...S.model, error: "synthetic background model event" });
    await settle();
    combo = picker.querySelector('[role="combobox"]');
    assert.equal(combo.value, "coder", "the typed query survives");
    assert.equal(picker.querySelector('[role="listbox"]').hidden, false, "the open list is still open");
    assert.deepEqual(
      [...picker.querySelectorAll('[role="option"]:not([hidden])')].map((option) => option.dataset.id),
      ["qwen3-coder:30b"],
      "and the list stays filtered as the owner left it",
    );
    assert.equal(document.getElementById(combo.getAttribute("aria-activedescendant"))?.dataset.id, highlighted, "the highlighted option is the same");
  } finally {
    view.destroy();
    main.remove();
  }
});

test("a query that matches every model is still a filter after the catalog changes", async (t) => {
  const listed = status();
  const entry = listed.providers.find((item) => item.id === "openai-compatible");
  entry.models = [{ id: "coder-1", name: "Coder 1" }, { id: "coder-2", name: "Coder 2" }];
  entry.modelsRefreshedAt = 1_700_000_000_000;
  entry.setupRevision = 1;
  stubApi(t, { initial: listed });
  const { main, view } = mount(listed);
  try {
    const picker = main.querySelector('[aria-labelledby="picker-title"]');
    const provider = picker.querySelector('[aria-label="Provider"]');
    provider.value = "openai-compatible";
    provider.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    const combo = picker.querySelector('[role="combobox"]');
    combo.focus();
    combo.value = "coder";
    combo.dispatchEvent(new Event("input", { bubbles: true }));
    assert.equal(picker.querySelectorAll('[role="option"]:not([hidden])').length, 2, "the query matches both models");

    const updated = status();
    const updatedEntry = updated.providers.find((item) => item.id === "openai-compatible");
    updatedEntry.models = [...entry.models, { id: "other-model", name: "Other" }];
    updatedEntry.modelsRefreshedAt = 1_700_000_000_500;
    updatedEntry.setupRevision = 1;
    publishModel({ ...updated, error: "synthetic background model event" });
    await settle();
    assert.deepEqual(
      [...picker.querySelectorAll('[role="option"]:not([hidden])')].map((option) => option.dataset.id),
      ["coder-1", "coder-2"],
      "the query still filters, so the new unrelated model is not offered",
    );
  } finally {
    view.destroy();
    main.remove();
  }
});
