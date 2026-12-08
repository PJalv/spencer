import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
const browser = new Window();
Object.assign(globalThis, { window: browser, document: browser.document, Node: browser.Node, localStorage: browser.localStorage });
const { S, setState, channelStatus } = await import("../public/state.js");
after(() => browser.close());

const UP = "wss://hub.example.com/ws";
const DOWN = "ws://10.0.0.5:8820/ws";
const chan = (id, relayUrl) => ({ id, kind: "direct", relayUrl, members: [{ id: "me", me: true }, { id: `peer-${id}`, name: "Peer", presence: "online" }] });

test("a down hub marks only its own channels offline", () => {
  const onUp = chan("a", UP);
  const onDown = chan("b", DOWN);
  setState({
    me: { id: "me" },
    channels: [onUp, onDown],
    relay: { url: UP, connected: false },
    relays: [{ url: UP, connected: true }, { url: DOWN, connected: false }],
  });
  S.loaded = true; S.wsUp = true;
  assert.equal(channelStatus(onDown).state, "blocked");
  assert.notEqual(channelStatus(onUp).state, "blocked");
});

test("falls back to the aggregate flag without a per-relay entry", () => {
  const c = chan("c", UP);
  setState({ me: { id: "me" }, channels: [c], relay: { url: UP, connected: false }, relays: [] });
  S.loaded = true; S.wsUp = true;
  assert.equal(channelStatus(c).state, "blocked");
});
