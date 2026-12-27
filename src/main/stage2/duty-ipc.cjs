'use strict';

const { createDutyManager } = require('./security.cjs');

const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id);

function checkClosures(results) {
  const errors = results.filter(result => result.status === 'rejected');
  if (!errors.length) return;
  const critical = errors.find(result => result.reason?.code !== 'DUTY_CLEANUP');
  throw (critical || errors[0]).reason;
}

function dutyBounds(window, contents, rect) {
  const { x, y, width, height } = rect ?? {};
  if (![x, y, width, height].every(Number.isSafeInteger) ||
      x < 0 || y < 0 || width < 1 || height < 1) {
    throw new Error('Nieprawidłowe wymiary widoku Dyżuru.');
  }
  const right = x + width;
  const bottom = y + height;
  if (![right, bottom].every(Number.isSafeInteger)) {
    throw new Error('Nieprawidłowe wymiary widoku Dyżuru.');
  }

  const zoom = contents.getZoomFactor();
  const [left, top, endX, endY] = [x, y, right, bottom].map(edge => Math.round(edge * zoom));
  const size = window.getContentBounds();
  if (!Number.isFinite(zoom) || zoom <= 0 ||
      ![left, top, endX, endY].every(Number.isSafeInteger) ||
      endX <= left || endY <= top || endX > size.width || endY > size.height) {
    throw new Error('Widok Dyżuru wykracza poza obszar okna.');
  }
  return { x: left, y: top, width: endX - left, height: endY - top };
}

function bindDuty(window, isTrustedSender, report) {
  const contents = window.webContents;
  const manager = createDutyManager(window, report);
  let pending = Promise.resolve();
  let selected = { id: null };
  let known = new Set();
  let shutdown;

  function enqueue(action) {
    const result = pending.then(action);
    pending = result.catch(() => {});
    return result;
  }

  function authorize(event) {
    if (shutdown || window.isDestroyed() || contents.isDestroyed() ||
        event.sender !== contents || !event.senderFrame ||
        event.senderFrame !== contents.mainFrame || isTrustedSender(event) !== true) {
      throw new Error('Brak dostępu do Dyżuru.');
    }
  }

  async function hide(workspace) {
    try {
      return await manager.hide();
    } catch (error) {
      await manager.close(workspace);
      throw error;
    }
  }

  function handle(channel, action) {
    contents.ipc.handle('workspace-tools:duty-' + channel, async (event, payload) => {
      authorize(event);
      return action(event, payload?.workspace, payload?.rect);
    });
  }

  handle('show', (event, workspace, rect) => {
    const selection = selected;
    if (!validId(workspace) || workspace !== selection.id) {
      throw new Error('Dyżur wymaga aktywnego workspace.');
    }

    return enqueue(async () => {
      if (selection !== selected) throw new Error('Zmieniono aktywny workspace.');
      authorize(event);
      dutyBounds(window, contents, rect);
      if ((await manager.status(workspace)).error) await manager.close(workspace);

      // Cleanup can outlive a workspace switch or a shutdown request.
      if (selection !== selected) throw new Error('Zmieniono aktywny workspace.');
      authorize(event);
      return manager.show(workspace, dutyBounds(window, contents, rect));
    });
  });

  handle('hide', (event, workspace) => {
    const selection = selected;
    if (workspace !== undefined && (!validId(workspace) || workspace !== selection.id)) {
      throw new Error('Dyżur wymaga aktywnego workspace.');
    }

    return enqueue(() => {
      authorize(event);
      if (selection === selected && selection.id !== null) return hide(selection.id);
    });
  });

  handle('close', (event, workspace) => {
    if (!validId(workspace) || !known.has(workspace)) {
      throw new Error('Nieprawidłowy identyfikator workspace.');
    }

    return enqueue(async () => {
      authorize(event);
      try {
        await manager.close(workspace);
      } catch (error) {
        // Electron does not preserve custom Error fields across invoke().
        return { failure: error?.code === 'DUTY_CLEANUP' ? 'cleanup' : 'cutoff' };
      }
    });
  });

  async function select(workspace, ids) {
    if (shutdown || window.isDestroyed() || contents.isDestroyed()) throw new Error('Dyżur jest zamykany.');
    if (!validId(workspace) || !Array.isArray(ids) || ids.length > 12) {
      throw new Error('Nieprawidłowy wybór workspace.');
    }
    const next = new Set(ids);
    if (!next.has(workspace) || ![...next].every(validId)) {
      throw new Error('Nieprawidłowy wybór workspace.');
    }

    const previous = selected.id;
    const removed = [...known].filter(id => !next.has(id));
    known = next;
    if (previous !== workspace) selected = { id: workspace };

    // Hide synchronously in the manager before waiting for a queued cleanup.
    const hidden = Promise.allSettled(previous !== null && previous !== workspace ? [hide(previous)] : []);

    return enqueue(async () => {
      // Retire every removed session even if another cleanup fails.
      const results = [...await hidden, ...await Promise.allSettled(removed.map(id => manager.close(id)))];
      checkClosures(results);
    });
  }

  function closeAll() {
    if (!shutdown) {
      const workspace = selected.id;
      selected = { id: null };
      known.clear();
      const hidden = Promise.allSettled(workspace === null ? [] : [hide(workspace)]);
      shutdown = enqueue(async () => {
        checkClosures([...await hidden, ...await Promise.allSettled([manager.closeAll()])]);
      });
    }
    return shutdown;
  }

  return { select, closeAll };
}

module.exports = { bindDuty };
