'use strict';

const { panelBounds } = require('./panel-bounds');

const HOME = 'https://openbot.run/app';

function allowed(url) {
  try {
    const target = new URL(url);
    return target.origin === 'https://openbot.run' && !target.username && !target.password;
  } catch { return false; }
}

// Owned by the host window, never by a project or a terminal browser grant.
function layoutOpenBot(owner, window, bounds, reload = false) {
  const frame = panelBounds(window, bounds);
  if (!frame) {
    owner.openBot?.setVisible(false);
    return;
  }
  if (!owner.openBot) {
    const { WebContentsView, session } = require('electron');
    const storage = session.fromPartition('persist:desktop-next-openbot');
    storage.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
    storage.setPermissionCheckHandler(() => false);
    const view = new WebContentsView({ webPreferences: {
      session: storage, sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, navigateOnDragDrop: false, devTools: false
    } });
    const page = view.webContents;
    page.on('before-input-event', (event, input) => {
      if (owner.openBot === view && view.getVisible()) owner.handlePanelShortcut?.(event, input);
    });
    page.on('focus', () => {
      if (owner.openBot === view && !window.isDestroyed()) window.webContents.send('openbot-focus');
    });
    page.setWindowOpenHandler(() => ({ action: 'deny' }));
    for (const event of ['will-navigate', 'will-redirect']) {
      page.on(event, (e, url) => {
        if (e.isMainFrame !== false && !allowed(e.url || url)) e.preventDefault();
      });
    }
    let attempt = 0;
    const error = () => {
      if (owner.openBot === view && !window.isDestroyed()) {
        ++attempt;
        view.openBotFailed = true;
        view.setVisible(false);
        window.webContents.send('openbot-load-error');
      }
    };
    page.on('render-process-gone', error);
    view.startOpenBot = () => {
      const current = ++attempt;
      view.openBotFailed = false;
      return page.loadURL(HOME).catch(() => {
        if (attempt === current) error();
      });
    };
    owner.openBot = view;
    window.contentView.addChildView(view);
    reload = true;
  }
  owner.openBot.setBounds(frame);
  // A layout pass must not cover the error message with an empty native view.
  owner.openBot.setVisible(reload || !owner.openBot.openBotFailed);
  if (reload) owner.openBot.startOpenBot();
}

function disposeOpenBot(owner, window) {
  const view = owner.openBot;
  if (!view) return;
  owner.openBot = null;
  if (!window.isDestroyed()) window.contentView.removeChildView(view);
  if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
}

module.exports = { layoutOpenBot, disposeOpenBot, allowed };
