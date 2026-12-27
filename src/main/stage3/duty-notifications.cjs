'use strict';

const notice = Object.freeze({ title: 'Dyżur', body: 'Nowe powiadomienie. Otwórz Dyżur, aby je sprawdzić.' });
const { dutyCheckpoints, token } = require('./duty-checkpoints.cjs');

function validate(batch, cursor) {
  const { kind, through, events } = batch;
  if (!['baseline', 'page', 'gap'].includes(kind) || !Array.isArray(events) || events.length > 40 ||
      !Number.isSafeInteger(through) || through < (cursor ?? 0)) return false;
  const before = through - events.length;
  if (before < 0) return false;
  if (kind === 'baseline' && (cursor !== null || before !== 0)) return false;
  if (kind === 'page' && (cursor === null || before !== cursor)) return false;
  if (kind === 'gap' && before <= (cursor ?? 0)) return false;
  for (const [index, event] of events.entries()) {
    if (!event || event.position !== before + index + 1 || !token(event.id)) return false;
  }
  return true;
}

function bindDutyNotifications({ mode, app, powerMonitor, adapter, publish, prepareEntry, openEntry, directory }) {
  // The actual Electron entry point calls only this mode. No live adapter exists.
  if (mode === 'disabled') return null;
  if (mode !== 'synthetic') throw new Error('Unsupported Duty notification mode');
  const checkpoints = dutyCheckpoints(directory);

  let session;
  let flight;
  let asleep = false;
  let disposed = false;

  function cancelRead() {
    const read = flight;
    flight = null;
    read?.controller.abort();
  }

  function cancelClicks(owner) {
    if (!owner) return;
    const pending = [...owner.clicks];
    owner.clicks.clear();
    for (const controller of pending) controller.abort();
  }

  function logout() {
    const previous = session;
    session = null;
    cancelRead();
    cancelClicks(previous);
  }

  function current(owner) {
    if (session !== owner) return false;
    if (Date.now() >= owner.expiresAt) {
      logout();
      return false;
    }
    return !asleep;
  }

  async function authorized(owner, id, signal) {
    const decision = await adapter.canOpen(owner.identity, id, signal, owner.account);
    if (!current(owner) || signal.aborted) return false;
    if (decision === 'signed-out') logout();
    return decision === true;
  }

  function clickFor(owner, id) {
    let used = false;
    let inFlight;
    return async () => {
      if (!current(owner) || used) return false;
      // A stale authorization may still be pending if the adapter ignores abort.
      // Keep navigation locked until its outcome is known.
      if (inFlight && (!inFlight.controller.signal.aborted || inFlight.opening)) return false;
      const controller = new AbortController();
      const { signal } = controller;
      const attempt = { controller, opening: false };
      inFlight = attempt;
      owner.clicks.add(controller);
      try {
        if (!await authorized(owner, id, signal)) return false;
        if (prepareEntry) {
          attempt.opening = true;
          if (!current(owner) || signal.aborted || await prepareEntry(id, owner.account, signal) === false ||
              !current(owner) || signal.aborted || !await authorized(owner, id, signal)) return false;
        }
        // Only this synchronous sink applies navigation. Preparation may wait,
        // but cannot apply a route. Recheck ownership in the commit turn.
        if (!current(owner) || signal.aborted || openEntry(id, owner.account) !== true) return false;
        used = true;
        return !signal.aborted;
      } catch {
        return false;
      } finally {
        owner.clicks.delete(controller);
        if (inFlight === attempt) inFlight = null;
      }
    };
  }

  async function refresh() {
    if (!session || !current(session)) return 'idle';
    if (flight) return flight.done;
    const owner = session;
    const read = { controller: new AbortController() };
    flight = read;
    read.done = Promise.resolve().then(async () => {
      if (flight !== read || !current(owner)) return 'stale';
      let previous;
      try {
        previous = checkpoints.get(owner.account);
      } catch {
        return 'storage-error';
      }
      const cursor = previous?.cursor ?? null;
      const batch = await adapter.read(owner.identity, cursor, read.controller.signal, owner.account);
      if (flight !== read || !current(owner)) return 'stale';
      if (batch?.kind === 'signed-out') {
        logout();
        return 'signed-out';
      }
      if (batch?.kind === 'snapshot') return 'continuity-unknown';
      if (!batch || !validate(batch, cursor)) return 'invalid';

      const ids = new Set(previous?.ids);
      const uncertain = new Set(previous?.uncertainIds);
      function commit(position, gap) {
        const next = {
          cursor: position, ids: [...ids], gap,
          ...(uncertain.size ? { uncertainIds: [...uncertain] } : {})
        };
        try {
          checkpoints.save(owner.account, previous, next);
        } catch (error) {
          return error.code === 'DUTY_LOCKED' ? 'storage-locked' : 'storage-error';
        }
        previous = next;
        return null;
      }

      if (batch.kind !== 'page') {
        for (const { id } of batch.events) ids.add(id);
        const gap = batch.kind === 'gap';
        return commit(batch.through, gap) ?? (gap ? 'gap' : 'ok');
      }

      for (const { id, position } of batch.events) {
        const seen = ids.has(id);
        ids.add(id);
        if (!seen) uncertain.add(id);
        const failure = commit(position, false);
        if (failure) return failure;
        if (seen) continue;
        let receipt;
        try {
          receipt = publish(notice, clickFor(owner, id));
        } catch {
          // A sink failure can occur after a side effect. Preserve uncertainty.
        }
        // Only a positive receipt from the synthetic sink resolves this ID.
        // A normal return from an invocation carries no delivery guarantee.
        if (receipt === 'received') {
          uncertain.delete(id);
          const failure = commit(position, false);
          if (failure) return failure;
        }
        if (flight !== read || !current(owner)) return 'stale';
      }
      if (previous.gap) return commit(cursor, false) ?? 'ok';
      return 'ok';
    }).catch(() => flight === read ? 'retry' : 'stale').finally(() => {
      if (flight === read) flight = null;
    });
    return read.done;
  }

  function login(account, identity, expiresAt) {
    if (disposed || !token(account) || !identity || !Number.isSafeInteger(expiresAt)) {
      throw new Error('Missing synthetic Duty session');
    }
    logout();
    session = { account, identity, expiresAt, clicks: new Set() };
    return refresh();
  }

  function expire(account, identity) {
    if (session?.account === account && session?.identity === identity) logout();
  }

  function history() {
    if (!session || !current(session)) return null;
    try {
      return checkpoints.get(session.account);
    } catch {
      return null;
    }
  }

  function suspend() {
    asleep = true;
    const owner = session;
    cancelRead();
    cancelClicks(owner);
  }

  function resume() {
    asleep = false;
    return refresh();
  }

  function dispose() {
    disposed = true;
    logout();
    clearInterval(timer);
    powerMonitor.removeListener('suspend', suspend);
    powerMonitor.removeListener('resume', resume);
    app.removeListener('before-quit', dispose);
  }

  const timer = setInterval(refresh, 60_000);
  timer.unref();
  powerMonitor.on('suspend', suspend);
  powerMonitor.on('resume', resume);
  app.once('before-quit', dispose);
  return { login, logout, expire, refresh, history, dispose };
}

module.exports = { bindDutyNotifications };
