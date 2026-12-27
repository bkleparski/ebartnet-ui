'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { mkdtempSync, readFileSync, rmSync } = fs;
const { execFileSync } = require('node:child_process');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { bindDutyNotifications } = require('../src/main/stage3/duty-notifications.cjs');

const page = (kind, through, ...ids) => ({
  kind, through, events: ids.map((id, index) => ({
    id, position: through - ids.length + index + 1,
    body: 'synthetic private data', url: 'https://example.invalid/'
  }))
});

function privateDirectory(t) {
  const directory = mkdtempSync(join(fs.realpathSync(tmpdir()), 'duty-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function rig(t, directory = privateDirectory(t)) {
  const app = new EventEmitter();
  const powerMonitor = new EventEmitter();
  const reads = [];
  const replies = [];
  const notices = [];
  const opened = [];
  const checks = [];
  const fake = { allowed: true, permit: true };
  const flow = bindDutyNotifications({
    mode: 'synthetic', app, powerMonitor, directory,
    adapter: {
      read(identity, cursor, signal) {
        reads.push({ identity, cursor, signal });
        assert.ok(replies.length, 'Unexpected adapter read');
        return replies.shift();
      },
      canOpen(identity, id, signal) {
        checks.push({ identity, id, signal });
        return fake.authorize ? fake.authorize() : fake.allowed;
      }
    },
    publish(notice, click) {
      if (!fake.permit) throw new Error('Permission denied');
      notices.push({ notice, click });
      fake.afterPublish?.();
      return 'received';
    },
    prepareEntry(id, account, signal) {
      return fake.navigate?.(id, account, signal);
    },
    openEntry(id, account) {
      opened.push([id, account]);
      return true;
    }
  });
  t.after(flow.dispose);
  return { flow, login: (account, identity, expiresAt = Date.now() + 60_000) =>
    flow.login(account, identity, expiresAt), app, powerMonitor, reads, replies, notices, opened, checks, fake, directory };
}

test('main hard-disables the integration and disabled mode does not touch Electron or adapter', () => {
  const main = readFileSync(require.resolve('../src/main.js'), 'utf8');
  assert.match(main, /bindDutyNotifications\(\{ mode: 'disabled' \}\)/);
  assert.match(main, /app\.requestSingleInstanceLock\(\)/);
  assert.match(main, /app\.on\('second-instance'/);
  const untouched = new Proxy({}, { get() { assert.fail('Unexpected access'); } });
  assert.equal(bindDutyNotifications({ mode: 'disabled', app: untouched, adapter: untouched }), null);
  assert.throws(() => bindDutyNotifications({ mode: 'live' }), /Unsupported/);
});

test('first history is quiet and duplicates yield one neutral notice without any tab', async t => {
  const { flow, login, replies, notices, reads } = rig(t);
  replies.push(page('gap', 4, 'old'), page('page', 7, 'old', 'new', 'new'), page('page', 8, 'new'));
  assert.equal(await login('acct', 'session'), 'gap');
  assert.deepEqual(flow.history(), { cursor: 4, ids: ['old'], gap: true });
  assert.equal(notices.length, 0);
  assert.deepEqual(await Promise.all([flow.refresh(), flow.refresh()]), ['ok', 'ok']);
  await flow.refresh();
  assert.deepEqual(reads.map(read => read.cursor), [null, 4, 7]);
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0].notice, { title: 'Dyżur', body: 'Nowe powiadomienie. Otwórz Dyżur, aby je sprawdzić.' });
});

test('checkpoint follows account and is restored using the same store across receiver instances', async t => {
  const store = privateDirectory(t);
  const first = rig(t, store);
  first.replies.push(page('gap', 3, 'shared'), page('baseline', 1, 'other'));
  await first.login('a', 'session-a');
  await first.login('b', 'session-b');
  assert.deepEqual(first.flow.history().ids, ['other']);
  first.app.emit('before-quit');
  assert.equal(first.powerMonitor.listenerCount('resume'), 0);
  assert.equal(first.flow.history(), null);
  assert.equal(await first.flow.refresh(), 'idle');

  const next = rig(t, store);
  next.replies.push(page('page', 5, 'shared', 'next'));
  await next.login('a', 'session-a2');
  assert.equal(next.reads[0].cursor, 3);
  assert.deepEqual(next.flow.history().ids, ['shared', 'next']);
  assert.equal(next.notices.length, 1);
});

test('wake retries from the same cursor, rejects an implicit gap and quietly records a retention reset', async t => {
  const { flow, login, powerMonitor, replies, reads, notices } = rig(t);
  const pending = Promise.withResolvers();
  replies.push(page('gap', 3, 'old'), pending.promise, page('page', 6, 'unaccounted'),
    page('gap', 8, 'retained'), page('page', 9, 'new'));
  await login('a', 'session');
  const stale = flow.refresh();
  await Promise.resolve();
  powerMonitor.emit('suspend');
  assert.equal(reads[1].signal.aborted, true);
  assert.equal(await flow.refresh(), 'idle');
  powerMonitor.emit('resume');
  assert.equal(await flow.refresh(), 'invalid');
  assert.equal(flow.history().cursor, 3);
  assert.equal(await flow.refresh(), 'gap');
  pending.resolve(page('page', 4, 'late'));
  assert.equal(await stale, 'stale');
  assert.deepEqual(flow.history(), { cursor: 8, ids: ['old', 'retained'], gap: true });
  assert.equal(notices.length, 0);
  await flow.refresh();
  assert.equal(notices.length, 1);
  assert.deepEqual(reads.map(read => read.cursor), [null, 3, 3, 3, 8]);
});

test('denied notice leaves history and never repeats when permission returns', async t => {
  const { flow, login, replies, fake, notices } = rig(t);
  fake.permit = false;
  replies.push(page('baseline', 0), page('page', 1, 'missed'), page('page', 3, 'missed', 'next'));
  await login('a', 'session');
  await flow.refresh();
  assert.deepEqual(flow.history().ids, ['missed']);
  assert.equal(notices.length, 0);
  fake.permit = true;
  await flow.refresh();
  assert.deepEqual(flow.history().ids, ['missed', 'next']);
  assert.equal(notices.length, 1);
});

test('logout invalidates late reads and session expiry stops further requests', async t => {
  const { flow, login, replies, reads, notices } = rig(t);
  const pending = Promise.withResolvers();
  replies.push(page('baseline', 0), pending.promise, page('page', 1, 'success'), { kind: 'signed-out' });
  await login('a', 'old');
  const stale = flow.refresh();
  await Promise.resolve();
  flow.logout();
  assert.equal(await flow.refresh(), 'idle');
  assert.equal(reads[1].signal.aborted, true);
  await login('a', 'new');
  pending.resolve(page('page', 1, 'late'));
  assert.equal(await stale, 'stale');
  assert.deepEqual(flow.history().ids, ['success']);
  assert.equal(await flow.refresh(), 'signed-out');
  assert.equal(await flow.refresh(), 'idle');
  assert.equal(flow.history(), null);
  assert.equal(notices.length, 1);
  assert.equal(await notices[0].click(), false);
});

test('click authorizes only the entry ID and ignores denial or late authorization after logout', async t => {
  const { flow, login, replies, notices, checks, opened, fake } = rig(t);
  replies.push(page('baseline', 0), page('page', 3, 'denied', 'open', 'late'));
  await login('a', 'session');
  await flow.refresh();
  fake.allowed = false;
  assert.equal(await notices[0].click(), false);
  fake.allowed = true;
  assert.equal(await notices[1].click(), true);
  assert.equal(await notices[1].click(), false);
  const pending = Promise.withResolvers();
  fake.allowed = pending.promise;
  const late = notices[2].click();
  flow.logout();
  assert.equal(checks.at(-1).signal.aborted, true);
  pending.resolve(true);
  assert.equal(await late, false);
  assert.deepEqual(opened, [['open', 'a']]);
  assert.deepEqual(checks.map(({ identity, id }) => [identity, id]), [
    ['session', 'denied'], ['session', 'open'], ['session', 'open'], ['session', 'late']
  ]);
});

test('wake with continuous history delivers missed events after a transient read failure', async t => {
  const { flow, login, powerMonitor, replies, reads, notices } = rig(t);
  const failure = Promise.withResolvers();
  replies.push(page('gap', 2, 'old'), failure.promise, page('page', 3, 'while-asleep'));
  await login('a', 'session');
  powerMonitor.emit('suspend');
  powerMonitor.emit('resume');
  const retry = flow.refresh();
  failure.reject(new Error('Synthetic transport failure'));
  assert.equal(await retry, 'retry');
  assert.equal(flow.history().cursor, 2);
  assert.equal(await flow.refresh(), 'ok');
  assert.deepEqual(reads.map(read => read.cursor), [null, 2, 2]);
  assert.deepEqual(flow.history(), { cursor: 3, ids: ['old', 'while-asleep'], gap: false });
  assert.equal(notices.length, 1);
});

test('temporary authorization failure permits a second click', async t => {
  const { flow, login, replies, notices, fake, checks } = rig(t);
  replies.push(page('baseline', 0), page('page', 1, 'entry'));
  await login('a', 'session');
  await flow.refresh();
  fake.authorize = () => { throw new Error('Temporary authorization failure'); };
  assert.equal(await notices[0].click(), false);
  fake.authorize = null;
  assert.equal(await notices[0].click(), true);
  assert.equal(await notices[0].click(), false);
  assert.equal(checks.length, 3);
});

for (const rejects of [false, true]) {
  test(`navigation ${rejects ? 'rejection' : 'exception'} permits retry without repeating success`, async t => {
    const { flow, login, replies, notices, fake } = rig(t);
    replies.push(page('baseline', 0), page('page', 1, 'entry'));
    await login('a', 'session');
    await flow.refresh();
    const click = notices[0].click;
    fake.navigate = () => {
      const error = new Error('Temporary navigation failure');
      if (rejects) return Promise.reject(error);
      throw error;
    };
    assert.equal(await click(), false);
    const pending = Promise.withResolvers();
    fake.navigate = () => pending.promise;
    const opening = click();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(await click(), false);
    pending.resolve();
    assert.equal(await opening, true);
    assert.equal(await click(), false);
  });
}

test('suspend aborts pending authorization and the banner can be clicked after wake', async t => {
  const { flow, login, powerMonitor, replies, notices, fake, checks, opened } = rig(t);
  replies.push(page('baseline', 0), page('page', 1, 'entry'), page('page', 1));
  await login('a', 'session');
  await flow.refresh();
  const pending = Promise.withResolvers();
  fake.allowed = pending.promise;
  const click = notices[0].click;
  const stale = click();
  assert.equal(await click(), false);
  powerMonitor.emit('suspend');
  assert.equal(checks[0].signal.aborted, true);
  powerMonitor.emit('resume');
  await flow.refresh();
  assert.deepEqual(opened, []);
  fake.allowed = true;
  assert.equal(await click(), true);
  pending.resolve(true);
  assert.equal(await stale, false);
  assert.deepEqual(opened, [['entry', 'a']]);
  assert.equal(await click(), false);
});

test('an authorization result from the previous account cannot navigate', async t => {
  const { flow, login, replies, notices, fake, checks, opened } = rig(t);
  replies.push(page('baseline', 0), page('page', 1, 'shared'),
    page('baseline', 0), page('page', 1, 'shared'));
  await login('a', 'session-a');
  await flow.refresh();
  const pending = Promise.withResolvers();
  fake.allowed = pending.promise;
  const old = notices[0].click();
  await login('b', 'session-b');
  assert.equal(checks[0].signal.aborted, true);
  await flow.refresh();
  pending.resolve(true);
  assert.equal(await old, false);
  fake.allowed = true;
  assert.equal(await notices[0].click(), false);
  assert.equal(await notices[1].click(), true);
  assert.deepEqual(opened, [['shared', 'b']]);
});

for (const interruption of ['suspend', 'logout']) {
  test(`publication interrupted by ${interruption} preserves the unread suffix without repeating banners`, async t => {
    const { flow, login, powerMonitor, replies, notices, fake, reads, opened } = rig(t);
    replies.push(page('baseline', 0), page('page', 4, 'first', 'second', 'second', 'last'),
      page('page', 4, 'second', 'second', 'last'), page('page', 5, 'first'));
    await login('a', 'session');
    fake.afterPublish = () => {
      fake.afterPublish = null;
      if (interruption === 'suspend') powerMonitor.emit('suspend');
      else flow.logout();
    };
    assert.equal(await flow.refresh(), 'stale');
    assert.equal(notices.length, 1);
    if (interruption === 'suspend') {
      powerMonitor.emit('resume');
      assert.equal(await flow.refresh(), 'ok');
    } else {
      assert.equal(await login('a', 'replacement'), 'ok');
      assert.equal(await notices[0].click(), false);
    }
    assert.equal(await flow.refresh(), 'ok');
    assert.deepEqual(reads.map(read => read.cursor), [null, 0, 1, 4]);
    assert.deepEqual(flow.history(), { cursor: 5, ids: ['first', 'second', 'last'], gap: false });
    assert.equal(notices.length, 3);
    for (const { click } of notices.slice(1)) assert.equal(await click(), true);
    assert.deepEqual(opened, [['second', 'a'], ['last', 'a']]);
  });
}

test('interruption on the final banner returns stale and retains its checkpoint', async t => {
  const { flow, login, replies, notices, fake } = rig(t);
  replies.push(page('baseline', 0), page('page', 1, 'first'), page('page', 2, 'first'));
  await login('a', 'session');
  fake.afterPublish = () => flow.logout();
  assert.equal(await flow.refresh(), 'stale');
  assert.equal(await login('a', 'replacement'), 'ok');
  assert.equal(notices.length, 1);
  assert.equal(await notices[0].click(), false);
});

test('a continuous page clears the gap reported for a retention reset', async t => {
  const { flow, login, replies, notices } = rig(t);
  replies.push(page('baseline', 1, 'first'), page('gap', 4, 'retained'), page('page', 5, 'next'));
  await login('a', 'session');
  assert.equal(await flow.refresh(), 'gap');
  assert.equal(flow.history().gap, true);
  assert.equal(await flow.refresh(), 'ok');
  assert.equal(flow.history().gap, false);
  assert.equal(notices.length, 1);
});

test('a panel snapshot never proves continuity, even with 40 matching positions or no alerts', async t => {
  const { flow, login, replies, notices, reads } = rig(t);
  const forty = Array.from({ length: 40 }, (_, index) => 'id-' + index);
  replies.push(page('snapshot', 0), page('baseline', 0), page('snapshot', 40, ...forty),
    page('snapshot', 0), page('page', 1, 'protected'));
  assert.equal(await login('a', 'session'), 'continuity-unknown');
  assert.equal(flow.history(), null);
  assert.equal(await flow.refresh(), 'ok');
  assert.deepEqual(flow.history(), { cursor: 0, ids: [], gap: false });
  assert.equal(await flow.refresh(), 'continuity-unknown');
  assert.equal(await flow.refresh(), 'continuity-unknown');
  assert.equal(await flow.refresh(), 'ok');
  assert.deepEqual(reads.map(read => read.cursor), [null, null, 0, 0, 0]);
  assert.equal(notices.length, 1);
});

test('sparse batches are invalid and leave history intact', async t => {
  const { flow, login, replies, notices } = rig(t);
  const sparse = page('page', 2, 'first', 'second');
  delete sparse.events[0];
  replies.push(page('baseline', 0), sparse);
  await login('a', 'session');
  assert.equal(await flow.refresh(), 'invalid');
  assert.deepEqual(flow.history(), { cursor: 0, ids: [], gap: false });
  assert.equal(notices.length, 0);
});

test('account switch cancels async navigation before the sink applies it', async t => {
  const { flow, login, replies, notices, fake, opened } = rig(t);
  replies.push(page('baseline', 0), page('page', 1, 'entry'), page('baseline', 0));
  await login('a', 'session-a');
  await flow.refresh();
  const pending = Promise.withResolvers();
  let context;
  fake.navigate = async (id, account, signal) => {
    context = { id, account, signal };
    await pending.promise;
    return true;
  };
  const clicked = notices[0].click();
  await Promise.resolve();
  await Promise.resolve();
  await login('b', 'session-b');
  pending.resolve();
  assert.equal(await clicked, false);
  assert.equal(context.id, 'entry');
  assert.equal(context.account, 'a');
  assert.equal(context.signal.aborted, true);
  assert.deepEqual(opened, []);
});

test('wake retries cancelled preparation and rechecks access before committing navigation', async t => {
  const { flow, login, powerMonitor, replies, notices, fake, opened } = rig(t);
  replies.push(page('baseline', 0), page('page', 1, 'entry'), page('page', 1));
  await login('a', 'session');
  await flow.refresh();
  const pending = Promise.withResolvers();
  fake.navigate = () => pending.promise;
  const click = notices[0].click;
  const opening = click();
  await Promise.resolve();
  await Promise.resolve();
  powerMonitor.emit('suspend');
  powerMonitor.emit('resume');
  await flow.refresh();
  assert.equal(await click(), false);
  pending.resolve(true);
  assert.equal(await opening, false);
  assert.deepEqual(opened, []);
  fake.navigate = () => { fake.allowed = false; };
  assert.equal(await click(), false);
  assert.deepEqual(opened, []);
  fake.navigate = null;
  fake.allowed = true;
  assert.equal(await click(), true);
  assert.equal(await click(), false);
  assert.deepEqual(opened, [['entry', 'a']]);
});

test('independent processes resume account cursors and suppress repeated IDs after exit', t => {
  const directory = privateDirectory(t);
  const script = `
    const { EventEmitter } = require('node:events');
    const { bindDutyNotifications } = require(process.argv[1]);
    const [directory, phase] = process.argv.slice(2);
    const reads = [], notices = [], states = [];
    let lastID;
    const flow = bindDutyNotifications({
      mode: 'synthetic', directory, app: new EventEmitter(), powerMonitor: new EventEmitter(),
      adapter: {
        read(identity, cursor, _signal, account) {
          reads.push([account, cursor]);
          if (cursor === null) return { kind: 'baseline', through: 0, events: [] };
          const ids = phase === 'seed' ? ['shared'] : ['shared', 'next-' + account];
          return { kind: 'page', through: cursor + ids.length, events: ids.map((id, i) => ({
            id, position: cursor + i + 1, body: 'BODY', url: 'https://synthetic.invalid/CONTENT'
          })) };
        },
        canOpen(_identity, id) { lastID = id; return true; }
      },
      publish(_notice, click) { notices.push(click); return 'received'; },
      openEntry(id, account) { states.push([account, id]); return true; }
    });
    (async () => {
      for (const account of ['A', 'B']) {
        const offset = notices.length;
        await flow.login(account, 'SESSION-' + phase, Date.now() + 60_000);
        if (phase === 'seed') await flow.refresh();
        for (const click of notices.slice(offset)) await click();
      }
      require('node:fs').writeSync(1, JSON.stringify({ pid: process.pid, reads, states, lastID }));
      process.exit(0);
    })().catch(() => process.exit(1));
  `;
  const run = phase => JSON.parse(execFileSync(process.execPath, [
    '-e', script, require.resolve('../src/main/stage3/duty-notifications.cjs'), directory, phase
  ], { encoding: 'utf8' }));
  const first = run('seed');
  assert.deepEqual(first.reads, [['A', null], ['A', 0], ['B', null], ['B', 0]]);
  assert.deepEqual(first.states, [['A', 'shared'], ['B', 'shared']]);
  const second = run('resume');
  assert.notEqual(first.pid, second.pid);
  assert.deepEqual(second.reads, [['A', 1], ['B', 1]]);
  assert.deepEqual(second.states, [['A', 'next-A'], ['B', 'next-B']]);
  for (const account of ['A', 'B']) {
    const file = join(directory, Buffer.from(account).toString('hex') + '.json');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      version: 2, cursor: 3, ids: ['shared', 'next-' + account], gap: false, uncertainIds: []
    });
  }
  t.diagnostic(`Node processes ${first.pid} and ${second.pid}: A/B resumed from cursor 1`);
});

test('corrupt persisted checkpoint blocks replay and does not affect another account', async t => {
  const { directory, flow, login, replies, reads, notices } = rig(t);
  const file = join(directory, '41.json');
  fs.writeFileSync(file, '{"version":1', { mode: 0o600 });
  assert.equal(await login('A', 'bad'), 'storage-error');
  assert.equal(await flow.refresh(), 'storage-error');
  assert.equal(flow.history(), null);
  assert.equal(reads.length, 0);
  assert.equal(readFileSync(file, 'utf8'), '{"version":1');
  replies.push(page('baseline', 0), page('page', 1, 'entry'));
  assert.equal(await login('B', 'good'), 'ok');
  assert.equal(await flow.refresh(), 'ok');
  assert.equal(notices.length, 1);
});

test('failed atomic write preserves the last durable prefix without replay', async t => {
  const { flow, login, replies, notices, directory } = rig(t);
  replies.push(page('baseline', 0), page('page', 2, 'one', 'two'), page('page', 2, 'two'));
  await login('A', 'session');
  const rename = fs.renameSync;
  let attempts = 0;
  const fault = t.mock.method(fs, 'renameSync', (...args) => {
    if (++attempts === 3) throw new Error('Synthetic rename failure');
    return rename(...args);
  });
  assert.equal(await flow.refresh(), 'storage-error');
  assert.deepEqual(flow.history(), { cursor: 1, ids: ['one'], gap: false });
  assert.deepEqual(fs.readdirSync(directory).sort(), ['41.json', '41.json.lock']);
  assert.equal(notices.length, 1);
  fault.mock.restore();
  assert.equal(await flow.refresh(), 'ok');
  assert.equal(notices.length, 2);
});

test('uncertain directory sync suppresses delivery and resumes from the visible checkpoint', async t => {
  const { flow, login, replies, notices } = rig(t);
  replies.push(page('baseline', 0), page('page', 1, 'one'), page('page', 3, 'one', 'two'));
  await login('A', 'session');
  const sync = fs.fsyncSync;
  const fault = t.mock.method(fs, 'fsyncSync', descriptor => {
    if (fs.fstatSync(descriptor).isDirectory()) throw new Error('Synthetic sync failure');
    return sync(descriptor);
  });
  assert.equal(await flow.refresh(), 'storage-error');
  assert.equal(notices.length, 0);
  fault.mock.restore();
  assert.equal(await flow.refresh(), 'ok');
  assert.equal(notices.length, 1);
});

test('independent receivers reject a stale compare-and-replace', async t => {
  const first = rig(t);
  const second = rig(t, first.directory);
  first.replies.push(page('baseline', 0));
  await first.login('A', 'first');
  const pending = Promise.withResolvers();
  first.replies.push(pending.promise);
  const old = first.flow.refresh();
  await Promise.resolve();
  second.replies.push(page('page', 1, 'entry'));
  assert.equal(await second.login('A', 'second'), 'ok');
  pending.resolve(page('page', 1, 'entry'));
  assert.equal(await old, 'storage-error');
  assert.equal(first.notices.length, 0);
  assert.equal(second.notices.length, 1);
});

for (const reason of ['logout', 'expiry', 'deadline']) {
  test(`${reason} while route preparation waits prevents navigation`, async t => {
    const { flow, login, replies, notices, fake, opened } = rig(t);
    const clock = t.mock.method(Date, 'now', () => 100);
    replies.push(page('baseline', 0), page('page', 1, 'entry'));
    await login('A', 'session', 200);
    await flow.refresh();
    const waiting = Promise.withResolvers();
    const started = Promise.withResolvers();
    fake.navigate = (_id, _account, signal) => {
      started.resolve(signal);
      return waiting.promise;
    };
    flow.expire('A', 'previous-session');
    const opening = notices[0].click();
    const signal = await started.promise;
    if (reason === 'logout') flow.logout();
    if (reason === 'expiry') flow.expire('A', 'session');
    if (reason === 'deadline') clock.mock.mockImplementation(() => 200);
    waiting.resolve(true);
    assert.equal(await opening, false);
    assert.equal(signal.aborted, true);
    assert.equal(await notices[0].click(), false);
    assert.deepEqual(opened, []);
  });
}

test('storage rejects public directories, symlink aliases and checkpoint symlinks', async t => {
  const { directory, login, reads } = rig(t);
  const alias = join(directory, 'alias');
  fs.symlinkSync(directory, alias);
  assert.throws(() => rig(t, alias), /Non-canonical/);
  const shared = join(directory, 'shared');
  fs.mkdirSync(shared, { mode: 0o755 });
  assert.throws(() => rig(t, shared), /private/);
  fs.symlinkSync(join(directory, 'absent'), join(directory, '41.json'));
  assert.equal(await login('A', 'session'), 'storage-error');
  assert.equal(reads.length, 0);
  assert.equal(fs.existsSync(join(directory, 'absent')), false);
});

test('abandoned writer lock prevents publication without resetting a previously saved cursor', async t => {
  const { directory, flow, login, replies, notices } = rig(t);
  replies.push(page('baseline', 0), page('page', 1, 'entry'));
  await login('A', 'session');
  fs.unlinkSync(join(directory, '41.json.lock'));
  fs.mkdirSync(join(directory, '41.json.lock'), { mode: 0o700 });
  assert.equal(await flow.refresh(), 'storage-locked');
  assert.deepEqual(flow.history(), { cursor: 0, ids: [], gap: false });
  assert.equal(notices.length, 0);
});

test('deduplication limit stops before publishing an ID whose checkpoint cannot fit', async t => {
  const { directory, flow, login, replies, notices } = rig(t);
  const ids = Array.from({ length: 4096 }, (_, index) => 'id-' + index);
  fs.writeFileSync(join(directory, '41.json'), JSON.stringify({
    version: 1, cursor: 4096, ids, gap: false
  }), { mode: 0o600 });
  replies.push(page('page', 4098, 'id-0', 'overflow'));
  assert.equal(await login('A', 'session'), 'storage-error');
  assert.deepEqual(flow.history(), { cursor: 4097, ids, gap: false });
  assert.equal(notices.length, 0);
});

test('failed receipt checkpoint preserves uncertainty and suppresses replay after restart', async t => {
  const first = rig(t);
  first.replies.push(page('baseline', 0), page('page', 1, 'entry'));
  await first.login('A', 'first');
  const rename = fs.renameSync;
  let calls = 0;
  const fault = t.mock.method(fs, 'renameSync', (...args) => {
    if (++calls === 2) throw new Error('Synthetic receipt checkpoint failure');
    return rename(...args);
  });
  assert.equal(await first.flow.refresh(), 'storage-error');
  assert.equal(first.notices.length, 1);
  first.flow.dispose();
  fault.mock.restore();

  const restarted = rig(t, first.directory);
  restarted.replies.push(page('page', 3, 'entry', 'later'));
  assert.equal(await restarted.login('A', 'second'), 'ok');
  assert.equal(restarted.notices.length, 1);
  assert.deepEqual(restarted.flow.history(), {
    cursor: 3, ids: ['entry', 'later'], gap: false, uncertainIds: ['entry']
  });
});

test('4096 maximum-length IDs and uncertainties survive an overflowing gap', async t => {
  const { directory, flow, login, replies, notices } = rig(t);
  const ids = Array.from({ length: 4096 }, (_, index) => String(index).padStart(96, '0'));
  fs.writeFileSync(join(directory, '41.json'), JSON.stringify({
    version: 2, cursor: 4096, ids, gap: false, uncertainIds: ids
  }), { mode: 0o600 });
  replies.push(page('gap', 4098, 'overflow'), page('gap', 4098, ids[0]));
  assert.equal(await login('A', 'session'), 'storage-error');
  assert.deepEqual(flow.history(), { cursor: 4096, ids, gap: false, uncertainIds: ids });
  assert.equal(await flow.refresh(), 'gap');
  assert.deepEqual(flow.history(), { cursor: 4098, ids, gap: true, uncertainIds: ids });
  assert.equal(notices.length, 0);
});
