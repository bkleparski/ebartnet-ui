'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { compileFunction } = require('node:vm');

const filename = path.resolve(__dirname, '../src/main/stage2/duty-ipc.cjs');
const load = compileFunction(fs.readFileSync(filename, 'utf8'), ['require', 'module'], { filename });
const rect = { x: 8, y: 12, width: 80, height: 40 };

function fixture(overrides = {}) {
  const handlers = new Map();
  const calls = [];
  const contents = {
    ipc: { handle: (name, handler) => handlers.set(name, handler) },
    mainFrame: {},
    isDestroyed: () => false,
    getZoomFactor: () => 1.25
  };
  const window = {
    webContents: contents,
    isDestroyed: () => false,
    getContentBounds: () => ({ x: 500, y: 500, width: 200, height: 100 })
  };
  const manager = {
    status: async () => ({ error: false }),
    show: async (...args) => { calls.push(['show', ...args]); },
    hide: async () => { calls.push(['hide']); },
    close: async id => { calls.push(['close', id]); },
    closeAll: async () => { calls.push(['closeAll']); },
    ...overrides
  };
  const module = { exports: {} };
  const report = () => {};
  load(id => {
    assert.equal(id, './security.cjs');
    return { createDutyManager: (win, callback) => {
      assert.equal(win, window);
      assert.equal(callback, report);
      return manager;
    } };
  }, module);
  const event = { sender: contents, senderFrame: contents.mainFrame, trusted: true };
  const binding = module.exports.bindDuty(window, event => event.trusted, report);
  const invoke = (channel, payload, sender = event) =>
    handlers.get('workspace-tools:duty-' + channel)(sender, payload);

  return { ...binding, calls, event, contents, invoke };
}

test('duty IPC requires the trusted main frame and uses zoomed content-relative bounds', async () => {
  const f = fixture();
  await f.select('a', ['a', 'b']);
  const payload = { workspace: 'a', rect };
  for (const event of [
    { ...f.event, sender: {} },
    { ...f.event, senderFrame: {} },
    { ...f.event, senderFrame: null },
    { ...f.event, trusted: false }
  ]) {
    for (const channel of ['show', 'hide', 'close']) {
      await assert.rejects(f.invoke(channel, payload, event), /Brak dostępu/);
    }
  }
  await assert.rejects(f.select('b', ['a']), /wybór workspace/);
  await assert.rejects(f.invoke('show', { ...payload, workspace: 'b' }), /aktywnego/);
  await assert.rejects(f.invoke('close', { workspace: 'unknown' }), /identyfikator/);
  for (const invalid of [{ x: -1 }, { y: NaN }, { x: 1n }, { width: 193 }, { height: 0 }]) {
    await assert.rejects(f.invoke('show', { ...payload, rect: { ...rect, ...invalid } }), /Dyżuru/);
  }
  await f.invoke('show', payload);
  await f.invoke('hide');
  assert.deepEqual(f.calls, [['show', 'a', { x: 10, y: 15, width: 100, height: 50 }], ['hide']]);
});

test('workspace switches hide immediately and invalidate shows even after a round trip', async () => {
  const f = fixture();
  await f.select('a', ['a', 'b']);
  const stale = f.invoke('show', { workspace: 'a', rect });
  const switchAway = f.select('b', ['a', 'b']);
  const switchBack = f.select('a', ['a']);
  assert.deepEqual(f.calls, [['hide'], ['hide']]);
  await assert.rejects(stale, /Zmieniono/);
  await Promise.all([switchAway, switchBack]);
  await f.invoke('show', { workspace: 'a', rect });
  assert.deepEqual(f.calls.map(call => call.slice(0, 2)), [
    ['hide'], ['hide'], ['close', 'b'], ['show', 'a']
  ]);
});

test('failed cleanup blocks that show, and retry can open a fresh session', async () => {
  let failed = true;
  let opens = 0;
  let closes = 0;
  const f = fixture({
    status: async () => ({ error: failed }),
    close: async () => {
      closes++;
      failed = false;
      throw new Error('cleanup failed');
    },
    show: async () => { opens++; }
  });
  await f.select('a', ['a']);
  await assert.rejects(f.invoke('show', { workspace: 'a', rect }), /cleanup failed/);
  assert.equal(opens, 0);
  await f.invoke('show', { workspace: 'a', rect });
  assert.equal(closes, 1);
  assert.equal(opens, 1);
});

test('closeAll drains outstanding work and invalidates queued shows and future IPC', async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = fixture({ close: () => {
    started.resolve();
    return release.promise;
  } });
  await f.select('a', ['a', 'b']);
  const close = f.invoke('close', { workspace: 'b' });
  await started.promise;
  const stale = f.invoke('show', { workspace: 'a', rect });
  const shutdown = f.closeAll();
  assert.equal(f.closeAll(), shutdown);
  await assert.rejects(f.invoke('hide'), /Brak dostępu/);
  assert.deepEqual(f.calls, [['hide']]);
  release.resolve();
  await close;
  await assert.rejects(stale, /Zmieniono/);
  await shutdown;
  assert.deepEqual(f.calls, [['hide'], ['closeAll']]);
});

test('IPC keeps cleanup distinct from cutoff and never returns raw diagnostics', async () => {
  const f = fixture({ close: async id => {
    throw Object.assign(Error('internal detail'), { code: id === 'a' ? 'DUTY_CLEANUP' : 'DUTY_CUTOFF' });
  } });
  await f.select('a', ['a', 'b', 'c']);
  assert.deepEqual(await f.invoke('close', { workspace: 'a' }), { failure: 'cleanup' });
  assert.deepEqual(await f.invoke('close', { workspace: 'b' }), { failure: 'cutoff' });
  await assert.rejects(f.select('c', ['c']), { code: 'DUTY_CUTOFF' });
});

test('shutdown prioritizes a failed cutoff during hide over cache failures', async () => {
  const f = fixture({
    hide: async () => { throw Error('hide'); },
    close: async () => { throw Object.assign(Error('cutoff'), { code: 'DUTY_CUTOFF' }); },
    closeAll: async () => { throw Object.assign(Error('cleanup'), { code: 'DUTY_CLEANUP' }); }
  });
  await f.select('a', ['a']);
  await assert.rejects(f.closeAll(), { code: 'DUTY_CUTOFF' });
});
