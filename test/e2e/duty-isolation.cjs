'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { X509Certificate } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { createServer } = require('node:https');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createSecureContext } = require('node:tls');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');
const { createDutyManager } = require('../../src/main/stage2/security.cjs');

assert.equal(process.env.DUTY_TEST_MODE, 'isolation', 'use node test/e2e/duty-mac.cjs isolation');
// This manager-only test does not boot src/main.js.
const previous = app.commandLine.getSwitchValue('enable-features');
const unrelated = [previous, 'DutyFixtureUnrelated'].filter(Boolean).join(',');
const disabled = app.commandLine.getSwitchValue('disable-features');
app.commandLine.removeSwitch('enable-features');
app.commandLine.appendSwitch('enable-features', unrelated);
require('../../src/main/stage2/connection-features.cjs').configureDutyFeatures(app);
assert.ok(app.commandLine.getSwitchValue('enable-features').startsWith(unrelated + ','));
assert.equal(app.commandLine.getSwitchValue('disable-features'), disabled);
console.log('PASS existing Chromium feature list preserved and disabled features unchanged');
assert.equal(process.versions.electron, '43.8.6');
const main0514 = join(__dirname, '../../src/main');
const { registerTerminal, unregisterTerminal, browserCommand } = require(join(main0514, 'browser-grants.js'));
const { webUrl } = require(join(main0514, 'browser-address.js'));

const origin = 'https://duty.invalid';
const directory = mkdtempSync(join(tmpdir(), 'duty-isolation-'));
const requests = [];
const tlsHosts = [];
const watchdog = setTimeout(() => {
  console.error('TIMEOUT: Dyżur isolated Electron session');
  rmSync(directory, { recursive: true, force: true });
  app.exit(1);
}, 45000);
const reports = [];
const bounds = { x: 0, y: 0, width: 640, height: 480 };
const controls = '<form method="post" action="/login"><input name="user" autofocus><input type="password" name="pass"><button>Sign in</button></form>';
const probes = `<link rel="preconnect" href="https://outside.invalid"><img src="/image" onload="fetch('/image-loaded')">
  <script>
  const checks = [
    ['bridge', typeof require === 'undefined' && typeof process === 'undefined' && !window.workspaceToolsApi && !window.appApi && !window.terminalApi && !window.clipboardApi],
    ['popup', window.open('/popup') === null],
    ['rtc', (() => { try { new RTCPeerConnection().close(); return false; } catch { return true; } })()],
    ['webauthn', !document.featurePolicy.allowsFeature('publickey-credentials-get')
      && !document.featurePolicy.allowsFeature('publickey-credentials-create')]
  ];
  Promise.all([
    Notification.requestPermission().then(value => checks.push(['permission', value === 'denied'])),
    fetch('https://outside.invalid/resource').then(() => checks.push(['external', false]), () => checks.push(['external', true])),
    fetch('/asset-redirect').then(() => checks.push(['redirect', false]), () => checks.push(['redirect', true])),
    navigator.serviceWorker.register('/worker').then(() => checks.push(['worker', false]), () => checks.push(['worker', true]))
  ]).then(() => fetch('/probes', {method: 'POST', body: JSON.stringify(Object.fromEntries(checks))}));
  </script>`;

app.setPath('userData', join(directory, 'profile'));
app.on('window-all-closed', () => {});

function fixture(req, res) {
  const body = [];
  req.on('data', chunk => body.push(chunk));
  req.on('end', () => {
    const data = Buffer.concat(body).toString();
    requests.push({ path: req.url, host: req.headers.host, cookie: req.headers.cookie, data });
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (req.url === '/login' && req.method === 'POST' && data === 'user=fixture-user&pass=fixture-pass') {
      res.writeHead(303, { location: '/account', 'set-cookie': 'login=fixture; Path=/; Secure; HttpOnly; SameSite=Strict' }).end();
    } else if (req.url === '/logout') {
      res.writeHead(303, { location: '/', 'set-cookie': 'login=; Path=/; Secure; HttpOnly; Max-Age=0' }).end();
    } else if (req.url === '/account' && req.headers.cookie === 'login=fixture') {
      res.end(`<title>Account</title><a href="/logout" autofocus>Sign out</a>
        <script>localStorage.setItem('test', 'fixture-value');
        addEventListener('beforeunload', event => {event.preventDefault(); event.returnValue = '';});</script>${probes}`);
    } else if (req.url === '/asset-redirect' || req.url === '/main-redirect') {
      res.writeHead(302, { location: 'https://outside.invalid/bounced' }).end();
    } else if (req.url === '/navigation') {
      res.end('<title>Navigation</title><a autofocus href="https://outside.invalid/link">Outside</a>');
    } else if (req.url === '/download') {
      res.writeHead(200, { 'content-disposition': 'attachment; filename="fixture.txt"' }).end('fixture');
    } else if (req.url === '/') {
      res.end(`<title>Sign in</title>${controls}
        <script>fetch('/storage-state', {method: 'POST', body: localStorage.getItem('test') || 'empty'});</script>`);
    } else if (req.url === '/image') {
      res.setHeader('content-type', 'image/gif');
      res.end(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'));
    } else {
      res.end();
    }
  });
}

async function until(predicate, message) {
  for (let attempt = 0; attempt < 160; attempt++) {
    if (await predicate()) return;
    await delay(25);
  }
  assert.fail(message);
}

// Renderer actions here only target the HTTPS fixture mapped to this process's loopback server.
async function signIn(contents) {
  await contents.executeJavaScript(`(() => {
    const form = document.forms[0];
    form.elements.user.value = 'fixture-user';
    form.elements.pass.value = 'fixture-pass';
    form.requestSubmit();
  })()`);
  await until(() => contents.getTitle() === 'Account', 'synthetic credentials should reach the form');
}

async function run(server, fingerprint) {
  const port = server.address().port;
  app.commandLine.appendSwitch('host-resolver-rules', `MAP duty.invalid:443 127.0.0.1:${port}, MAP outside.invalid:443 127.0.0.1:${port}, MAP * ~NOTFOUND`);
  await app.whenReady();
  const window = new BrowserWindow({ ...bounds, show: false });
  const browserOpenRequests = [];
  const token = registerTerminal(window.webContents.id, url => browserOpenRequests.push(url));
  const report = metadata => reports.push(metadata);
  const duty = createDutyManager(window, report);
  const first = 'workspace-a';
  const second = 'workspace-b';
  try {
    assert.deepEqual(window.contentView.children, []);
    assert.deepEqual(Object.keys(duty).sort(), ['close', 'closeAll', 'hide', 'show', 'status']);
    const enabled = app.commandLine.getSwitchValue('enable-features');
    app.commandLine.removeSwitch('enable-features');
    await assert.rejects(duty.show(first, bounds), /blokadą połączeń/);
    app.commandLine.appendSwitch('enable-features', enabled);
    await duty.show(first, bounds);
    await until(async () => {
      const state = await duty.status(first);
      return state.error && !state.loading;
    }, 'untrusted TLS certificate must fail');
    assert.deepEqual(requests, []);
    await duty.close(first);

    // Trust only this process's synthetic certificate and loopback-mapped origin, after testing default TLS rejection.
    app.on('certificate-error', (event, _contents, url, _error, cert, callback) => {
      if (new URL(url).origin !== origin || new X509Certificate(cert.data).fingerprint256 !== fingerprint) return;
      event.preventDefault();
      callback(true);
    });
    await duty.show(first, bounds);
    const [view] = window.contentView.children;
    const contents = view.webContents;
    const profile = contents.session;
    assert.equal(profile.storagePath, null);
    assert.equal(profile.isPersistent(), false);
    const preferences = contents.getLastWebPreferences();
    assert.equal(preferences.preload, undefined);
    assert.equal(contents.listenerCount('before-input-event'), 0);
    assert.deepEqual(profile.getPreloadScripts(), []);
    for (const property of ['sandbox', 'contextIsolation', 'webSecurity']) assert.equal(preferences[property], true, property);
    for (const property of ['nodeIntegration', 'webviewTag']) assert.equal(preferences[property], false, property);
    await until(() => contents.getTitle() === 'Sign in' && !contents.isLoading(), 'login page');
    for (const command of [['read'], ['type', 'fixture-value'], ['screenshot']]) {
      await assert.rejects(browserCommand(token, command), /Brak widocznej karty/);
    }
    await signIn(contents);
    await until(() => requests.some(request => request.path === '/probes') && requests.some(request => request.path === '/image-loaded'), 'fixture policy probes');
    const results = JSON.parse(requests.find(request => request.path === '/probes').data);
    assert.deepEqual(results, { bridge: true, popup: true, rtc: true, webauthn: true, permission: true, external: true, redirect: true, worker: true });
    const dutyUrl = webUrl(`${origin}/`);
    assert.deepEqual(await browserCommand(token, ['open', dutyUrl]), { requested: dutyUrl });
    assert.deepEqual(browserOpenRequests, [dutyUrl]);
    assert.equal(contents.getURL(), `${origin}/account`);
    for (const command of [['read'], ['type', 'fixture-value'], ['screenshot']]) {
      await assert.rejects(browserCommand(token, command), /Brak widocznej karty/);
    }
    await duty.hide();
    assert.equal((await duty.status(first)).visible, false);
    assert.deepEqual(window.contentView.children, []);
    assert.equal(contents.isDestroyed(), false);
    await duty.show(first, bounds);
    assert.equal(window.contentView.children[0], view);
    assert.equal(contents.getTitle(), 'Account');
    assert.equal((await profile.cookies.get({ name: 'login' })).length, 1);

    const beforeSwitch = requests.length;
    await duty.show(second, bounds);
    const other = window.contentView.children[0].webContents;
    assert.notEqual(other.session, profile);
    assert.equal((await duty.status(first)).visible, false);
    assert.equal((await duty.status(second)).visible, true);
    await until(() => other.getTitle() === 'Sign in' && requests.slice(beforeSwitch)
      .some(request => request.path === '/storage-state' && request.data === 'empty'), 'workspace B starts fresh');
    assert.deepEqual(await other.session.cookies.get({}), []);
    await signIn(other);
    await duty.show(first, bounds);
    assert.equal(window.contentView.children[0], view);
    assert.equal(contents.getTitle(), 'Account');

    await contents.executeJavaScript("document.querySelector('a').click()");
    await until(() => contents.getTitle() === 'Sign in' && !contents.isLoading(), 'logout page');
    assert.deepEqual(await profile.cookies.get({ name: 'login' }), []);
    assert.equal((await other.session.cookies.get({ name: 'login' })).length, 1);
    assert.equal(requests.filter(request => request.path === '/login').length, 2);
    await signIn(contents);
    assert.equal(requests.filter(request => request.path === '/login').length, 3);
    await contents.loadURL(`${origin}/navigation`);
    await contents.executeJavaScript("document.querySelector('a').click()");
    await delay(200);
    assert.equal(requests.some(request => request.host !== 'duty.invalid'), false);
    await until(() => !contents.isLoading(), 'blocked navigation settles');
    await assert.rejects(contents.loadURL(`${origin}/main-redirect`), /ERR_ABORTED|ERR_BLOCKED_BY_CLIENT|ERR_NETWORK_ACCESS_REVOKED|ERR_FAILED/);
    await assert.rejects(contents.loadURL(`${origin}/download`), /ERR_ABORTED|ERR_BLOCKED_BY_CLIENT/);
    assert.equal(requests.some(request => request.path === '/popup' || request.host !== 'duty.invalid'), false);

    await contents.loadURL(`${origin}/account`);
    assert.equal(await contents.executeJavaScript("localStorage.getItem('test')"), 'fixture-value');
    let downloadStarted = false;
    profile.once('will-download', () => { downloadStarted = true; });
    await contents.executeJavaScript(`(() => {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob(['fixture']));
      link.download = 'fixture.txt';
      link.click();
    })()`);
    await delay(150);
    assert.equal(downloadStarted, false);
    assert.ok(tlsHosts.length > 0 && tlsHosts.every(host => host === 'duty.invalid'));
    await Promise.all([duty.close(first), duty.close(first)]);
    assert.equal(contents.isDestroyed(), true);
    assert.deepEqual(window.contentView.children, []);
    assert.deepEqual(await profile.cookies.get({}), []);
    await assert.rejects(profile.fetch(`${origin}/`), /ERR_BLOCKED_BY_CLIENT/);

    const beforeReopen = requests.length;
    await duty.show(first, bounds);
    const next = window.contentView.children[0].webContents;
    assert.notEqual(next.session, profile);
    await until(() => next.getTitle() === 'Sign in' && requests.slice(beforeReopen)
      .some(request => request.path === '/storage-state' && request.data === 'empty'), 'fresh login page');
    assert.deepEqual(await next.session.cookies.get({}), []);

    const failed = other.session;
    const clearData = failed.clearData;
    failed.clearData = () => { throw new Error('injected cleanup failure'); };
    await assert.rejects(duty.close(second), /wyczyścić sesji/);
    assert.equal(other.isDestroyed(), true);
    assert.deepEqual(await duty.status(second), { visible: false, loading: false, error: false });
    await assert.rejects(failed.fetch(`${origin}/`), /ERR_BLOCKED_BY_CLIENT/);
    assert.equal((await duty.status(first)).visible, true);
    failed.clearData = clearData;
    await duty.show(second, bounds);
    const retry = window.contentView.children[0].webContents;
    assert.notEqual(retry.session, failed);
    await until(() => retry.getTitle() === 'Sign in' && !retry.isLoading(), 'retry after cleanup failure');
    assert.deepEqual(await retry.session.cookies.get({}), []);
    await duty.closeAll();
    assert.equal(next.isDestroyed(), true);
    assert.equal(retry.isDestroyed(), true);
    assert.deepEqual(window.contentView.children, []);
    assert.ok(reports.some(value => value.loading) && reports.some(value => value.visible) && reports.some(value => value.error));
    for (const metadata of reports) {
      assert.deepEqual(Object.keys(metadata).sort(), ['error', 'id', 'loading', 'visible']);
      assert.ok([first, second].includes(metadata.id));
      assert.ok(['error', 'loading', 'visible'].every(key => typeof metadata[key] === 'boolean'));
    }
  } finally {
    unregisterTerminal(token);
    await duty.closeAll();
    window.destroy();
  }
}

async function main() {
  const keyPath = join(directory, 'fixture.key');
  const certPath = join(directory, 'fixture.pem');
  execFileSync('openssl', ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-x509', '-days', '1',
    '-subj', '/CN=duty.invalid', '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
  const cert = readFileSync(certPath);
  const key = readFileSync(keyPath);
  const context = createSecureContext({ key, cert });
  const server = createServer({ key, cert, SNICallback(host, callback) {
    tlsHosts.push(host);
    callback(null, context);
  } }, fixture);
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  try {
    await run(server, new X509Certificate(cert).fingerprint256);
    console.log('PASS: Dyżur isolated Electron session');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

main().finally(() => clearTimeout(watchdog)).then(() => {
  rmSync(directory, { recursive: true, force: true });
  app.exit(0);
}, error => {
  console.error(error);
  rmSync(directory, { recursive: true, force: true });
  app.exit(1);
});
