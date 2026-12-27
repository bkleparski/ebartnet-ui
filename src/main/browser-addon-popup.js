'use strict';

const { BrowserWindow } = require('electron');

const owners = new WeakMap();
const contents = new Map();

function popupNavigation(profile, details) {
  const popup = contents.get(details.webContentsId);
  if (!popup || popup.profile !== profile) return undefined;
  return details.resourceType !== 'mainFrame' || details.url !== popup.url;
}

function closeAddonPopup(owner, profile) {
  const popup = owners.get(owner);
  if (popup && (!profile || popup.profile === profile)) popup.window.destroy();
}

async function openAddonPopup(owner, profile, { title, url }, assertCurrent) {
  assertCurrent();
  closeAddonPopup(owner);
  const window = new BrowserWindow({
    parent: owner, modal: true, show: false, width: 440, height: 560,
    title: 'Dodatek: ' + title, autoHideMenuBar: true,
    webPreferences: {
      session: profile, sandbox: true, contextIsolation: true, nodeIntegration: false,
      nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webviewTag: false,
      navigateOnDragDrop: false, devTools: false, disableBlinkFeatures: 'FileSystemAccessLocal'
    }
  });
  const page = window.webContents;
  const id = page.id;
  const popup = { profile, url, window };
  contents.set(id, popup);
  owners.set(owner, popup);
  window.once('closed', () => {
    contents.delete(id);
    if (owners.get(owner) === popup) owners.delete(owner);
  });
  page.on('page-title-updated', event => event.preventDefault());
  page.on('will-attach-webview', event => event.preventDefault());
  page.on('will-frame-navigate', event => {
    if (!event.isMainFrame || event.url !== url) event.preventDefault();
  });
  page.on('will-redirect', event => event.preventDefault());
  page.setWindowOpenHandler(() => ({ action: 'deny' }));
  try {
    await page.loadURL('about:blank');
    assertCurrent();
    page.debugger.attach('1.3');
    page.debugger.once('detach', () => setImmediate(() => {
      if (!window.isDestroyed()) window.destroy();
    }));
    // Native input pickers use CDP; the renderer disables File System Access pickers separately.
    let timer;
    try {
      await Promise.race([
        page.debugger.sendCommand('Page.enable').then(() => (
          page.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true })
        )),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Brak ochrony konfiguracji plików.')), 5000); })
      ]);
    } finally { clearTimeout(timer); }
    assertCurrent();
    await page.loadURL(url);
    assertCurrent();
    if (page.getURL() !== url) throw Error('Nieprawidłowy adres panelu dodatku.');
    window.show();
  } catch {
    if (!window.isDestroyed()) window.destroy();
    throw Error('Electron nie mógł bezpiecznie otworzyć panelu tego dodatku.');
  }
}

module.exports = { openAddonPopup, closeAddonPopup, popupNavigation };
