'use strict';

const { panelBounds } = require('./panel-bounds');

// Local T3 Code only. The renderer sends bounds, never an address.
const ORIGIN = 'http://127.0.0.1:3773';
const HOME = `${ORIGIN}/`;
const PARTITION = 'persist:desktop-next-t3';
// ERR_ABORTED: a superseded or blocked navigation, not an outage.
const ABORTED = -3;
const configured = new WeakSet();

function allowed(url) {
  try {
    const target = new URL(url);
    return target.protocol === 'http:' && target.origin === ORIGIN && !target.username && !target.password;
  } catch { return false; }
}

// Subframes may use an empty document; they may not leave the T3 origin.
function frameAllowed(url) {
  return url === 'about:blank' || url === 'about:srcdoc' || allowed(url);
}

function grant(permission, url) {
  // Copy buttons only: write-only clipboard from the local T3 page.
  return permission === 'clipboard-sanitized-write' && allowed(url);
}

// One session for every window, configured once so listeners do not pile up.
function t3Session(session) {
  const storage = session.fromPartition(PARTITION);
  if (configured.has(storage)) return storage;
  configured.add(storage);
  storage.setPermissionRequestHandler((_contents, permission, reply, details) =>
    reply(grant(permission, details?.requestingUrl)));
  storage.setPermissionCheckHandler((_contents, permission, origin) => grant(permission, origin));
  storage.on('will-download', event => event.preventDefault());
  return storage;
}

// Only a local launcher can pass the one-time T3 pairing link on stdin.
// Reject unrelated URLs, query strings and credentials. Do not retain it for reloads.
function readPairLink(stream) {
  if (!stream || stream.isTTY) return Promise.resolve(null);
  return new Promise(resolve => {
    let line = '';
    function finish() {
      clearTimeout(timer);
      stream.off('data', read);
      stream.off('end', finish);
      stream.off('error', fail);
      stream.pause();
      const url = line.trim();
      const prefix = ORIGIN + '/pair#token=';
      resolve(url.startsWith(prefix) && /^[A-Za-z0-9._~%-]{8,1024}$/.test(url.slice(prefix.length)) ? url : null);
      line = '';
    }
    function fail() { line = ''; finish(); }
    function read(chunk) {
      line += chunk;
      if (line.length > 1200) return fail();
      if (line.includes('\n')) finish();
    }
    const timer = setTimeout(fail, 30000).unref();
    stream.once('end', finish);
    stream.once('error', fail);
    stream.on('data', read);
  });
}

// Owned by the host window, independent of OpenBot and of any project or browser grant.
function layoutT3(owner, window, bounds, reload = false, firstLink = null) {
  const frame = panelBounds(window, bounds);
  if (!frame) {
    owner.t3?.setVisible(false);
    return;
  }
  if (!owner.t3) {
    const { WebContentsView, session } = require('electron');
    const view = new WebContentsView({ webPreferences: {
      session: t3Session(session), sandbox: true, contextIsolation: true,
      nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
      webSecurity: true, allowRunningInsecureContent: false, webviewTag: false,
      navigateOnDragDrop: false, devTools: false
    } });
    const page = view.webContents;
    page.on('before-input-event', (event, input) => {
      if (owner.t3 === view && view.getVisible()) owner.handlePanelShortcut?.(event, input);
    });
    page.on('focus', () => {
      if (owner.t3 === view && !window.isDestroyed()) window.webContents.send('t3-focus');
    });
    page.setWindowOpenHandler(() => ({ action: 'deny' }));
    page.on('will-attach-webview', event => event.preventDefault());
    const guard = (event, url) => {
      const target = event.url || url;
      if (event.isMainFrame === false ? !frameAllowed(target) : !allowed(target)) event.preventDefault();
    };
    for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect']) page.on(name, guard);
    // No credential prompt and no stored login: HTTP auth is always cancelled.
    page.on('login', (event, _response, _info, callback) => {
      event.preventDefault();
      callback();
    });
    let attempt = 0;
    const error = () => {
      if (owner.t3 !== view || window.isDestroyed() || view.t3Failed) return;
      ++attempt;
      view.t3Failed = true;
      view.setVisible(false);
      window.webContents.send('t3-load-error');
    };
    page.on('render-process-gone', error);
    page.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
      if (isMainFrame && code !== ABORTED) error();
    });
    // loadURL resolves on an HTTP error page, so the status decides.
    page.on('did-navigate', (_event, _url, status) => {
      if (status >= 400) error();
    });
    view.startT3 = (target = HOME) => {
      const current = ++attempt;
      view.t3Failed = false;
      return page.loadURL(target).catch(() => {
        if (attempt === current) error();
      });
    };
    owner.t3 = view;
    window.contentView.addChildView(view);
    reload = true;
  }
  if (firstLink) reload = true;
  owner.t3.setBounds(frame);
  // A layout pass must not cover the error message with an empty native view.
  owner.t3.setVisible(reload || !owner.t3.t3Failed);
  if (reload) owner.t3.startT3(firstLink || HOME);
  return true;
}

function disposeT3(owner, window) {
  const view = owner.t3;
  if (!view) return;
  owner.t3 = null;
  if (!window.isDestroyed()) window.contentView.removeChildView(view);
  if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
}

module.exports = { layoutT3, disposeT3, allowed, readPairLink };
