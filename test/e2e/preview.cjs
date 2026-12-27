'use strict';

// Copied beside offline.cjs only for the manual macOS test bundle.
const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

function prepare() {
  if (app.isReady() || !app.isPackaged) throw Error('Expected the standalone preview');
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
  const dir = fs.mkdtempSync('/tmp/eb-signal-preview-');
  for (const key of ['appData', 'userData', 'sessionData', 'crashDumps', 'temp', 'logs']) {
    const sub = path.join(dir, key);
    fs.mkdirSync(sub, { mode: 0o700 });
    if (key === 'logs') app.setAppLogsPath(sub);
    else app.setPath(key, sub);
  }
  for (const flag of ['use-mock-keychain', 'disable-background-networking', 'disable-component-update', 'disable-sync']) {
    app.commandLine.appendSwitch(flag);
  }
}

function sampleOnly(ses) {
  const base = app.getAppPath();
  const allowed = new Set(['test/signal/index.html', 'test/signal/example.css',
    'src/renderer/signal-tokens.v1.css', 'src/renderer/assets/fonts/GeistMono-Variable.woff2']
    .map(name => path.join(base, name)));
  ses.webRequest.onBeforeRequest((req, done) => {
    let ok = false;
    try { ok = allowed.has(fileURLToPath(req.url)); } catch { /* local files only */ }
    done({ cancel: !ok });
  });
  ses.setPermissionRequestHandler((_wc, _permission, done) => done(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on('will-download', event => event.preventDefault());
}

async function loadSample(parent, contents) {
  // Install the file-only policy synchronously, before any navigation.
  sampleOnly(contents.session);
  await contents.loadFile(path.join(app.getAppPath(), 'test/signal/index.html'));
  await applyMode(parent, contents);
}

async function applyMode(parent, contents) {
  const light = await parent.webContents.executeJavaScript("document.documentElement.dataset.themeMode === 'light'");
  await contents.executeJavaScript(light
    ? "document.documentElement.dataset.themeMode='light'"
    : "document.documentElement.dataset.themeMode='dark'");
}

function items(parent) {
  const ses = session.fromPartition('signal-sample', { cache: false });
  let sample;
  async function show() {
    if (!sample || sample.isDestroyed()) {
      sample = new BrowserWindow({
        parent, show: false, width: 802, height: 660, minWidth: 280,
        webPreferences: { session: ses, devTools: false, sandbox: true, contextIsolation: true, nodeIntegration: false }
      });
      sample.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      sample.webContents.on('will-navigate', event => event.preventDefault());
      await loadSample(parent, sample.webContents);
      sample.setTitle('Terminy · Dane przykładowe');
    } else await applyMode(parent, sample.webContents);
    sample.show();
  }
  return [
    { label: 'Signal · Systemowy', click: () => parent.webContents.send('duty:shortcut', 'signal-system') },
    { label: 'Terminy · Dane przykładowe', click: () => show().catch(() => console.error('PREVIEW_ERROR')) }
  ];
}
module.exports = { prepare, items, loadSample };
