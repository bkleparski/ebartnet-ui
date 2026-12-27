'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createShutdown, completePhase, closeNavigation } = require('../src/main/stage2/shutdown.cjs');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

test('terminal cleanup failures do not interrupt duty shutdown or expose paths', async () => {
  const reports = [];
  const shutdown = createShutdown(code => reports.push(code));
  shutdown.close({ closeAll() { throw Error('unconfirmed'); } });
  closeNavigation({ close() { throw Error('private'); } }, code => reports.push(code));
  assert.equal(await shutdown.finish(), 1);
  assert.deepEqual(reports, ['TERMINAL_CLEANUP', 'DUTY_CUTOFF']);
});

test('all actions run even on throw, and a hung phase cannot hold shutdown open', async () => {
  let called = false;
  assert.equal(await completePhase([() => { throw Error('failed'); }, () => { called = true; }]), false);
  assert.equal(called, true);
  assert.equal(await completePhase([() => new Promise(() => {})], 10), false);
  assert.equal(await completePhase([() => Promise.resolve()]), true);
});

test('release monitoring ignores an injected offline switch with all I/O stubbed', async () => {
  const { compileFunction } = require('node:vm');
  const file = join(__dirname, '../src/main/monitoring.js');
  const source = readFileSync(file, 'utf8');
  const metric = compileFunction(source + '\nreturn collectConnectivityMetric;',
    ['require','module','process','fetch'], { filename: file });
  const load = require('node:module').createRequire(file);
  const fake = { networkInterfaces: async () => [], networkInterfaceDefault: async () => '',
    inetLatency: async () => 21 };
  const run = metric(id => id === 'systeminformation' ? fake : load(id), {},
    { platform: 'darwin', env: { EDEX_FORCE_OFFLINE_TEST: '1' } }, async () => ({ ok: false }));
  assert.equal((await run()).latencyMs, 21);
});

test('release has no runtime test environment or preview entry', () => {
  const { tests, preview } = require('../src/main/stage2/build-mode.cjs');
  assert.equal(preview, false);
  assert.equal(Object.isFrozen(tests), true);
  assert.equal(Object.getPrototypeOf(tests), null);
  assert.deepEqual(Object.keys(tests), []);
  for (const file of ['main.js', 'main/monitoring.js', 'main/stage2/build-mode.cjs']) {
    assert.doesNotMatch(readFileSync(join(__dirname, '../src', file), 'utf8'),
      /process\.env\.(?:EB_DUTY|DUTY_TEST|EDEX_\w*TEST|EDEX_VISUAL)/);
  }
  const files = require('../package.json').build.fileOptions.files;
  assert.ok(files.includes('!src/main/e2e/**'));
  assert.ok(files.includes('!src/main/stage2/offline.cjs'));
});

for (const [failure, expected] of [['DUTY_CUTOFF', 1], ['DUTY_CLEANUP', 0], ['unknown', 1], [null, 0]]) {
  test('release exit code for ' + (failure || 'success'), async () => {
    const reports = [];
    const shutdown = createShutdown(code => reports.push(code));
    const binding = { closeAll() { if (failure) throw Object.assign(Error('private'), { code: failure }); } };
    const closing = shutdown.close(binding);
    assert.equal(shutdown.close(binding), closing);
    await closing;
    assert.equal(await shutdown.finish(), expected);
    assert.deepEqual(reports, failure ? [expected ? 'DUTY_CUTOFF' : 'DUTY_CLEANUP'] : []);
  });
}

test('waits for detached windows and retains cutoff failure after cleanup error', async () => {
  const shutdown = createShutdown(() => {});
  const { promise, reject } = Promise.withResolvers();
  shutdown.close({ closeAll: () => promise });
  const exit = shutdown.finish();
  await shutdown.close({ closeAll() { throw { code: 'DUTY_CLEANUP' }; } });
  reject(new Error('unconfirmed'));
  assert.equal(await exit, 1);
});
