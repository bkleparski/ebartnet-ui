'use strict';

// A slow macOS permission sheet can leave the very first local navigation
// pending. Never automatically reload a committed document or a live session.
async function loadHud(win, file, quitting, schedule = setTimeout) {
  const view = win.webContents;
  let committed = false;
  const mark = () => { committed = true; };
  view.once('did-navigate', mark);
  let timer;
  const expired = Symbol('expired');
  try {
    const loading = win.loadFile(file);
    const deadline = new Promise(resolve => {
      timer = schedule(() => resolve(expired), 15000);
    });
    if (await Promise.race([loading, deadline]) !== expired) return;
    if (committed || quitting() || win.isDestroyed() || view.isDestroyed() || view.getURL()) {
      return loading;
    }
    // Promise.race still handles ERR_ABORTED from the superseded navigation.
    return win.loadFile(file);
  } finally {
    clearTimeout(timer);
    view.removeListener('did-navigate', mark);
  }
}

module.exports = { loadHud };
