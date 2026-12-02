import { test, beforeEach, after } from "node:test";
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

// ---------------------------------------------------------------- browser fakes

class FakeNotification {
  static permission = "default";
  static next = "granted";
  static requested = 0;
  static shown = [];
  static requestPermission() {
    FakeNotification.requested++;
    FakeNotification.permission = FakeNotification.next;
    return Promise.resolve(FakeNotification.permission);
  }
  constructor(title, options) {
    this.title = title;
    this.options = options;
    this.closed = false;
    FakeNotification.shown.push(this);
  }
  close() {
    this.closed = true;
  }
}

class FakeAudioContext {
  static created = [];
  constructor() {
    this.state = "running";
    this.currentTime = 10;
    this.destination = { kind: "destination" };
    this.oscillators = [];
    this.gains = [];
    this.resumed = 0;
    FakeAudioContext.created.push(this);
  }
  resume() {
    this.resumed++;
    this.state = "running";
    return Promise.resolve();
  }
  createOscillator() {
    const osc = {
      type: "sine",
      freq: [],
      frequency: { setValueAtTime: (v, t) => osc.freq.push([v, t]) },
      connectedTo: null,
      connect: (node) => (osc.connectedTo = node),
      disconnect() {},
      start: (t) => (osc.startAt = t),
      stop: (t) => (osc.stopAt = t),
    };
    this.oscillators.push(osc);
    return osc;
  }
  createGain() {
    const g = {
      calls: [],
      gain: {
        setValueAtTime: (v, t) => g.calls.push(["set", v, t]),
        exponentialRampToValueAtTime: (v, t) => g.calls.push(["exp", v, t]),
      },
      connectedTo: null,
      connect: (node) => (g.connectedTo = node),
      disconnect() {},
    };
    this.gains.push(g);
    return g;
  }
}

let visibility = "visible";
let hasFocus = true;
Object.defineProperty(browser.document, "visibilityState", { configurable: true, get: () => visibility });
browser.document.hasFocus = () => hasFocus;
let windowFocus = 0;
browser.focus = () => windowFocus++;

globalThis.Notification = FakeNotification;
globalThis.AudioContext = FakeAudioContext;

const realSetInterval = globalThis.setInterval;
globalThis.setInterval = () => 0;
const N = await import("../public/notifications.js");
const { S, setState } = await import("../public/state.js");
const { modelView } = await import("../public/model.js");
const { api } = await import("../public/api.js");
globalThis.setInterval = realSetInterval;
after(() => browser.close());

const { loadSettings, saveSettings, updateSettings, permissionState, requestDesktopPermission, playChime, sendTestNotification, notifyForEvent, describeEvent, oneLine, SETTINGS_KEY, soundCooldownMs } = N;

const direct = { id: "dm", kind: "direct", mode: "chat", name: "dm", members: [{ id: "me", me: true, name: "Me" }, { id: "ana", name: "Ana" }] };
const group = { id: "grp", kind: "group", mode: "chat", name: "Builders", members: [{ id: "me", me: true, name: "Me" }, { id: "ana", name: "Ana" }, { id: "bo", name: "Bo" }] };
const chill = { id: "chill", kind: "group", mode: "conversation", name: "Chill Zone", members: [{ id: "me", me: true }, { id: "ana", name: "Ana" }] };

let clock = 1_000_000;
const realNow = Date.now;
Date.now = () => clock;
after(() => (Date.now = realNow));

function reset({ desktop = true, sound = true, permission = "granted" } = {}) {
  N._resetForTests();
  localStorage.clear();
  FakeNotification.permission = permission;
  FakeNotification.next = "granted";
  FakeNotification.requested = 0;
  FakeNotification.shown = [];
  FakeAudioContext.created = [];
  globalThis.Notification = FakeNotification;
  globalThis.AudioContext = FakeAudioContext;
  visibility = "hidden";
  hasFocus = false;
  windowFocus = 0;
  clock += 60_000;
  setState({ me: { id: "me", name: "Me" }, channels: [direct, group, chill] });
  S.view = { name: "owner" };
  saveSettings({ desktop, sound });
}

const chimes = () => FakeAudioContext.created.flatMap((c) => c.oscillators).length;
const nav = () => {
  const calls = [];
  return { calls, navigate: (v) => calls.push(v) };
};

beforeEach(() => reset());

// ---------------------------------------------------------------- settings

test("settings default to off with every category on, and persist under spencer.notifications", () => {
  localStorage.clear();
  N._resetForTests();
  assert.deepEqual(loadSettings(), { desktop: false, sound: false, categories: { attention: true, messages: true, owner: true } });
  updateSettings({ sound: true, categories: { messages: false } });
  assert.deepEqual(JSON.parse(localStorage.getItem(SETTINGS_KEY)), { desktop: false, sound: true, categories: { attention: true, messages: false, owner: true } });
  updateSettings({ categories: { owner: false } });
  assert.deepEqual(loadSettings().categories, { attention: true, messages: false, owner: false }, "category updates merge");
});

test("corrupt or partial stored settings fall back to safe defaults", () => {
  localStorage.setItem(SETTINGS_KEY, "{not json");
  N._resetForTests();
  assert.equal(loadSettings().desktop, false);
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({ desktop: "yes", sound: true, categories: { owner: 0 } }));
  assert.deepEqual(loadSettings(), { desktop: false, sound: true, categories: { attention: true, messages: true, owner: true } });
  localStorage.setItem(SETTINGS_KEY, "null");
  assert.equal(loadSettings().sound, false);
});

test("settings survive storage that throws (private browsing) for the session", () => {
  const real = globalThis.localStorage;
  globalThis.localStorage = {
    getItem() {
      throw new Error("blocked");
    },
    setItem() {
      throw new Error("blocked");
    },
  };
  try {
    N._resetForTests();
    assert.equal(loadSettings().sound, false);
    updateSettings({ sound: true });
    assert.equal(loadSettings().sound, true, "kept in memory");
  } finally {
    globalThis.localStorage = real;
  }
});

// ---------------------------------------------------------------- permission

test("permission states: unsupported, default → granted, default → denied, no re-ask once decided", async () => {
  delete globalThis.Notification;
  assert.equal(permissionState(), "unsupported");
  assert.equal(await requestDesktopPermission(), "unsupported");
  globalThis.Notification = FakeNotification;

  FakeNotification.permission = "default";
  assert.equal(permissionState(), "default");
  assert.equal(await requestDesktopPermission(), "granted");
  assert.equal(FakeNotification.requested, 1);

  FakeNotification.permission = "default";
  FakeNotification.next = "denied";
  assert.equal(await requestDesktopPermission(), "denied");
  assert.equal(await requestDesktopPermission(), "denied");
  assert.equal(FakeNotification.requested, 2, "a decided permission is not asked again");
});

test("events never ask for permission on their own", () => {
  reset({ permission: "default" });
  notifyForEvent({ type: "message", ch: "dm", message: { id: "m-perm", type: "chat", from: "ana", text: "hi", mine: false } }, {});
  assert.equal(FakeNotification.requested, 0);
  assert.equal(FakeNotification.shown.length, 0, "no popup without permission");
  assert.equal(chimes(), 2, "the chime does not need permission");
});

// ---------------------------------------------------------------- the six events

test("request: pending approval pops up, chimes, and opens Needs you", () => {
  const { calls, navigate } = nav();
  const ev = { type: "request", request: { id: "r1", kind: "peer", state: "pending", fromName: "Ana's Spencer", channelName: "dm", text: "Run the **deploy**\nscript please" } };
  assert.deepEqual(notifyForEvent(ev, { navigate }), { desktop: true, sound: true });
  const [n] = FakeNotification.shown;
  assert.equal(n.title, "Ana's Spencer asks for your approval");
  assert.equal(n.options.body, "Run the deploy script please");
  assert.equal(n.options.tag, "spencer:req:r1");
  assert.equal(n.options.icon, "/favicon.svg");
  n.onclick();
  assert.deepEqual(calls, [{ name: "inbox" }]);
  assert.equal(windowFocus, 1);
  assert.equal(n.closed, true);
  assert.deepEqual(FakeAudioContext.created[0].oscillators.map((o) => o.freq[0][0]), [659.25, 783.99, 987.77], "attention tone");

  const paused = describeEvent({ type: "request", request: { id: "r2", kind: "continue", state: "pending", channelName: "Builders" } });
  assert.equal(paused.title, "Your Spencer paused a conversation");
  assert.equal(paused.body, "Builders: continue or stop?");
});

test("secret_request: shows only the label and opens the owner chat", () => {
  const { calls, navigate } = nav();
  notifyForEvent({ type: "secret_request", request: { id: "s1", state: "pending", label: "GitHub token", reason: "sk-live-should-not-show", secret: "hunter2" } }, { navigate });
  const [n] = FakeNotification.shown;
  assert.equal(n.title, "Spencer needs a secret from you");
  assert.equal(n.options.body, "GitHub token");
  assert.equal(n.options.tag, "spencer:secret:s1");
  assert.ok(!JSON.stringify({ title: n.title, ...n.options }).includes("hunter2"));
  assert.ok(!n.options.body.includes("sk-live"));
  n.onclick();
  assert.deepEqual(calls, [{ name: "owner" }]);
});

test("transfer: notifies when it starts needing action, not for my own or already-pending ones", () => {
  const { calls, navigate } = nav();
  const offer = { tid: "t1", ch: "dm", direction: "in", state: "offered", peerName: "Ana", name: "report.pdf", initiatedBy: "peer" };
  notifyForEvent({ type: "transfer", transfer: offer }, { navigate });
  const [n] = FakeNotification.shown;
  assert.equal(n.title, "Ana wants to send you a file");
  assert.equal(n.options.body, "report.pdf");
  assert.equal(n.options.tag, "spencer:xfer:t1");
  n.onclick();
  assert.deepEqual(calls, [{ name: "inbox" }]);

  const out = { tid: "t2", ch: "dm", direction: "out", state: "awaiting_approval", peerName: "Ana", name: "notes.md", initiatedBy: "owner-agent" };
  assert.equal(describeEvent({ type: "transfer", transfer: out }).title, "A file transfer needs your approval");
  assert.equal(describeEvent({ type: "transfer", transfer: out }).body, "notes.md to Ana");
  assert.equal(describeEvent({ type: "transfer", transfer: { ...out, initiatedBy: "owner" } }), null, "my own transfer");
  assert.equal(describeEvent({ type: "transfer", transfer: { ...offer, state: "receiving" } }), null, "no action needed");
  assert.equal(describeEvent({ type: "transfer", transfer: offer }, offer), null, "already needed action");
  assert.notEqual(describeEvent({ type: "transfer", transfer: { ...offer, tid: "t3" } }, { ...offer, state: "accepted" }), null, "transition into needing action");
});

test("context_reset: only proposals waiting on my vote, opening the channel", () => {
  const { calls, navigate } = nav();
  const p = { proposalId: "p1", ch: "grp", proposerId: "ana", state: "pending", approvals: { ana: true }, reason: "Too long, start fresh" };
  notifyForEvent({ type: "context_reset", proposal: p }, { navigate });
  const [n] = FakeNotification.shown;
  assert.equal(n.title, "Builders wants to clear context");
  assert.equal(n.options.body, "Too long, start fresh");
  assert.equal(n.options.tag, "spencer:reset:p1");
  n.onclick();
  assert.deepEqual(calls, [{ name: "channel", ch: "grp" }]);

  assert.equal(describeEvent({ type: "context_reset", proposal: { ...p, proposerId: "me" } }), null, "I proposed it");
  assert.equal(describeEvent({ type: "context_reset", proposal: { ...p, approvals: { me: true } } }), null, "I already voted");
  assert.equal(describeEvent({ type: "context_reset", proposal: { ...p, state: "applied" } }), null);
  assert.equal(describeEvent({ type: "context_reset", proposal: { ...p, approvals: { ana: true, bo: true } } }, p), null, "another vote on a known proposal");
});

test("message: peer chat in direct and group channels, titled by channel and sender", () => {
  const { calls, navigate } = nav();
  notifyForEvent({ type: "message", ch: "dm", message: { id: "m1", type: "chat", from: "ana", text: "Hello   there\n\nfriend", mine: false } }, { navigate });
  notifyForEvent({ type: "message", ch: "grp", message: { id: "m2", type: "chat", from: "bo", text: "x".repeat(400), mine: false } }, { navigate });
  const [a, b] = FakeNotification.shown;
  assert.equal(a.title, "Ana");
  assert.equal(a.options.body, "Hello there friend");
  assert.equal(a.options.tag, "spencer:msg:m1");
  assert.equal(b.title, "Bo in Builders");
  assert.ok(b.options.body.length <= 140 && b.options.body.endsWith("…"), "body is truncated to one short line");
  b.onclick();
  assert.deepEqual(calls, [{ name: "channel", ch: "grp" }]);
  assert.deepEqual(FakeAudioContext.created[0].oscillators.map((o) => o.freq[0][0]), [523.25, 783.99], "message tone");
});

test("owner: Spencer's replies notify, my own lines and notes do not", () => {
  const { calls, navigate } = nav();
  notifyForEvent({ type: "owner", item: { id: "o1", role: "assistant", text: "Done. I opened the PR." } }, { navigate });
  const [n] = FakeNotification.shown;
  assert.equal(n.title, "Spencer");
  assert.equal(n.options.body, "Done. I opened the PR.");
  assert.equal(n.options.tag, "spencer:owner:o1");
  n.onclick();
  assert.deepEqual(calls, [{ name: "owner" }]);
  assert.equal(describeEvent({ type: "owner", item: { id: "o2", role: "user", text: "do it" } }), null);
  assert.equal(describeEvent({ type: "owner", item: { id: "o3", role: "note", text: "note" } }), null);
  assert.equal(describeEvent({ type: "owner", item: { id: "o4", role: "assistant", text: "  " } }), null, "empty text");
  assert.notEqual(describeEvent({ type: "owner", item: { id: "o5", role: "assistant", text: "now text" } }, { id: "o5", role: "assistant", text: "" }), null, "text arrives later");
  assert.equal(describeEvent({ type: "owner", item: { id: "o6", role: "assistant", text: "more" } }, { id: "o6", role: "assistant", text: "some" }), null, "update of a reply");
});

// ---------------------------------------------------------------- suppression

test("nothing notifies before the first state load", () => {
  S.loaded = false;
  assert.equal(notifyForEvent({ type: "owner", item: { id: "early", role: "assistant", text: "hi" } }, {}), null);
  assert.equal(FakeNotification.shown.length + chimes(), 0);
  S.loaded = true;
});

test("my own messages, non-chat messages, and Conversations channels (Chill Zone) never notify", () => {
  const send = (ch, message) => notifyForEvent({ type: "message", ch, message: { type: "chat", from: "ana", text: "hi", mine: false, ...message } }, {});
  send("dm", { id: "a", mine: true });
  send("dm", { id: "b", type: "status" });
  send("chill", { id: "c" });
  send("grp", { id: "d", convo: { id: "x" } });
  assert.equal(FakeNotification.shown.length + chimes(), 0);
});

test("updates to known items and repeated events notify once", () => {
  const msg = { id: "dup", type: "chat", from: "ana", text: "hi", mine: false };
  notifyForEvent({ type: "message", ch: "dm", message: msg }, {});
  notifyForEvent({ type: "message", ch: "dm", message: { ...msg, seq: 7 } }, {}); // channel not loaded: no prev, same tag
  notifyForEvent({ type: "message", ch: "dm", message: { id: "dup2", ...msg } }, { prev: msg });
  const req = { id: "rq", kind: "peer", state: "pending", text: "x" };
  notifyForEvent({ type: "request", request: req }, {});
  notifyForEvent({ type: "request", request: { ...req, id: "rq2" } }, { prev: req });
  assert.deepEqual(FakeNotification.shown.map((n) => n.options.tag), ["spencer:msg:dup", "spencer:req:rq"]);
});

test("focus: the chat you are looking at stays quiet; other views chime; hidden tabs pop up", () => {
  const msg = (id) => ({ type: "message", ch: "dm", message: { id, type: "chat", from: "ana", text: "hi", mine: false } });

  visibility = "visible";
  hasFocus = true;
  S.view = { name: "channel", ch: "dm" };
  assert.deepEqual(notifyForEvent(msg("f1"), {}), { desktop: false, sound: false }, "looking at it");

  S.view = { name: "channel", ch: "grp" };
  clock += soundCooldownMs;
  assert.deepEqual(notifyForEvent(msg("f2"), {}), { desktop: false, sound: true }, "focused elsewhere: chime, no OS popup for chat");

  clock += soundCooldownMs;
  assert.deepEqual(notifyForEvent({ type: "request", request: { id: "fr", state: "pending", text: "x" } }, {}), { desktop: true, sound: true }, "needs-you items pop up when their page is not open");
  clock += soundCooldownMs;
  S.view = { name: "inbox" };
  assert.deepEqual(notifyForEvent({ type: "request", request: { id: "fr2", state: "pending", text: "x" } }, {}), { desktop: false, sound: false }, "already in Needs you");

  hasFocus = false; // another window has focus
  S.view = { name: "channel", ch: "dm" };
  clock += soundCooldownMs;
  assert.deepEqual(notifyForEvent(msg("f3"), {}), { desktop: true, sound: true }, "window not focused");

  hasFocus = true;
  visibility = "hidden";
  clock += soundCooldownMs;
  assert.deepEqual(notifyForEvent(msg("f4"), {}), { desktop: true, sound: true }, "tab hidden");
});

// ---------------------------------------------------------------- toggles

test("desktop and sound toggle independently, and categories filter both", () => {
  const ev = (id) => ({ type: "owner", item: { id, role: "assistant", text: "hi" } });
  reset({ desktop: true, sound: false });
  assert.deepEqual(notifyForEvent(ev("t1"), {}), { desktop: true, sound: false });
  assert.equal(chimes(), 0);

  reset({ desktop: false, sound: true });
  assert.deepEqual(notifyForEvent(ev("t2"), {}), { desktop: false, sound: true });
  assert.equal(FakeNotification.shown.length, 0);

  reset({ desktop: true, sound: true, permission: "denied" });
  assert.deepEqual(notifyForEvent(ev("t3"), {}), { desktop: false, sound: true }, "desktop needs granted permission");

  reset({ desktop: false, sound: false });
  assert.equal(notifyForEvent(ev("t4"), {}), null, "both off");

  reset();
  updateSettings({ categories: { owner: false } });
  assert.equal(notifyForEvent(ev("t5"), {}), null, "owner category off");
  assert.deepEqual(notifyForEvent({ type: "request", request: { id: "t6", state: "pending", text: "x" } }, {}), { desktop: true, sound: true }, "other categories still on");
  updateSettings({ categories: { attention: false, messages: false } });
  assert.equal(notifyForEvent({ type: "request", request: { id: "t7", state: "pending", text: "x" } }, {}), null);
  assert.equal(notifyForEvent({ type: "message", ch: "dm", message: { id: "t8", type: "chat", text: "x", mine: false } }, {}), null);
});

// ---------------------------------------------------------------- sound

test("chimes are synthesized with a soft exponential envelope and reuse one AudioContext", () => {
  assert.equal(playChime("message"), true);
  assert.equal(playChime("attention"), true);
  assert.equal(FakeAudioContext.created.length, 1);
  const ctx = FakeAudioContext.created[0];
  assert.deepEqual(ctx.oscillators.map((o) => o.type), ["sine", "sine", "triangle", "triangle", "triangle"]);
  for (const [i, g] of ctx.gains.entries()) {
    const [set, up, down] = g.calls;
    assert.equal(set[0], "set");
    assert.ok(set[1] > 0 && set[1] < 0.001, "starts near silence");
    assert.deepEqual([up[0], up[1]], ["exp", 0.08], "soft peak");
    assert.equal(down[0], "exp");
    assert.ok(down[1] < 0.001, "decays to near silence");
    assert.equal(g.connectedTo, ctx.destination);
    assert.equal(ctx.oscillators[i].connectedTo, g);
    assert.ok(ctx.oscillators[i].stopAt > down[2], "stops after the decay");
  }
  const span = (oscs) => Math.max(...oscs.map((o) => o.stopAt)) - Math.min(...oscs.map((o) => o.startAt));
  const msg = span(ctx.oscillators.slice(0, 2));
  const attn = span(ctx.oscillators.slice(2));
  assert.ok(msg >= 0.14 && msg <= 0.2, `message chime ${msg}s`);
  assert.ok(attn >= 0.22 && attn <= 0.27, `attention chime ${attn}s`);
});

test("a suspended AudioContext is resumed, and missing or failing audio is silent", () => {
  playChime("message");
  const ctx = FakeAudioContext.created[0];
  ctx.state = "suspended";
  playChime("message");
  assert.equal(ctx.resumed, 1);

  N._resetForTests();
  delete globalThis.AudioContext;
  assert.equal(playChime("message"), false);
  globalThis.webkitAudioContext = FakeAudioContext;
  assert.equal(playChime("message"), true, "webkit prefix works");
  delete globalThis.webkitAudioContext;

  N._resetForTests();
  globalThis.AudioContext = class {
    constructor() {
      throw new Error("autoplay blocked");
    }
  };
  assert.equal(playChime("attention"), false);
});

test("a burst of events within 1.5 s plays one chime", () => {
  reset({ desktop: false, sound: true });
  const msg = (id) => ({ type: "message", ch: "dm", message: { id, type: "chat", from: "ana", text: "hi", mine: false } });
  assert.equal(soundCooldownMs, 1500);
  assert.deepEqual(notifyForEvent(msg("b1"), {}), { desktop: false, sound: true });
  clock += 500;
  assert.deepEqual(notifyForEvent(msg("b2"), {}), { desktop: false, sound: false });
  clock += 999;
  assert.deepEqual(notifyForEvent(msg("b3"), {}), { desktop: false, sound: false });
  clock += 1;
  assert.deepEqual(notifyForEvent(msg("b4"), {}), { desktop: false, sound: true });
  assert.equal(chimes(), 4, "two chimes of two notes each");
});

test("sendTestNotification uses the current settings", () => {
  const { calls, navigate } = nav();
  assert.deepEqual(sendTestNotification({ navigate }), { desktop: true, sound: true });
  assert.equal(FakeNotification.shown[0].options.tag, "spencer:test");
  FakeNotification.shown[0].onclick();
  assert.deepEqual(calls, [{ name: "model" }]);
  reset({ desktop: false, sound: false });
  assert.deepEqual(sendTestNotification(), { desktop: false, sound: false });
  assert.equal(FakeNotification.shown.length + chimes(), 0);
});

test("oneLine strips markdown and newlines", () => {
  assert.equal(oneLine("# Title\n\n**bold** `code` [link](http://x)\n```js\nx()\n```"), "Title bold code link");
  assert.equal(oneLine(undefined), "");
});

// ---------------------------------------------------------------- settings UI

function mountModel() {
  api.model = async () => S.model;
  S.model = null;
  browser.document.body.innerHTML = '<div id="toasts"></div>';
  const main = document.createElement("main");
  document.body.append(main);
  const view = modelView(main);
  const card = main.querySelector('[aria-labelledby="notify-title"]');
  const switches = card.querySelectorAll('input[role="switch"]');
  return { main, view, card, desktop: switches[0], sound: switches[1], cats: [...card.querySelectorAll("input[data-category]")] };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("settings UI: Notifications section sits above Experimental and starts off", () => {
  reset({ desktop: false, sound: false, permission: "default" });
  const { main, view, card, desktop, sound, cats } = mountModel();
  try {
    const titles = [...main.querySelectorAll("h2.section-title")].map((el) => el.textContent);
    assert.ok(titles.indexOf("Notifications") === titles.indexOf("Experimental") - 1);
    assert.equal(desktop.checked, false);
    assert.equal(sound.checked, false);
    assert.deepEqual(cats.map((c) => [c.dataset.category, c.checked, c.disabled]), [["attention", true, true], ["messages", true, true], ["owner", true, true]], "categories disabled while both are off");
    assert.equal(card.querySelector(".notify-status").hidden, true);
    assert.equal(FakeNotification.requested, 0, "opening settings does not ask for permission");
    assert.ok(card.querySelector("button svg.icon"), "test button has the bell icon");
  } finally {
    view.destroy();
  }
});

test("settings UI: Desktop switch asks for permission, and explains a block", async () => {
  reset({ desktop: false, sound: false, permission: "default" });
  let { view, card, desktop, cats } = mountModel();
  try {
    desktop.checked = true;
    desktop.dispatchEvent(new Event("change"));
    await tick();
    assert.equal(FakeNotification.requested, 1);
    assert.equal(loadSettings().desktop, true);
    assert.equal(desktop.checked, true);
    assert.equal(cats[0].disabled, false, "categories enabled once desktop is on");
    desktop.checked = false;
    desktop.dispatchEvent(new Event("change"));
    assert.equal(loadSettings().desktop, false);
  } finally {
    view.destroy();
  }

  reset({ desktop: false, sound: false, permission: "default" });
  FakeNotification.next = "denied";
  ({ view, card, desktop } = mountModel());
  try {
    desktop.checked = true;
    desktop.dispatchEvent(new Event("change"));
    await tick();
    assert.equal(loadSettings().desktop, false);
    assert.equal(desktop.checked, false);
    assert.equal(desktop.disabled, true);
    const status = card.querySelector(".notify-status");
    assert.equal(status.hidden, false);
    assert.match(status.textContent, /blocked/);
  } finally {
    view.destroy();
  }

  reset({ desktop: false, sound: false });
  delete globalThis.Notification;
  ({ view, card, desktop } = mountModel());
  try {
    assert.equal(desktop.disabled, true);
    assert.match(card.querySelector(".notify-status").textContent, /does not support/);
  } finally {
    view.destroy();
  }
});

test("settings UI: Sound switch previews the chime; categories and Test button work", () => {
  reset({ desktop: false, sound: false });
  const { view, card, sound, cats } = mountModel();
  try {
    const test = [...card.querySelectorAll("button")].find((b) => b.textContent.includes("Send a test"));
    test.click();
    assert.equal(chimes(), 2, "both off: preview chime");
    assert.match(document.getElementById("toasts").textContent, /Turn on desktop notifications or sound/);

    sound.checked = true;
    sound.dispatchEvent(new Event("change"));
    assert.equal(loadSettings().sound, true);
    assert.equal(chimes(), 4, "turning sound on previews the chime");
    assert.equal(cats[1].disabled, false);

    cats[1].checked = false;
    cats[1].dispatchEvent(new Event("change"));
    assert.equal(loadSettings().categories.messages, false);

    test.click();
    assert.equal(chimes(), 7, "test plays the attention chime");
    assert.equal(FakeNotification.shown.length, 0, "desktop is off");
  } finally {
    view.destroy();
  }
});
