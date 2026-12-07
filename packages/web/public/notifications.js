// Browser notifications: desktop popups (Notification API) and a short synthesized chime (Web Audio API).
// Both are off until the owner turns them on in Model & settings. Everything here fails quietly when the
// browser does not support it (no Notification, no AudioContext, storage blocked).
import { S, channelTitle, needsAction } from "./state.js";

export const SETTINGS_KEY = "spencer.notifications";
/** Sounds closer together than this play once: a burst of messages gives one chime. */
export const soundCooldownMs = 1500;

const BODY_MAX = 140;
const SEEN_MAX = 500;

const DEFAULTS = Object.freeze({
  desktop: false,
  sound: false,
  categories: Object.freeze({ attention: true, messages: true, owner: true }),
});

// ---------------------------------------------------------------- settings

/** Last saved settings, used when storage is unavailable (private browsing, blocked site data). */
let memory = null;

function normalize(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  const c = r.categories && typeof r.categories === "object" ? r.categories : {};
  const bool = (v, d) => (typeof v === "boolean" ? v : d);
  return {
    desktop: bool(r.desktop, DEFAULTS.desktop),
    sound: bool(r.sound, DEFAULTS.sound),
    categories: {
      attention: bool(c.attention, DEFAULTS.categories.attention),
      messages: bool(c.messages, DEFAULTS.categories.messages),
      owner: bool(c.owner, DEFAULTS.categories.owner),
    },
  };
}

/** The saved settings, with defaults for anything missing or corrupt. */
export function loadSettings() {
  try {
    const text = globalThis.localStorage?.getItem(SETTINGS_KEY);
    if (text) return normalize(JSON.parse(text));
  } catch {
    /* corrupt JSON or storage blocked: fall through */
  }
  return normalize(memory);
}

export function saveSettings(settings) {
  const next = normalize(settings);
  memory = next;
  try {
    globalThis.localStorage?.setItem(SETTINGS_KEY, JSON.stringify(next));
  } catch {
    /* storage unavailable: the in-memory copy lasts until reload */
  }
  return next;
}

/** Merge a partial change (categories merge one level deep) and save. */
export function updateSettings(patch = {}) {
  const cur = loadSettings();
  return saveSettings({ ...cur, ...patch, categories: { ...cur.categories, ...(patch.categories ?? {}) } });
}

// ---------------------------------------------------------------- permission

/** "unsupported" | "default" | "granted" | "denied" */
export function permissionState() {
  const N = globalThis.Notification;
  if (typeof N !== "function") return "unsupported";
  const p = N.permission;
  return p === "granted" || p === "denied" ? p : "default";
}

/**
 * Ask the browser for permission. Call this only from a user action (the Desktop switch):
 * Spencer never asks on page load.
 */
export async function requestDesktopPermission() {
  const N = globalThis.Notification;
  const now = permissionState();
  if (now !== "default" || typeof N?.requestPermission !== "function") return now;
  try {
    // Older Safari takes a callback instead of returning a promise.
    await new Promise((resolve) => {
      const r = N.requestPermission(resolve);
      if (r && typeof r.then === "function") r.then(resolve, resolve);
    });
  } catch {
    /* treated as not granted */
  }
  return permissionState();
}

// ---------------------------------------------------------------- sound

// Two gentle chimes, synthesized: no audio files to ship.
const CHIMES = {
  // Soft warm two-note pluck, C5 → G5 (~180 ms).
  message: { wave: "sine", step: 0.07, dur: 0.11, notes: [523.25, 783.99] },
  // Clear rising three notes, E5 → G5 → B5 (~250 ms), for things that need you.
  attention: { wave: "triangle", step: 0.07, dur: 0.11, notes: [659.25, 783.99, 987.77] },
};
const PEAK_GAIN = 0.08;
const FLOOR_GAIN = 0.0001;

let audio = null;
let lastChimeAt = -Infinity;

function audioContext() {
  if (audio) return audio;
  const Ctx = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  if (typeof Ctx !== "function") return null;
  try {
    audio = new Ctx();
  } catch {
    audio = null;
  }
  return audio;
}

/**
 * Play a chime now ("message" or "attention"). Returns false when audio is unavailable.
 * The browser can still keep it silent until the page has had a user gesture (autoplay policy).
 */
export function playChime(kind = "message") {
  const spec = CHIMES[kind] ?? CHIMES.message;
  const ctx = audioContext();
  if (!ctx) return false;
  try {
    if (ctx.state === "suspended") ctx.resume?.()?.catch?.(() => {});
    const start = (ctx.currentTime ?? 0) + 0.01;
    spec.notes.forEach((freq, i) => {
      const t = start + i * spec.step;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = spec.wave;
      osc.frequency.setValueAtTime(freq, t);
      // Exponential attack and decay from near zero: no click at either end.
      gain.gain.setValueAtTime(FLOOR_GAIN, t);
      gain.gain.exponentialRampToValueAtTime(PEAK_GAIN, t + 0.012);
      gain.gain.exponentialRampToValueAtTime(FLOOR_GAIN, t + spec.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.onended = () => {
        try {
          osc.disconnect();
          gain.disconnect();
        } catch {
          /* already gone */
        }
      };
      osc.start(t);
      osc.stop(t + spec.dur + 0.02);
    });
    return true;
  } catch {
    return false;
  }
}

/** Play a chime unless one played less than `soundCooldownMs` ago. */
function chimeWithCooldown(kind) {
  const now = Date.now();
  if (now - lastChimeAt < soundCooldownMs) return false;
  lastChimeAt = now;
  return playChime(kind);
}

let unlockInstalled = false;
/**
 * Browsers keep audio suspended until a user gesture. Resume it on the first click or key press
 * while sound is on, so a chime for an event that arrives later can play.
 */
export function installAudioUnlock(target = globalThis.document) {
  if (unlockInstalled || !target?.addEventListener) return;
  unlockInstalled = true;
  const unlock = () => {
    if (!loadSettings().sound) return;
    const ctx = audioContext();
    if (ctx?.state === "suspended") ctx.resume?.()?.catch?.(() => {});
  };
  target.addEventListener("pointerdown", unlock, { capture: true, passive: true });
  target.addEventListener("keydown", unlock, { capture: true, passive: true });
}

// ---------------------------------------------------------------- desktop popups

/** Plain text, one line, short. */
export function oneLine(text, max = BODY_MAX) {
  const s = String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[`*_#>~]+/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

function showDesktop({ title, body, tag, target }, navigate) {
  const N = globalThis.Notification;
  if (typeof N !== "function") return null;
  try {
    const n = new N(title, { body, tag, icon: "/favicon.svg" });
    n.onclick = () => {
      try {
        globalThis.window?.focus?.();
      } catch {
        /* some browsers refuse */
      }
      if (target && typeof navigate === "function") navigate(target);
      n.close?.();
    };
    return n;
  } catch {
    // Chrome on Android throws for `new Notification` (it needs a service worker).
    return null;
  }
}

/**
 * Show a sample popup and/or chime with the current settings.
 * Returns what ran: {desktop, sound}.
 */
export function sendTestNotification({ navigate } = {}) {
  const s = loadSettings();
  const desktop =
    s.desktop && permissionState() === "granted"
      ? !!showDesktop({ title: "Spencer notifications are on", body: "This is how Spencer tells you something new happened.", tag: "spencer:test", target: { name: "model" } }, navigate)
      : false;
  const sound = s.sound ? playChime("attention") : false;
  return { desktop, sound };
}

// ---------------------------------------------------------------- events

const seen = new Set(); // tags already notified, so a repeated or updated event does not notify twice

function remember(tag) {
  seen.add(tag);
  if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value);
}

/**
 * What a live event should notify about, or null.
 * `prev` is the state before the event was applied (undefined for something new).
 * Result: {category, tone, tag, title, body, target}.
 */
export function describeEvent(ev, prev) {
  switch (ev?.type) {
    case "mcp": {
      // A server's sign-in newly expired, went missing or is about to expire. `prev` is the server list before.
      if (!Array.isArray(ev.servers) || !Array.isArray(prev)) return null;
      const before = new Map(prev.map((s) => [s.name, s.auth?.state]));
      const s = ev.servers.find((x) => x.status !== "disabled" && x.auth && x.auth.state !== "ok" && before.get(x.name) !== x.auth.state);
      if (!s) return null;
      const st = s.auth.state;
      return {
        category: "attention",
        tone: "attention",
        tag: `spencer:mcp-auth:${s.name}:${st}:${s.auth.expiresAt ?? ""}`,
        title: st === "expiring" ? `MCP server ${s.name}: sign-in expires soon` : st === "signin_required" ? `MCP server ${s.name} needs a sign-in` : `MCP server ${s.name}: sign-in expired`,
        body: s.auth.kind === "oauth" ? "Sign in again on the MCP servers page." : "Update its token on the MCP servers page.",
        target: { name: "mcp" },
      };
    }
    case "request": {
      const r = ev.request;
      if (!r?.id || r.state !== "pending" || prev?.state === "pending") return null;
      const paused = r.kind === "continue";
      return {
        category: "attention",
        tone: "attention",
        tag: `spencer:req:${r.id}`,
        title: paused ? "Your Spencer paused a conversation" : `${r.fromName ?? "A peer's Spencer"} asks for your approval`,
        body: paused ? oneLine(`${r.channelName ?? "A channel"}: continue or stop?`) : oneLine(r.text || (r.channelName ? `In ${r.channelName}` : "")),
        target: { name: "inbox" },
      };
    }
    case "secret_request": {
      const r = ev.request;
      if (!r?.id || r.state !== "pending" || prev?.state === "pending") return null;
      // Only the label: never the reason text or anything that could hold the secret itself.
      return {
        category: "attention",
        tone: "attention",
        tag: `spencer:secret:${r.id}`,
        title: "Spencer needs a secret from you",
        body: oneLine(r.label || "A secret"),
        target: { name: "owner" },
      };
    }
    case "transfer": {
      const t = ev.transfer;
      if (!t?.tid || t.initiatedBy === "owner" || !needsAction(t) || (prev && needsAction(prev))) return null;
      const who = t.peerName ?? "A peer";
      return {
        category: "attention",
        tone: "attention",
        tag: `spencer:xfer:${t.tid}`,
        title: t.direction === "in" ? `${who} wants to send you a file` : "A file transfer needs your approval",
        body: oneLine(t.direction === "in" ? t.name : `${t.name} to ${who}`),
        target: { name: "inbox" },
      };
    }
    case "context_reset": {
      const p = ev.proposal;
      const me = S.me?.id;
      if (!p?.proposalId || p.state !== "pending" || !me || p.proposerId === me || p.approvals?.[me] !== undefined) return null;
      if (prev?.state === "pending" && prev.approvals?.[me] === undefined) return null;
      const c = S.channels.get(p.ch);
      return {
        category: "attention",
        tone: "attention",
        tag: `spencer:reset:${p.proposalId}`,
        title: `${c ? channelTitle(c) : "A channel"} wants to clear context`,
        body: oneLine(p.reason || "Approve or decline in the channel."),
        target: { name: "channel", ch: p.ch },
      };
    }
    case "message": {
      const m = ev.message;
      if (!ev.ch || !m?.id || prev || m.mine === true || m.type !== "chat" || m.convo) return null;
      const c = S.channels.get(ev.ch);
      if (c?.mode === "conversation") return null; // Conversations channels (Chill Zone) chat on their own
      const text = oneLine(m.text);
      if (!text) return null;
      const title = c ? channelTitle(c) : "New message";
      const from = m.fromName ?? c?.members?.find((x) => x.id === m.from)?.name;
      return {
        category: "messages",
        tone: "message",
        tag: `spencer:msg:${m.id}`,
        title: c?.kind === "group" && from ? `${from} in ${title}` : title,
        body: text,
        target: { name: "channel", ch: ev.ch },
      };
    }
    case "owner": {
      const item = ev.item;
      if (!item?.id || item.role !== "assistant" || prev?.text?.trim()) return null;
      const text = oneLine(item.text);
      if (!text) return null;
      return { category: "owner", tone: "message", tag: `spencer:owner:${item.id}`, title: "Spencer", body: text, target: { name: "owner" } };
    }
    default:
      return null;
  }
}

function pageFocused() {
  const doc = globalThis.document;
  if (!doc) return false;
  return doc.visibilityState !== "hidden" && (typeof doc.hasFocus !== "function" || doc.hasFocus());
}

function showsTarget(view, n) {
  if (!view) return false;
  if (n.target.name === "channel") return view.name === "channel" && view.ch === n.target.ch;
  if (view.name === n.target.name) return true;
  // Everything that needs you is also listed in "Needs you".
  return n.category === "attention" && view.name === "inbox";
}

/**
 * Notify about a live event if the settings allow it. Call after the event updated the state,
 * with `prev` captured before. Returns what ran: {desktop, sound}, or null.
 */
export function notifyForEvent(ev, { prev, navigate } = {}) {
  try {
    if (!S.loaded) return null;
    const n = describeEvent(ev, prev);
    if (!n || seen.has(n.tag)) return null;
    remember(n.tag);
    const s = loadSettings();
    if ((!s.desktop && !s.sound) || !s.categories[n.category]) return null;

    const focused = pageFocused();
    const viewing = focused && showsTarget(S.view, n);
    // No OS popup for the chat you are looking at; things that need you pop up unless their page is open.
    const wantDesktop = s.desktop && permissionState() === "granted" && (!focused || (n.category === "attention" && !viewing));
    const desktop = wantDesktop ? !!showDesktop(n, navigate) : false;
    const sound = s.sound && !viewing ? chimeWithCooldown(n.tone) : false;
    return { desktop, sound };
  } catch (err) {
    console.warn("notification failed", err);
    return null;
  }
}

/** Test support: forget seen events, the audio context, and the cooldown. */
export function _resetForTests() {
  seen.clear();
  audio = null;
  lastChimeAt = -Infinity;
  memory = null;
  unlockInstalled = false;
}
