'use strict';

// Run the regular main, HUD, preload, workspace selection and quit handlers.
// Only external integrations and unrelated IPC are replaced in this process.
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { app, dialog, ipcMain, session } = require('electron');
const home = process.env.HOME;
assert.match(home, /^\/tmp\/eb-duty-0514-[a-zA-Z0-9]+$/);
const { mode, packaged, locked } = require('./case.json');
assert.equal(process.env.EB_DUTY_ISOLATED, locked ? '1' : undefined);
assert.equal(process.env.DUTY_TEST_MODE, locked ? 'ui' : undefined);
assert.ok(app.commandLine.hasSwitch('use-mock-keychain'));
assert.equal(app.commandLine.getSwitchValue('host-resolver-rules'), 'MAP * ~NOTFOUND');
app.enableSandbox();
app.setPath('appData', path.join(home, 'appData'));
dialog.showErrorBox = () => { console.error('Unexpected startup dialog'); app.exit(1); };
const root = app.getAppPath();
const load = createRequire(path.join(root, 'src/main.js'));
function fake(name, exports) {
  const filename = load.resolve(name);
  require.cache[filename] = { filename, loaded: true, exports };
}
fake('./main/windows-tasks/client', { createClient: () => ({ wake: async () => {} }) });
fake('./main/assistant/local-cli-bridge', { LocalCliBridge: class { async start() {} async stop() {} } });
fake('./main/openbot-panel', { disposeOpenBot() {}, layoutOpenBot() { assert.fail('Unexpected OpenBot call'); } });
module.exports = { spawn() { assert.fail('Unexpected PTY'); } };
const real = new Set(['workspace-tools:select', 'app:get-version', 'themes:list-custom']);
const settings = { windowTheme: 'dark', appearance: { style: locked || mode==='normal-keys' ? 'signal' : 'next', mode: 'dark', desktopNextIntroduced: true } };
const fixtures = {
  'settings:get': () => settings, 'settings:update': () => settings,
  'monitoring:start': () => {}, 'subscription-usage:read': () => null,
  'herdr-sessions:list': () => ({ agents: [] }),
  'files:list': () => ({ status: 'ok', cwd: '/demo', entries: [] }),
  'workspace-projects:default-location': () => ({ directory: '/demo' }),
  'workspace-projects:inspect': (_event, { root }) => ({ root, name: 'Demo' }),
  'terminal:start': (event, { sessionId }) => event.sender.send('terminal:data', { sessionId, data: 'demo' }),
  'workspace-tools:browser-profile-id': () => null
};
if (mode === 'normal-keys') {
  const tabs = [];
  const add = (event, {workspace}) => {
    const active = tabs.push('') - 1;
    event.sender.send('workspace-tools:event', {type:'browser',workspace,value:{tabs,active,url:'',titles:[]}});
  };
  fixtures['workspace-tools:browser-open'] = add;
  fixtures['workspace-tools:browser-action'] = add;
}
const handle = ipcMain.handle.bind(ipcMain);
let selections = 0;
ipcMain.handle = (name, fn) => handle(name, real.has(name) ? (...args) => {
  if (name === 'workspace-tools:select') selections++;
  return fn(...args);
} : fixtures[name] || (() => []));

require('../../evidence/combined.cjs').run(async () => {
  assert.equal(app.isReady(), false);
  app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeRequest((req, done) => done({ cancel: !req.url.startsWith('file:') }));
  });
  const shown = new Promise(resolve => app.once('browser-window-created', (_event, win) => {
    win.show = () => win.showInactive();
    win.once('show', () => resolve(win));
    win.webContents.on('console-message', event => {
      if (event.level === 'error') {
        console.error('HUD error', path.basename(event.sourceId), event.lineNumber, event.message.slice(0, 120));
        app.exit(1);
      }
    });
  }));
  assert.equal(process.argv.some(arg => arg.startsWith('--enable-features')), false);
  const enabled = app.commandLine.getSwitchValue('enable-features').split(',');
  for (const feature of ['ConnectionAllowlists', 'OverrideConnectionAllowlistOriginTrial']) {
    assert.equal(enabled.filter(value => value === feature).length, 1, feature);
  }
  assert.ok(require.cache[load.resolve('./main.js')]);
  console.log('PASS features before ready, no external --enable-features, package main src/main.js');
  if (packaged) {
    assert.equal(root, path.join(process.resourcesPath, 'app.asar'));
    assert.equal(app.isPackaged, true);
    console.log('PASS app.asar, isPackaged=', app.isPackaged);
  }
  const win = await shown;
  const wc = win.webContents;
  const prefs = wc.getLastWebPreferences();
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.nodeIntegration, false);
  const version = await wc.executeJavaScript('window.appApi.getVersion()');
  assert.equal(version, '0.5.1.3');
  console.log('PASS app:get-version', version, 'sandbox', prefs.sandbox);
  assert.ok(await wc.executeJavaScript('typeof window.workspaceToolsApi?.showDuty === "function" && typeof window.require === "undefined"'));
  assert.equal(app.getPath('userData'), path.join(home, 'appData/ebartnet-ui'));
  assert.equal(wc.getURL().includes('?test='), false);
  assert.equal(Object.keys(require.cache).some(key => key.endsWith('/stage2/offline.cjs')), false);
  if (locked) {
    assert.equal(process.env.EDEX_STORAGE_TEST, 'verify');
    assert.equal(Object.keys(require.cache).some(key => key.includes('/src/main/e2e/')), false);
    console.log('PASS release ignores test environment');
  }
  wc.setBackgroundThrottling(false);
  await wc.executeJavaScript('new Promise(resolve => {const poll=()=>document.getElementById("bootOverlay").hidden && window.workbenchUi ? resolve(true) : setTimeout(poll,30);poll()})');
  assert.ok(selections > 0);
  console.log('PASS normal main, private profile, sandbox, real workspace select, minimum', win.getMinimumSize());
  win.setMinimumSize(280, 420);
  return win;
}, mode, locked);
