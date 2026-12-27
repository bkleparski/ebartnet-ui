'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { loadHud } = require('../src/main/hud-start');

function fake() {
  const events = new EventEmitter();
  const attempts = [];
  let url = '';
  let expired;
  const win = {
    webContents: Object.assign(events, { getURL: () => url, isDestroyed: () => false }),
    isDestroyed: () => false,
    loadFile(file) {
      const job = Promise.withResolvers();
      attempts.push({ ...job, file });
      return job.promise;
    }
  };
  const ready = loadHud(win, 'local.html', () => win.quitting, callback => { expired = callback; });
  return { ready, attempts, win, events, commit: () => { url = 'file:///local.html'; },
    expire: async () => { expired(); await new Promise(resolve => setImmediate(resolve)); } };
}
test('stalled local navigation retries once, ignoring rejection of the old request', async () => {
  const f = fake();
  await f.expire();
  assert.deepEqual(f.attempts.map(x => x.file), ['local.html', 'local.html']);
  f.attempts[0].reject(new Error('aborted'));
  await f.expire();
  assert.equal(f.attempts.length, 2);
  f.attempts[1].resolve();
  await f.ready;
});
test('committed HUD, document already present, or quitting must never reload', async () => {
  for (const mark of [f => f.events.emit('did-navigate'), f => f.commit(), f => { f.win.quitting = true; }]) {
    const f = fake();
    mark(f);
    await f.expire();
    assert.equal(f.attempts.length, 1);
    f.attempts[0].resolve();
    await f.ready;
  }
});
test('failed file load is reported immediately and never retried', async () => {
  const f = fake();
  f.attempts[0].reject(new Error('missing'));
  await assert.rejects(f.ready, /missing/);
  assert.equal(f.events.listenerCount('did-navigate'), 0);
});
test('normal startup clears the guard and loads only once', async () => {
  const f = fake();
  f.attempts[0].resolve();
  await f.ready;
  await f.expire();
  assert.equal(f.attempts.length, 1);
  assert.equal(f.events.listenerCount('did-navigate'), 0);
});
