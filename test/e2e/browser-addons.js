'use strict';

// Electron-only regression. It uses a temporary profile and a localhost fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, WebContentsView, session, dialog, shell } = require('electron');

async function run() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'edex-addons-electron-'));
  app.setPath('userData', root);
  app.setPath('sessionData', root);
  let posts = 0;
  let gets = 0;
  const server = http.createServer((request, response) => {
    if (request.method === 'POST') posts++;
    else gets++;
    response.setHeader('content-type', 'text/html');
    response.end('<!doctype html><title>Fixture</title><form method="post"><input name="fixture" value="only-once"></form>');
  });
  const windows = [];
  const browsers = [];
  let openBot;
  try {
    await app.whenReady();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const pageUrl = 'http://127.0.0.1:' + server.address().port + '/';
    const source = path.join(root, 'fixture');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'manifest.json'), JSON.stringify({
      manifest_version: 3, name: 'Fikcyjny dodatek', version: '1.0',
      content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['fixture.js'] }],
      action: { default_popup: 'popup.html' }
    }));
    await fs.writeFile(path.join(source, 'fixture.js'), [
      'document.documentElement.dataset.addon = "running"',
      'document.addEventListener("fixture-ping", () => document.documentElement.dataset.pong = "true")'
    ].join(';'));
    await fs.writeFile(path.join(source, 'popup.html'),
      '<title>Fikcyjny panel</title><input type="file"><button type="button">Fikcyjny panel</button>');

    const { openAddonPopup } = require('../../src/main/browser-addon-popup');
    const { WorkspaceBrowser } = require('../../src/main/workspace-browser');
    function makeBrowser(profileId) {
      const window = new BrowserWindow({ show: false });
      windows.push(window);
      const browser = new WorkspaceBrowser(window, () => {}, () => {}, profileId);
      browsers.push(browser);
      return browser;
    }
    const a = makeBrowser('1'.repeat(32));
    const b = makeBrowser('2'.repeat(32));
    const approve = () => true;
    const current = () => {};
    const [record] = await a.addons.install(() => source, approve, current);
    assert.equal(record.enabled, true);

    const popupInfo = await a.addons.popup(record.id, current);
    await openAddonPopup(windows[0], a.session, popupInfo, current);
    const popup = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === popupInfo.url);
    assert(popup);
    assert.equal(popup.webContents.session, a.session);
    assert.equal(popup.webContents.getLastWebPreferences().sandbox, true);
    assert.equal(popup.webContents.getLastWebPreferences().preload, undefined);
    assert.equal(await popup.webContents.executeJavaScript('document.querySelector("button").textContent'), 'Fikcyjny panel');
    const inputIntercepted = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('No file chooser interception event')), 1500);
      const observe = (_event, method, details) => {
        if (method !== 'Page.fileChooserOpened') return;
        clearTimeout(timer);
        popup.webContents.debugger.off('message', observe);
        resolve(details);
      };
      popup.webContents.debugger.on('message', observe);
    });
    const [chooser, activated] = await Promise.all([inputIntercepted, popup.webContents.executeJavaScript(`(() => {
      if (!navigator.userActivation.isActive) return false;
      document.querySelector('input[type=file]').showPicker();
      return true;
    })()`, true)]);
    assert(activated && chooser.backendNodeId, 'native input picker must be intercepted before opening');
    assert.equal(await popup.webContents.executeJavaScript('document.querySelector("input").files.length'), 0);
    const filesystemPicker = await popup.webContents.executeJavaScript(`(async () => {
      if (!navigator.userActivation.isActive) return 'missing gesture';
      try { await window.showOpenFilePicker(); return 'selected'; }
      catch (error) {
        return typeof window.showOpenFilePicker === 'undefined' && error.name === 'TypeError'
          ? 'unavailable' : error.name;
      }
    })()`, true);
    assert.equal(filesystemPicker, 'unavailable', 'File System Access picker must be disabled');
    const popupGets = gets;
    for (const blocked of [pageUrl, 'file:///does-not-exist']) {
      await popup.webContents.executeJavaScript('location.href = ' + JSON.stringify(blocked)).catch(() => {});
      await delay(50);
      assert.equal(popup.webContents.getURL(), popupInfo.url);
    }
    assert.equal(gets, popupGets);
    popup.destroy();

    async function navigate(browser, url) {
      const loaded = once(browser.contents, 'did-finish-load');
      browser.navigate('go', url);
      await loaded;
      await delay(50);
    }
    const isInjected = contents => contents.executeJavaScript('document.documentElement.dataset.addon === "running"');
    await navigate(a, pageUrl);
    const hidden = a.contents;
    assert.equal(await isInjected(hidden), true);
    a.navigate('tab-new');
    await navigate(a, pageUrl + 'post');
    const posted = once(a.contents, 'did-finish-load');
    void a.contents.executeJavaScript('document.querySelector("form").submit()').catch(() => {});
    await posted;
    const active = a.contents;
    assert.equal(posts, 1);
    assert.equal(await isInjected(active), true);

    const hiddenBrowser = makeBrowser(a.profileId);
    await navigate(hiddenBrowser, pageUrl);
    const hiddenInOtherWindow = hiddenBrowser.contents;
    assert.equal(await isInjected(hiddenInOtherWindow), true);

    await navigate(b, pageUrl);
    const otherOriginal = b.contents;
    openBot = new WebContentsView({ webPreferences: {
      session: session.fromPartition('persist:desktop-next-openbot'), sandbox: true
    } });
    windows[0].contentView.addChildView(openBot);
    await openBot.webContents.loadURL(pageUrl);
    await windows[1].loadURL(pageUrl);
    for (const contents of [otherOriginal, openBot.webContents, windows[1].webContents]) {
      assert(!await isInjected(contents));
      assert.equal(contents.session.extensions.getExtension(a.session.extensions.getAllExtensions()[0].id), null);
    }

    assert.equal((await a.addons.setEnabled(record.id, false, () => false, current))[0].enabled, true);
    assert.equal(a.contents, active);
    assert.equal(await active.executeJavaScript(
      'document.dispatchEvent(new Event("fixture-ping")); document.documentElement.dataset.pong'), 'true');
    const before = gets;
    assert.equal((await a.addons.setEnabled(record.id, false, approve, current))[0].enabled, false);
    assert(active.isDestroyed());
    assert(hidden.isDestroyed());
    assert(hiddenInOtherWindow.isDestroyed());
    assert.equal(b.contents, otherOriginal);
    assert.equal(a.pages.length, 2);
    assert.deepEqual(a.pages.map(page => page.reopenUrl), [pageUrl, pageUrl + 'post']);
    assert.equal(a.contents.navigationHistory.canGoBack(), false);
    assert.equal(posts, 1, 'no POST replay');
    assert.equal(gets, before, 'no automatic GET');
    await navigate(a, pageUrl + 'post');
    assert.equal(await isInjected(a.contents), false);
    assert.equal(posts, 1);
    const hud = path.join(root, 'hud.html');
    await fs.writeFile(hud, '<title>Fikcyjny HUD</title>');
    const trusted = new BrowserWindow({ show: false, webPreferences: {
      preload: path.join(__dirname, '../../src/preload.js'), sandbox: true, contextIsolation: true
    } });
    windows.push(trusted);
    const { registerWorkspaceTools } = require('../../src/main/workspace-tools');
    registerWorkspaceTools({
      isWorkspaceHud: contents => contents === trusted.webContents,
      requireTrustedSender: event => {
        if (event.sender !== trusted.webContents) throw Error('Untrusted fixture sender');
      },
      providers: {},
      credentials: {}
    });
    const untrusted = new BrowserWindow({ show: false, webPreferences: {
      preload: path.join(__dirname, '../../src/preload.js'), sandbox: true, contextIsolation: true
    } });
    windows.push(untrusted);
    await untrusted.loadFile(hud);
    await assert.rejects(untrusted.webContents.executeJavaScript(
      'workspaceToolsApi.listBrowserAddons("alpha")'
    ), /Untrusted fixture sender/);
    await trusted.loadFile(hud);
    const invoke = (method, ...args) => trusted.webContents.executeJavaScript(
      'workspaceToolsApi[' + JSON.stringify(method) + '](...' + JSON.stringify(args) + ')'
    );
    const library = { version: 2, workspaces: [
      { id: 'alpha', createdAt: 1, browserProfile: a.profileId },
      { id: 'beta', createdAt: 2, browserProfile: b.profileId }
    ] };
    await trusted.webContents.executeJavaScript(
      'localStorage.setItem("ebartnet-ui.workspaceSession.v2", ' + JSON.stringify(JSON.stringify(library)) + ')'
    );
    const migrationDialog = dialog.showMessageBox;
    dialog.showMessageBox = async (_window, options) => {
      assert.match(options.detail, /Profil: /);
      return { response: 1 };
    };
    try {
      await invoke('select', 'alpha', ['alpha', 'beta']);
      await invoke('openBrowser', 'alpha', b.profileId);
      assert.equal(await invoke('browserProfileId', 'alpha'), a.profileId);
      assert.equal((await invoke('listBrowserAddons', 'alpha')).length, 1);
      await invoke('select', 'beta', ['alpha', 'beta']);
      await invoke('openBrowser', 'beta', a.profileId);
      assert.equal(await invoke('browserProfileId', 'beta'), b.profileId);
      assert.deepEqual(await invoke('listBrowserAddons', 'beta'), []);
      await invoke('select', 'alpha', ['alpha', 'beta']);
    } finally { dialog.showMessageBox = migrationDialog; }
    await assert.rejects(invoke('listBrowserAddons', 'beta'), /aktywnego projektu/);
    await trusted.webContents.executeJavaScript(
      'window.fixtureLoaded = new Promise(resolve => workspaceToolsApi.onEvent(event => {'
      + 'if (event.type === "browser" && event.value.url === ' + JSON.stringify(pageUrl)
      + ' && !event.value.loading) resolve(); })); true'
    );
    await invoke('controlBrowser', 'alpha', 'go', pageUrl);
    await trusted.webContents.executeJavaScript('window.fixtureLoaded');
    const originalDialog = dialog.showMessageBox;
    const originalOpen = shell.openExternal;
    const outbound = [];
    dialog.showMessageBox = async (_window, options) => {
      assert.equal(options.detail, pageUrl);
      return { response: 1 };
    };
    shell.openExternal = async url => { outbound.push(url); };
    try {
      await assert.rejects(invoke('openBrowserExternally', 'alpha', pageUrl + 'changed'), /Adres strony/);
      await invoke('openBrowserExternally', 'alpha', pageUrl);
      assert.deepEqual(outbound, [pageUrl]);
    } finally {
      dialog.showMessageBox = originalDialog;
      shell.openExternal = originalOpen;
    }
    const candidate = path.join(root, 'second-fixture');
    await fs.mkdir(candidate);
    await fs.writeFile(path.join(candidate, 'manifest.json'), JSON.stringify({
      manifest_version: 3, name: 'Drugi dodatek', version: '1.0'
    }));
    const originalPicker = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [candidate] });
    dialog.showMessageBox = async (_window, options) => {
      assert.match(options.detail, new RegExp(a.profileId));
      await invoke('controlBrowser', 'alpha', 'tab-new');
      await invoke('controlBrowser', 'alpha', 'tab-select', '0');
      return { response: 1 };
    };
    try {
      await assert.rejects(invoke('installBrowserAddon', 'alpha'), /aktywnego projektu/);
      const [stillDisabled] = await invoke('listBrowserAddons', 'alpha');
      assert.equal(stillDisabled.enabled, false);
      await assert.rejects(invoke('setBrowserAddonEnabled', 'alpha', stillDisabled.id, true), /aktywnego projektu/);
      assert.equal((await invoke('listBrowserAddons', 'alpha'))[0].enabled, false);
    } finally {
      dialog.showOpenDialog = originalPicker;
      dialog.showMessageBox = originalDialog;
    }
    console.log('Browser add-ons E2E: profile isolation, guarded popup, live disable, no POST replay and HUD IPC OK');
  } finally {
    if (openBot && !openBot.webContents.isDestroyed()) openBot.webContents.close({ waitForBeforeUnload: false });
    for (const browser of browsers) browser.dispose();
    for (const window of windows) if (!window.isDestroyed()) window.destroy();
    server.closeAllConnections();
    server.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

app.on('window-all-closed', () => {});
const timer = setTimeout(() => app.exit(1), 35_000);
run().then(() => app.exit(0)).catch(error => {
  console.error(error);
  app.exit(1);
}).finally(() => clearTimeout(timer));
