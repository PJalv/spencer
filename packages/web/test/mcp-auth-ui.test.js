import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';

const win = new Window({ url: 'http://localhost' });
Object.assign(globalThis, {
  window: win,
  document: win.document,
  Node: win.Node,
  HTMLElement: win.HTMLElement,
  HashChangeEvent: win.HashChangeEvent,
  localStorage: win.localStorage,
  requestAnimationFrame: (cb) => setTimeout(cb, 0),
});
Object.defineProperty(globalThis, 'location', { value: win.location, configurable: true });
const originalSetInterval = globalThis.setInterval;
globalThis.setInterval = (...args) => { const timer = originalSetInterval(...args); timer.unref(); return timer; };
const { api } = await import('../public/api.js');
const { S, emit } = await import('../public/state.js');
const { mcpView, authProblem } = await import('../public/mcp.js');
const { mountMcpAlert } = await import('../public/mcp-alert.js');
const { describeEvent } = await import('../public/notifications.js');
globalThis.setInterval = originalSetInterval;
after(() => win.close());

const DAY = 24 * 3600_000;
const srv = (name, auth, extra = {}) => ({ name, status: 'connected', transport: 'http', tools: [], auth, ...extra });

test('authProblem: only servers that need the owner get a line', () => {
  assert.equal(authProblem(srv('a', { kind: 'oauth', state: 'ok' })), null);
  assert.equal(authProblem(srv('a', undefined)), null);
  assert.equal(authProblem(srv('a', { kind: 'oauth', state: 'expired' }, { status: 'disabled' })), null);
  assert.equal(authProblem(srv('t3', { kind: 'oauth', state: 'expired' })), 't3: the sign-in expired');
  assert.equal(authProblem(srv('t3', { kind: 'token', state: 'expired' })), 't3: the server refused its token');
  assert.equal(authProblem(srv('t3', { kind: 'oauth', state: 'signin_required' })), 't3 is not signed in');
  assert.match(authProblem(srv('t3', { kind: 'oauth', state: 'expiring', expiresAt: new Date(Date.now() + 2 * DAY + 60_000).toISOString() })), /expires in 2 days/);
});

test('alert bar shows the worst problem on other pages, hides on the MCP page and after close', () => {
  const el = document.createElement('div');
  el.hidden = true;
  document.body.append(el);
  S.view = { name: 'owner' };
  S.mcp = [];
  mountMcpAlert(el);
  assert.equal(el.hidden, true);

  S.mcp = [
    srv('later', { kind: 'oauth', state: 'expiring', expiresAt: new Date(Date.now() + DAY).toISOString() }),
    srv('t3', { kind: 'oauth', state: 'expired' }),
  ];
  emit('mcp');
  assert.equal(el.hidden, false);
  assert.match(el.textContent, /t3: the sign-in expired \(and 1 more\)/);
  assert.ok([...el.querySelectorAll('button')].some((b) => b.textContent === 'Sign in again'));

  S.view = { name: 'mcp' };
  emit('mcp');
  assert.equal(el.hidden, true);

  S.view = { name: 'owner' };
  emit('mcp');
  el.querySelector('.mcp-alert-close').click();
  assert.equal(el.hidden, true, 'closed');
  S.mcp = [srv('t3', { kind: 'oauth', state: 'signin_required' })];
  emit('mcp');
  assert.equal(el.hidden, false, 'a new state shows again');
  assert.match(el.textContent, /t3 is not signed in/);
});

test('desktop notification only when a server newly needs a sign-in', () => {
  const before = [srv('t3', { kind: 'oauth', state: 'ok' })];
  const now = [srv('t3', { kind: 'oauth', state: 'expired' })];
  const n = describeEvent({ type: 'mcp', servers: now }, before);
  assert.equal(n.title, 'MCP server t3: sign-in expired');
  assert.deepEqual(n.target, { name: 'mcp' });
  assert.equal(describeEvent({ type: 'mcp', servers: now }, now), null, 'no repeat for the same state');
  assert.equal(describeEvent({ type: 'mcp', servers: before }, now), null, 'recovering is not news');
});

test('server card: auth pill, Sign in again and Test buttons; Test shows its result', async () => {
  const servers = [srv('t3', { kind: 'oauth', state: 'expired' }, { status: 'error', error: 'authorization failed / revoked: Unauthorized' })];
  api.mcp = async () => ({ config: { t3: { url: 'https://t3.example/mcp', oauth: true } }, presets: [], servers });
  let tested = 0;
  api.testMcpServer = async () => {
    tested++;
    return { result: { ok: true, status: 'connected', ms: 12, tools: 66 }, config: { t3: { url: 'https://t3.example/mcp', oauth: true } }, servers: [srv('t3', { kind: 'oauth', state: 'ok' }, { tools: [{ name: 'mcp__t3__a', remote: 'a', enabled: true }, { name: 'mcp__t3__b', remote: 'b', enabled: false }] })] };
  };
  const toasts = document.createElement('div');
  toasts.id = 'toasts';
  document.body.append(toasts);
  const root = document.createElement('main');
  const view = mcpView(root);
  await new Promise((r) => setTimeout(r, 0));
  const card = () => root.querySelector('section.mcp-card');
  assert.match(card().textContent, /sign-in expired/);
  const buttons = () => [...card().querySelectorAll('button')].map((b) => b.textContent);
  assert.ok(buttons().includes('Sign in again'));
  const test = [...card().querySelectorAll('button')].find((b) => b.textContent.endsWith('Test'));
  test.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(tested, 1);
  assert.match(card().textContent, /signed in/);
  assert.match(card().textContent, /Tested .*OK, 66 tools, 12 ms/);
  assert.ok(buttons().includes('Sign out'));
  const box = card().querySelector('details.mcp-tools-box');
  assert.equal(box.open, false, 'tool list starts closed');
  assert.equal(box.querySelector('summary').textContent, 'Tools (2 tools, 1 off)');
  box.open = true;
  box.dispatchEvent(new win.Event('toggle'));
  S.mcp = [...S.mcp];
  emit('mcp');
  assert.equal(card().querySelector('details.mcp-tools-box').open, true, 'stays open after a re-render');
  assert.match(toasts.textContent, /t3: OK · 66 tools · 12 ms/);
  view.destroy();
});
