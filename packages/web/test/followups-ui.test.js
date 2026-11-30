import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';

const win = new Window({ url: 'http://localhost' });
Object.assign(globalThis, { window: win, document: win.document, Node: win.Node, HTMLElement: win.HTMLElement, localStorage: win.localStorage, requestAnimationFrame: (cb) => setTimeout(cb, 0) });
const { api } = await import('../public/api.js');
const { S, upsertFollowup, pendingFollowups } = await import('../public/state.js');
const originalSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => { const timer = originalSetInterval(...args); timer.unref(); return timer; };
const { followupList } = await import('../public/common.js');
globalThis.setInterval = originalSetInterval;
after(() => win.close());

function add(id, note, extra = {}) {
  upsertFollowup({ id, conversation: 'owner', state: 'pending', note, dueAt: Date.now() + 60000, createdAt: Date.now(), ...extra });
}

test('long and multiline notes collapse and render markup as text', () => {
  S.followups.clear();
  const note = 'Title\n<script>alert(1)</script><img onerror="alert(1)">';
  add('one', note);
  add('two', 'x'.repeat(121));
  const list = followupList('owner');
  const details = list.querySelectorAll('details.followup-details');
  assert.equal(details.length, 2);
  assert.equal(details[0].querySelector('.followup-full').textContent, note);
  assert.equal(details[0].querySelector('script, img'), null);
  assert.equal(details[1].querySelector('summary').textContent, 'x'.repeat(120) + '…');
});

test('watches show event and timeout', () => {
  S.followups.clear();
  add('watch', 'Watch', { eventSubscriptions: [{ server: 'srv', event: 'changed', state: 'active' }] });
  assert.match(followupList('owner').textContent, /Watching srv:changed · timeout/);
});

test('clear all targets each scope and preserves other and running entries', async () => {
  for (const [where, conv] of [['owner', 'owner'], ['ch1', 'ch:ch1']]) {
    S.followups.clear();
    add('owner', 'Owner');
    add('channel', 'Channel', { conversation: 'channel', ch: 'ch1' });
    add('running', 'Running', { state: 'running' });
    let called;
    api.cancelAllFollowups = async (value) => { called = value; return { cancelled: 1 }; };
    const list = followupList(where);
    list.querySelector('.followups-head button').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(called, conv);
    assert.equal(pendingFollowups(where).filter(f => f.state === 'pending').length, 0);
    assert.equal(S.followups.get(where === 'owner' ? 'channel' : 'owner').state, 'pending');
    assert.equal(S.followups.get('running').state, 'running');
  }
});
