'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const library = { version: 2, workspaces: [
  { id: 'alpha', createdAt: 1, browserProfile: 'a'.repeat(32) },
  { id: 'beta', createdAt: 2, browserProfile: 'b'.repeat(32) }
] };
const legacy = library.workspaces[0].browserProfile;
const expirationDate = 2_000_000_000;
const headless = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;

async function runStage(root, stage) {
  const { app, BrowserWindow, dialog, nativeImage, shell, session, webContents } = require('electron');
  app.setPath('userData', root);
  app.setPath('sessionData', root);
  if (process.platform === 'darwin') app.commandLine.appendSwitch('use-mock-keychain');
  await app.whenReady();
  const { browserSession, PERSONAL_PROFILE } = require('../../src/main/workspace-browser');
  const { registerWorkspaceTools } = require('../../src/main/workspace-tools');
  const grants = require('../../src/main/browser-grants');
  const { webUrl } = require('../../src/main/browser-address');
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    if (request.url === '/login-google') response.setHeader('Set-Cookie',
      'fixture=private; HttpOnly; SameSite=Lax; Max-Age=86400; Path=/');
    response.setHeader('Content-Type', 'text/html');
    response.end('<!doctype html><title>Fixture</title>');
  });
  const owners = new Set();
  const windows = [];
  let decision = 1;
  let beforeDecision;
  let beforeChat;
  const opened = [];
  dialog.showMessageBox = async (_window, options) => {
    await beforeDecision?.(options);
    return { response: decision };
  };
  shell.openExternal = async url => { opened.push(url); };
  const { ownerFor, terminalLink } = registerWorkspaceTools({
    requireTrustedSender: () => {},
    activeProjectCwd: async () => { await beforeChat?.(); return root; },
    launch: () => { throw Error('Fixture has no external chat backend.'); },
    isWorkspaceHud: contents => owners.has(contents),
    providers: {},
    credentials: {}
  });
  try {
    const portFile = path.join(root, 'fixture-port');
    const port = stage === 'seed' ? 0 : Number(await fs.readFile(portFile, 'utf8'));
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    if (stage === 'seed') await fs.writeFile(portFile, String(server.address().port));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const profile = browserSession(PERSONAL_PROFILE);
    const previous = browserSession(legacy);
    const openBot = session.fromPartition('persist:desktop-next-openbot');
    const previousUrl = origin + '/legacy';
    const accountDestinations = new Map([
      ['https://accounts.google.com/', origin + '/login-google'],
      ['https://account.microsoft.com/', origin + '/login-microsoft']
    ]);
    const providerRoutes = [];
    function interceptAccountRequests(partition) {
      partition.webRequest.onBeforeRequest((details, callback) => {
        const redirectURL = accountDestinations.get(details.url);
        if (redirectURL) {
          providerRoutes.push({ url: details.url, partition });
          if (partition === profile && details.resourceType === 'mainFrame') return callback({ redirectURL });
        }
        const url = new URL(details.url);
        if (url.protocol === 'http:' || url.protocol === 'https:') {
          return callback({ cancel: !webUrl(details.url) || url.origin !== origin });
        }
        const navigation = details.resourceType === 'mainFrame' || details.resourceType === 'subFrame';
        callback({ cancel: navigation && !(partition === session.defaultSession && url.protocol === 'file:') });
      });
    }
    for (const partition of [profile, previous, openBot, session.defaultSession]) interceptAccountRequests(partition);
    const cookies = partition => partition.cookies.get({ url: origin, name: 'fixture' });
    const createHud = async (name, trusted = true) => {
      const fixture = path.join(root, name + '.html');
      await fs.writeFile(fixture, '<!doctype html><title>Fikcyjny HUD</title>');
      const window = new BrowserWindow({ show: false, webPreferences: {
        preload: path.join(__dirname, '../../src/preload.js'), sandbox: true, contextIsolation: true
      } });
      windows.push(window);
      if (trusted) owners.add(window.webContents);
      await window.loadFile(fixture);
      await window.webContents.executeJavaScript(
        'localStorage.setItem("ebartnet-ui.workspaceSession.v2", ' + JSON.stringify(JSON.stringify(library)) + ')'
      );
      await window.webContents.executeJavaScript(
        'window.fixtureLinks = []; workspaceToolsApi.onOpenUrl(token => window.fixtureLinks.push(token));'
        + 'window.fixtureEvents = []; workspaceToolsApi.onEvent(event => window.fixtureEvents.push(event)); true'
      );
      const invoke = (method, ...args) => window.webContents.executeJavaScript(
        'workspaceToolsApi[' + JSON.stringify(method) + '](...' + JSON.stringify(args) + ')'
      );
      invoke.updateLibrary = updated => window.webContents.executeJavaScript(
        'localStorage.setItem("ebartnet-ui.workspaceSession.v2", ' + JSON.stringify(JSON.stringify(updated)) + ')'
      );
      invoke.nextTerminalLink = () => window.webContents.executeJavaScript('window.fixtureLinks.shift()');
      invoke.takeEvents = () => window.webContents.executeJavaScript('window.fixtureEvents.splice(0)');
      invoke.sender = window.webContents;
      invoke.window = window;
      // Headless Ozone reports a 1px display. Supply fixture viewport bounds so
      // the HUD can lay out its native child view in headless and Xvfb runs.
      if (headless) window.getContentBounds = () => ({ x: 0, y: 0, width: 800, height: 600 });
      return invoke;
    };
    const waitForPage = async (partition, url) => {
      for (let attempt = 0; attempt < 120; attempt++) {
        const result = webContents.getAllWebContents().find(contents => !contents.isDestroyed()
          && contents.session === partition && contents.getURL() === url && !contents.isLoadingMainFrame());
        if (result) return result;
        await delay(25);
      }
      assert.fail('Missing fixture page ' + url);
    };
    const openPage = async (call, workspace, partition, url) => {
      await call('controlBrowser', workspace, 'go', url);
      return waitForPage(partition, url);
    };

    if (stage === 'seed') {
      await previous.cookies.set({ url: origin, name: 'fixture', value: 'isolated', expirationDate });
      const extension = path.join(root, 'fixture-extension');
      await fs.mkdir(extension);
      await fs.writeFile(path.join(extension, 'manifest.json'), JSON.stringify({
        manifest_version: 3, name: 'Fixture', version: '1.0'
      }));
      await previous.extensions.loadExtension(extension, { allowFileAccess: false });
      assert.equal(previous.extensions.getAllExtensions().length, 1);
    }

    const alpha = await createHud('alpha');
    const second = await createHud('second');
    const untrusted = await createHud('untrusted', false);
    await assert.rejects(untrusted('chooseAccountProfile', 'alpha', true), /dostępu/);
    await alpha('select', 'alpha', ['alpha', 'beta']);
    await second('select', 'beta', ['alpha', 'beta']);

    if (stage === 'seed') {
      decision = 0;
      await assert.rejects(alpha('browserProfileId', 'alpha'), /Anulowano przypisanie/);
      assert.deepEqual((await cookies(previous)).map(cookie => cookie.value), ['isolated']);
      decision = 1;
      beforeDecision = async options => {
        assert.match(options.detail, new RegExp(legacy));
        const changed = structuredClone(library);
        changed.workspaces[0].browserProfile = library.workspaces[1].browserProfile;
        await alpha.updateLibrary(changed);
      };
      await assert.rejects(alpha('browserProfileId', 'alpha'), /zmieniło się podczas potwierdzania/);
      beforeDecision = undefined;
      await alpha.updateLibrary(library);
    }
    assert.equal(await alpha('browserProfileId', 'alpha'), legacy);
    const beta = await second('browserProfileId', 'beta');
    interceptAccountRequests(browserSession(beta));
    assert.notEqual(beta, library.workspaces[1].browserProfile);
    await second('select', 'alpha', ['alpha']);
    assert.equal(await second('browserProfileId', 'alpha'), legacy);
    await second('select', 'beta', ['beta']);
    assert.equal(await second('browserProfileId', 'beta'), beta);
    await alpha('openBrowser', 'alpha', beta, { tabs: [origin + '/wrong'] });
    await openPage(alpha, 'alpha', previous, previousUrl);
    assert.deepEqual((await cookies(previous)).map(cookie => cookie.value), ['isolated']);
    await assert.rejects(alpha('chooseAccountProfile', 'beta', true), /przełączony/);
    await assert.rejects(alpha('signInToAccount', 'alpha', 'google', 'personal'), /Najpierw wybierz/);
    await assert.rejects(alpha('signInToAccount', 'alpha', 'google', origin), /miejsce logowania/);
    assert.deepEqual(providerRoutes, []);

    if (stage === 'seed') {
      await alpha('signInToAccount', 'alpha', 'google');
      await alpha('signInToAccount', 'alpha', 'microsoft');
      await assert.rejects(alpha('signInToAccount', 'alpha', origin), /dostawca/);
      assert.deepEqual(opened, ['https://accounts.google.com/', 'https://account.microsoft.com/']);
      decision = 0;
      await alpha('chooseAccountProfile', 'alpha', true);
      assert.equal(await alpha('browserProfileId', 'alpha'), legacy);
      decision = 1;
    }

    const token = grants.registerTerminal(alpha.sender.id, url => terminalLink(alpha.sender, url));
    await grants.browserCommand(token, ['open', origin + '/cli-normal']);
    const normalTicket = await alpha.nextTerminalLink();
    assert(normalTicket);
    await alpha('openBrowserFromTerminal', 'alpha', normalTicket, legacy);
    await waitForPage(previous, origin + '/cli-normal');

    await grants.browserCommand(token, ['open', origin + '/cli-queued']);
    const queuedTicket = await alpha.nextTerminalLink();
    assert(queuedTicket);
    await grants.browserCommand(token, ['open', origin + '/cli-in-flight']);
    const inFlightTicket = await alpha.nextTerminalLink();
    assert(inFlightTicket);
    const execute = alpha.sender.executeJavaScript.bind(alpha.sender);
    let releaseLookup;
    let lookupStarted;
    const pendingLookup = new Promise(resolve => { lookupStarted = resolve; });
    alpha.sender.executeJavaScript = async (code, ...args) => {
      if (code.startsWith('(() => {') && code.includes('ebartnet-ui.workspaceSession.v2')) {
        await new Promise(resolve => { releaseLookup = resolve; lookupStarted(); });
      }
      return execute(code, ...args);
    };
    const inFlight = alpha('openBrowserFromTerminal', 'alpha', inFlightTicket, legacy);
    await pendingLookup;
    await alpha('chooseAccountProfile', 'alpha', true);
    alpha.sender.executeJavaScript = execute;
    releaseLookup();
    await inFlight;
    await assert.rejects(grants.browserCommand(token, ['open', origin + '/cli-private']), /prywatnym profilu/);
    await assert.rejects(alpha('openBrowserFromTerminal', 'alpha', queuedTicket, legacy), /nie jest już dostępny/);
    assert(!requests.some(url => ['/cli-queued', '/cli-in-flight', '/cli-private'].includes(url)));
    grants.unregisterTerminal(token);
    assert.equal(await alpha('browserProfileId', 'alpha'), null);
    await assert.rejects(alpha('signInToAccount', 'beta', 'google', 'personal'), /przełączony/);
    await assert.rejects(untrusted('signInToAccount', 'alpha', 'google', 'personal'), /dostępu/);
    await assert.rejects(alpha('signInToAccount', 'alpha', origin, 'personal'), /dostawca/);
    const firstProvider = stage === 'seed' ? 'google' : 'microsoft';
    const systemCalls = opened.slice();
    await alpha.takeEvents();
    await alpha('signInToAccount', 'alpha', firstProvider, 'personal');
    const originalTab = await waitForPage(profile, origin + '/login-' + firstProvider);
    const events = await alpha.takeEvents();
    const openedIndex = events.findIndex(event => event.type === 'account-page-opened' && event.workspace === 'alpha');
    assert(openedIndex >= 0);
    assert(events.slice(openedIndex + 1).some(event => event.type === 'browser' && event.value.personal));
    assert(!(await second.takeEvents()).some(event => event.type === 'account-page-opened'));
    const privatePage = stage === 'seed' ? originalTab : await openPage(alpha, 'alpha', profile, origin + '/return');
    if (stage === 'seed') {
      await alpha('signInToAccount', 'alpha', 'microsoft', 'personal');
      const anotherTab = await waitForPage(profile, origin + '/login-microsoft');
      assert.notEqual(anotherTab.id, originalTab.id);
      assert(!originalTab.isDestroyed());
      await alpha('controlBrowser', 'alpha', 'tab-close', '1');
    }
    assert.deepEqual(opened, systemCalls);
    assert.deepEqual(providerRoutes.map(route => route.url), stage === 'seed'
      ? [...accountDestinations.keys()] : ['https://account.microsoft.com/']);
    assert(providerRoutes.every(route => route.partition === profile));
    if (stage === 'seed') await privatePage.executeJavaScript("localStorage.setItem('fixture', 'personal')");
    assert.equal(await privatePage.executeJavaScript("localStorage.getItem('fixture')"), 'personal');
    assert.deepEqual((await cookies(profile)).map(cookie => cookie.value), ['private']);
    assert.equal(profile.extensions.getAllExtensions().length, 0);
    for (const [method, ...args] of [
      ['listBrowserAddons'], ['installBrowserAddon'], ['setBrowserAddonEnabled', 'fixture', true],
      ['openBrowserAddonPopup', 'fixture']
    ]) await assert.rejects(alpha(method, 'alpha', ...args), /aktywnego projektu/);
    for (const partition of [openBot, session.defaultSession, browserSession(beta)]) {
      assert.deepEqual(await cookies(partition), []);
    }

    alpha.window.showInactive();
    const layout = () => alpha('layoutBrowser', 'alpha', { x: 0, y: 0, width: 240, height: 160 });
    await layout();
    decision = 0;
    assert.equal(await alpha('capture', 'alpha'), null);
    decision = 1;

    const entry = ownerFor(alpha.window).entries.get('alpha');
    const snapshot = () => entry.chats.get('default')?.chat?.snapshot(true);
    const originalUrl = privatePage.getURL();
    const changed = /karta lub jej adres się zmieniły/;
    const changeUrlAndReturn = async () => {
      await privatePage.loadURL(origin + '/capture-changed');
      await privatePage.loadURL(originalUrl);
    };
    const duringConsent = async (change, error = changed) => {
      beforeDecision = async options => {
        assert.equal(options.detail, originalUrl);
        await change();
      };
      try {
        await assert.rejects(alpha('capture', 'alpha'), error);
        assert(!snapshot()?.attachment);
      } finally { beforeDecision = undefined; }
    };
    await duringConsent(async () => { await privatePage.loadURL(origin + '/capture-changed'); });
    await privatePage.loadURL(originalUrl);

    if (stage === 'seed') {
      await duringConsent(async () => {
        await alpha('controlBrowser', 'alpha', 'tab-new');
        await alpha('controlBrowser', 'alpha', 'tab-select', '0');
        await alpha('controlBrowser', 'alpha', 'tab-close', '1');
      });
      await duringConsent(async () => {
        await alpha('select', 'beta', ['alpha', 'beta']);
        await alpha('select', 'alpha', ['alpha', 'beta']);
        await layout();
      }, /Workspace został przełączony/);
      await duringConsent(changeUrlAndReturn);
      await duringConsent(async () => {
        const finished = once(privatePage, 'did-finish-load');
        await alpha('controlBrowser', 'alpha', 'reload');
        await finished;
      });
      await duringConsent(async () => {
        for (const hash of ['#capture-race', '']) {
          const navigated = once(privatePage, 'did-navigate-in-page');
          await privatePage.executeJavaScript('history.pushState(null, "", ' + JSON.stringify(originalUrl + hash) + ')');
          await navigated;
        }
      });
      await duringConsent(() => alpha('layoutBrowser', 'alpha', null));
      await layout();

      // Ozone headless has no compositor pixels. An Xvfb or native run uses
      // the real image; the headless run supplies only the pixel buffer.
      if (headless) privatePage.capturePage = async () => nativeImage.createFromBitmap(
        Buffer.from([255, 0, 0, 255]), { width: 1, height: 1 });
      const capture = entry.browser.capture.bind(entry.browser);
      entry.browser.capture = async () => {
        const attachment = await capture();
        await changeUrlAndReturn();
        return attachment;
      };
      try {
        await assert.rejects(alpha('capture', 'alpha'), changed);
        assert(!snapshot()?.attachment);
      } finally { entry.browser.capture = capture; }

      beforeChat = changeUrlAndReturn;
      try {
        await assert.rejects(alpha('capture', 'alpha'), changed);
        assert(!snapshot()?.attachment);
      } finally { beforeChat = undefined; }

      const result = await alpha('capture', 'alpha');
      assert.equal(result.attachment.url, originalUrl);
      assert.match(result.attachment.preview, /^data:image\/png;base64,/);
      assert.equal(snapshot().attachment.id, result.attachment.id);
      console.log('Browser accounts E2E: stale private screenshot consent refused; unchanged '
        + (headless ? 'fixture pixels' : 'native screenshot') + ' attached');
    }

    await second('chooseAccountProfile', 'beta', true);
    await second('openBrowser', 'beta');
    const secondPage = await openPage(second, 'beta', profile, origin + '/second');
    assert.equal(await secondPage.executeJavaScript("localStorage.getItem('fixture')"), 'personal');

    if (stage === 'seed') {
      await alpha('chooseAccountProfile', 'alpha', false);
      assert(privatePage.isDestroyed());
      assert.equal(await alpha('browserProfileId', 'alpha'), legacy);
      await assert.rejects(alpha('signInToAccount', 'alpha', 'microsoft', 'personal'), /Najpierw wybierz/);
      await alpha('openBrowser', 'alpha', legacy, { tabs: [previousUrl] });
      await waitForPage(previous, previousUrl);
      assert.deepEqual((await cookies(previous)).map(cookie => cookie.value), ['isolated']);
      profile.flushStorageData();
      await profile.cookies.flushStore();
      await previous.cookies.flushStore();
    } else {
      decision = 0;
      assert.equal(await alpha('signOutOfAccountProfile', 'alpha'), false);
      assert(!secondPage.isDestroyed());
      decision = 1;
      const close = secondPage.close.bind(secondPage);
      let finishClose;
      secondPage.close = options => { finishClose = () => close(options); };
      await second('controlBrowser', 'beta', 'tab-close', '0');
      assert(!secondPage.isDestroyed() && finishClose);
      const clearData = profile.clearData.bind(profile);
      profile.clearData = options => {
        assert(secondPage.isDestroyed(), 'logout must await an individually closing tab in the other HUD');
        return clearData(options);
      };
      const finished = alpha('signOutOfAccountProfile', 'alpha');
      await delay(50);
      assert(!secondPage.isDestroyed());
      finishClose();
      assert.equal(await finished, true);
      assert(privatePage.isDestroyed() && secondPage.isDestroyed());
      assert.equal(await alpha('browserProfileId', 'alpha'), legacy);
      assert.equal(await second('browserProfileId', 'beta'), beta);
      assert.deepEqual(await cookies(profile), []);
      assert.deepEqual((await cookies(previous)).map(cookie => cookie.value), ['isolated']);
      await alpha('chooseAccountProfile', 'alpha', true);
      await alpha('signInToAccount', 'alpha', 'microsoft', 'personal');
      const cleared = await waitForPage(profile, origin + '/login-microsoft');
      assert.equal(await cleared.executeJavaScript("localStorage.getItem('fixture')"), null);
    }
  } finally {
    for (const window of windows) window.destroy();
    server.closeAllConnections();
    server.close();
  }
}

async function run() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'edex-accounts-qa-'));
  try {
    const flags = headless ? ['--ozone-platform=headless', '--disable-gpu'] : [];
    for (const stage of ['seed', 'check']) {
      const result = spawnSync(require('electron'), [...flags, __filename, root, stage], { stdio: 'inherit', timeout: 35000 });
      if (result.error) throw result.error;
      assert.equal(result.status, 0, stage);
    }
    console.log('Browser accounts E2E: provider routes, private profile, restart, isolation, and local sign-out OK');
  } finally { await fs.rm(root, { force: true, recursive: true }); }
}

if (process.versions.electron) {
  const { app } = require('electron');
  app.on('window-all-closed', () => {});
  runStage(...process.argv.slice(-2)).then(() => app.quit()).catch(error => {
    console.error(error);
    app.exit(1);
  });
} else {
  run().catch(error => { console.error(error); process.exitCode = 1; });
}
