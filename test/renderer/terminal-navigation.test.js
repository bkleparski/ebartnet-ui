'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { destination, overflow, jump, holdSearch, releaseSearch } = require('../../src/renderer/terminal-navigation');

test('link preview uses parsed origin only, with the selected opening location', () => {
  assert.equal(destination('https://fake.example@actual.test:8443/x?key=private', false),
    'https://actual.test:8443 · przeglądarka projektu');
  assert.equal(destination('http://localhost:3000/#frag', true), 'http://localhost:3000 · przeglądarka systemowa');
  assert.equal(destination('file:///etc/hosts', true), '');
  assert.equal(destination('bad link', false), '');
});

test('counts partially clipped tabs but ignores hidden workspaces', () => {
  const rect = (left, right) => ({ getBoundingClientRect: () => ({ left, right, width: right - left }) });
  const strip = { ...rect(0, 100), children: [rect(-10, 10), rect(10, 60), rect(60, 110), rect(110, 150), rect(0, 0)] };
  assert.deepEqual(overflow(strip), { left: 1, right: 2 });
});

test('jump selects the original pane only, even after a workspace switch and id reuse', async () => {
  const session = { id: 'tty-02' };
  const calls = [];
  const tabs = {
    library: { state: { workspaces: [{ id: 'one' }, { id: 'two' }], activeId: 'one' } },
    workspaceSessions: id => id === 'two' ? [session] : [],
    getSession: () => session,
    sessions: new Map(),
    changeWorkspace(id) { calls.push(id); this.sessions.set(session.id, session); return true; },
    switchSession(id) { calls.push(id); }
  };
  assert.ok(await jump(tabs, session, () => calls.push('terminal')));
  assert.deepEqual(calls, ['two', 'terminal', 'tty-02']);
  tabs.changeWorkspace = () => { tabs.sessions.set(session.id, { ...session }); return true; };
  assert.equal(await jump(tabs, session, assert.fail), false);
  assert.equal(await jump(tabs, { ...session }, assert.fail), false);
});

test('new output retains the row offset, buffer trim moves the marker, release removes listeners', () => {
  let parsed;
  const marker = { line: 42, dispose() { this.isDisposed = true; } };
  const active = { type: 'normal', cursorY: 10, baseY: 35, viewportY: 35 };
  const term = {
    element: new EventTarget(), buffer: { active }, getSelectionPosition: () => ({ start: { y: 42 } }),
    registerMarker(offset) { assert.equal(offset, -3); return marker; },
    onWriteParsed(fn) { parsed = fn; return { dispose() { parsed = null; } }; },
    scrollToLine(y) { active.viewportY = y; }
  };
  holdSearch(term);
  active.viewportY = active.baseY = 52;
  parsed();
  assert.equal(active.viewportY, 35);
  marker.line--;
  parsed();
  assert.equal(active.viewportY, 34);
  releaseSearch();
  assert.ok(marker.isDisposed);
  assert.equal(parsed, null);
});
