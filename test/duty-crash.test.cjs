'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const storeModule = require.resolve('../src/main/stage3/duty-checkpoints.cjs');
const flowModule = require.resolve('../src/main/stage3/duty-notifications.cjs');
const worker = `
  const [storeModule, flowModule, directory, account, phase] = process.argv.slice(1);
  const fs = require('node:fs');
  const { EventEmitter } = require('node:events');
  const store = require(storeModule);
  let attempts = 0;
  function pause() {
    fs.writeSync(1, JSON.stringify({ phase, attempts, pid: process.pid }) + '\\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
  if (phase === 'locked') {
    fs.renameSync = () => pause();
  }
  if (phase === 'before-attempt') {
    const original = store.dutyCheckpoints;
    store.dutyCheckpoints = path => {
      const checkpoints = original(path);
      const save = checkpoints.save;
      checkpoints.save = (...args) => { save(...args); pause(); };
      return checkpoints;
    };
  }
  const flow = require(flowModule).bindDutyNotifications({
    mode: 'synthetic', directory, app: new EventEmitter(), powerMonitor: new EventEmitter(),
    adapter: {
      read(_identity, cursor) {
        const ids = phase === 'resume' ? ['entry', 'later'] : ['entry'];
        return {
          kind: cursor === null ? 'baseline' : phase === 'gap' ? 'gap' : 'page',
          through: (cursor ?? 0) + ids.length + (phase === 'gap' ? 1 : 0),
          events: ids.map((id, i) => ({
            id, position: (cursor ?? 0) + i + 1 + (phase === 'gap' ? 1 : 0)
          }))
        };
      }
    },
    publish() {
      attempts++;
      if (phase === 'before-receipt') pause();
      return phase === 'unconfirmed' ? undefined : 'received';
    }
  });
  (async () => {
    const status = await flow.login(account, 'synthetic', Date.now() + 60_000);
    const history = flow.history();
    flow.dispose();
    fs.writeSync(1, JSON.stringify({ status, attempts, history, pid: process.pid }));
  })().catch(error => { console.error(error); process.exitCode = 1; });
`;

function fixture(t) {
  const directory = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'duty-crash-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  function seed(account) {
    fs.writeFileSync(join(directory, Buffer.from(account).toString('hex') + '.json'),
      JSON.stringify({ version: 1, cursor: 1, ids: ['old'], gap: false }), { mode: 0o600 });
  }
  function args(account, phase) {
    return ['-e', worker, storeModule, flowModule, directory, account, phase];
  }
  function run(account, phase) {
    const result = spawnSync(process.execPath, args(account, phase), { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    return JSON.parse(result.stdout);
  }
  async function paused(account, phase) {
    const child = spawn(process.execPath, args(account, phase), { stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = once(child, 'close');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
      clearTimeout(timer);
    });
    let output = '';
    for await (const chunk of child.stdout) {
      output += chunk;
      if (output.includes('\n')) break;
    }
    const marker = JSON.parse(output);
    assert.equal(marker.phase, phase);
    assert.equal(marker.pid, child.pid);
    return {
      marker,
      async crash() {
        assert.equal(child.kill('SIGKILL'), true);
        assert.deepEqual(await exited, [null, 'SIGKILL']);
        clearTimeout(timer);
        t.diagnostic(`Node ${marker.pid}: ${marker.phase}, attempts=${marker.attempts}, SIGKILL`);
      }
    };
  }
  return { directory, seed, run, paused };
}

for (const phase of ['before-attempt', 'before-receipt']) {
  test(`SIGKILL ${phase}: restart retains uncertainty and suppresses replay through later events and gaps`, async t => {
    const { seed, run, paused } = fixture(t);
    seed('A');
    seed('B');
    const child = await paused('A', phase);
    assert.equal(child.marker.attempts, Number(phase === 'before-receipt'));
    await child.crash();
    const restarted = run('A', 'resume');
    assert.equal(restarted.status, 'ok');
    assert.equal(restarted.attempts, 1);
    assert.deepEqual(restarted.history, { cursor: 4, ids: ['old', 'entry', 'later'], gap: false,
      uncertainIds: ['entry'] });
    assert.equal(run('B', 'normal').attempts, 1);
    const gap = run('A', 'gap');
    assert.equal(gap.status, 'gap');
    assert.deepEqual(gap.history.uncertainIds, ['entry']);
    assert.equal(run('A', 'resume').attempts, 0);
  });
}

test('SIGKILL during a locked write: live contender blocked, OS releases lock, only one later attempt', async t => {
  const { seed, run, paused } = fixture(t);
  seed('A');
  seed('B');
  const child = await paused('A', 'locked');
  const blocked = run('A', 'normal');
  assert.equal(blocked.status, 'storage-locked');
  assert.equal(blocked.history.cursor, 1);
  assert.equal(blocked.attempts, 0);
  assert.equal(run('B', 'normal').attempts, 1);
  await child.crash();
  assert.equal(run('A', 'normal').attempts, 1);
  assert.equal(run('A', 'normal').attempts, 0);
});

test('legacy directory lock stays detectable even with a very old timestamp', t => {
  const { directory, seed, run } = fixture(t);
  seed('A');
  const lock = join(directory, '41.json.lock');
  fs.mkdirSync(lock, { mode: 0o700 });
  fs.utimesSync(lock, 1, 1);
  assert.equal(run('A', 'normal').status, 'storage-locked');
  assert.equal(fs.statSync(lock).mtimeMs, 1000);
});

test('successful invocation without an explicit receipt stays uncertain across restart', t => {
  const { seed, run } = fixture(t);
  seed('A');
  const first = run('A', 'unconfirmed');
  assert.equal(first.status, 'ok');
  assert.equal(first.attempts, 1);
  assert.deepEqual(first.history.uncertainIds, ['entry']);
  const next = run('A', 'normal');
  assert.equal(next.attempts, 0);
  assert.deepEqual(next.history.uncertainIds, ['entry']);
});
