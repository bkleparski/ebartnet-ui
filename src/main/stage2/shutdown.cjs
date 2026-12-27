'use strict';

// Never let an unresponsive Chromium operation hide the outcome of the
// previous phase. A timeout counts as a failure of that phase only.
async function completePhase(actions, timeoutMs = 5000) {
  let timer;
  const done = Promise.allSettled(actions.map(async action => action()))
    .then(results => results.every(r => r.status === 'fulfilled'));
  try {
    return await Promise.race([done, new Promise(resolve => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

// A window can disappear from BrowserWindow.getAllWindows() before its
// asynchronous teardown finishes. Keep the outcome until the app exits.
function createShutdown(report = code => console.error(code)) {
  const started = new WeakMap();
  const pending = new Set();
  let exitCode = 0;
  function close(binding) {
    if (started.has(binding)) return started.get(binding);
    const task = Promise.resolve().then(() => binding.closeAll()).catch(error => {
      const cleanup = error?.code === 'DUTY_CLEANUP';
      if (!cleanup) exitCode = 1;
      report(cleanup ? 'DUTY_CLEANUP' : 'DUTY_CUTOFF');
    }).finally(() => pending.delete(task));
    started.set(binding, task);
    pending.add(task);
    return task;
  }
  async function finish() {
    while (pending.size) await Promise.all([...pending]);
    return exitCode;
  }
  return { close, finish };
}

function closeNavigation(navigation, report = code => console.error(code)) {
  try { navigation?.close(); }
  catch { report('TERMINAL_CLEANUP'); }
}

module.exports = { createShutdown, completePhase, closeNavigation };
