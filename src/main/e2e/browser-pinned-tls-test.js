'use strict';

const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const net = require('node:net');
const { TLSSocket } = require('node:tls');
const { session, WebContentsView } = require('electron');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

// Bind only the dedicated local fixture IP. Never probe an external endpoint.
const { PinnedBrowserTransport } = require('../browser-pinned-tls');
const { browserCommand, registerTerminal, unregisterTerminal } = require('../browser-grants');
const host = '192.168.77.1';

async function runPinnedTlsTest({ browser, waitBrowser, address, choose, click, wait, js, el, terminalLink }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'edex-tls-fixture-'));
  function certificate(name) {
    const key = path.join(directory, name + '.key');
    const cert = path.join(directory, name + '.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-keyout', key, '-out', cert, '-subj', '/CN=' + name, '-addext', 'subjectAltName=IP:' + host],
    { stdio: 'ignore' });
    return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
  }
  async function listen(server) {
    server.listen(0, host);
    await once(server, 'listening');
    return 'https://' + host + ':' + server.address().port;
  }
  const original = certificate('mock-device');
  const rotated = certificate('mock-rotated');
  const requests = [];
  const resumed = [];
  let outside = 0;
  let foreignOrigin;
  let slow;
  let externalTcp = 0;
  let externalUdp = 0;
  let streaming = 0;
  let peakStreaming = 0;
  let httpBeforeRenegotiationDisabled = 0;
  const protectedPorts = new Set();
  const disableRenegotiation = TLSSocket.prototype.disableRenegotiation;
  const tcp = net.createServer(socket => { externalTcp++; socket.destroy(); });
  const udp = dgram.createSocket('udp4');
  udp.on('message', () => { externalUdp++; });
  const foreign = https.createServer(original, (_req, res) => { outside++; res.end('unexpected'); });
  const device = https.createServer(original, (req, res) => {
    if (!protectedPorts.has(req.socket.remotePort)) httpBeforeRenegotiationDisabled++;
    requests.push(req.method + ' ' + req.url);
    if (req.url === '/slow') {
      res.writeHead(200).write('partial');
      slow = once(req.socket, 'close');
    } else if (req.url.startsWith('/stream?')) {
      streaming++;
      peakStreaming = Math.max(peakStreaming, streaming);
      res.writeHead(200).write('partial');
      const ticker = setInterval(() => res.write('more'), 25);
      res.once('close', () => {
        clearInterval(ticker);
        streaming--;
      });
    } else if (req.url === '/submit') {
      const parts = [];
      req.on('data', chunk => parts.push(chunk));
      req.on('end', () => res.end(Buffer.concat(parts)));
    } else if (req.url === '/resource.js') {
      res.setHeader('content-type', 'text/javascript');
      res.end('globalThis.fixtureScript = true;');
    } else if (req.url === '/cookie') {
      res.end(req.headers.cookie || '');
    } else if (req.url === '/redirect-post') {
      res.writeHead(307, { location: '/replayed' }).end();
    } else if (req.url === '/redirect') {
      res.writeHead(302, { location: foreignOrigin }).end();
    } else {
      res.setHeader('content-type', 'text/html');
      res.setHeader('set-cookie', 'fixture=isolated; Secure; HttpOnly; Path=/');
      res.setHeader('content-security-policy', "script-src 'self'; img-src 'none'");
      res.end(`<!doctype html><title>QA TLS</title><script src="/resource.js"></script>
        <script>globalThis.cspWeakened = true;</script><iframe src="/frame"></iframe>
        <iframe src="${foreignOrigin}/frame"></iframe>`);
    }
  });
  device.on('secureConnection', socket => resumed.push(socket.isSessionReused()));
  TLSSocket.prototype.disableRenegotiation = function () {
    disableRenegotiation.call(this);
    const port = this.localPort;
    protectedPorts.add(port);
    this.once('close', () => protectedPorts.delete(port));
  };
  try {
    foreignOrigin = await listen(foreign);
    tcp.listen(0, host);
    await once(tcp, 'listening');
    udp.bind(0, host);
    await once(udp, 'listening');
    const origin = await listen(device);
    const target = origin + '/device';
    await choose('Browser');
    await wait('!' + el('Browser') + '.hidden', 'otwarta przeglądarka');
    await waitBrowser();
    async function prompt() {
      const ordinary = browser().contents;
      const failure = once(ordinary, 'did-fail-load');
      await address(target);
      const [, code] = await failure;
      assert([-200, -202].includes(code), 'Oryginalna nawigacja ma odrzucić TLS: ' + code);
      await wait('!' + el('BrowserTlsAllow') + '.hidden', 'szczegóły certyfikatu');
      assert.match(await js(el('BrowserStatusText') + '.textContent'), /Odcisk SHA-256.*ciasteczka są blokowane/);
    }
    const otherId = await js("window.tabsApi.library.add('Drugi fixture TLS', false).id");
    const workspaceIds = ['default', otherId];
    const selectWorkspace = id => js('workspaceToolsApi.select(...' + JSON.stringify([id, workspaceIds]) + ')');
    const originalSession = browser().session;
    await prompt();
    assert.equal(requests.length, 0);
    async function checkStaleConsent(changeContext) {
      const current = browser().contents;
      const configure = PinnedBrowserTransport.prototype.configure;
      const started = Promise.withResolvers();
      const resume = Promise.withResolvers();
      const consentId = browser().page.tlsWarning.consentId;
      PinnedBrowserTransport.prototype.configure = async function () {
        started.resolve();
        await resume.promise;
        return configure.call(this);
      };
      try {
        const approval = js(`workspaceToolsApi.controlBrowser('default', 'tls-allow', ${JSON.stringify(consentId)})`);
        await started.promise;
        try {
          await changeContext();
        } finally {
          resume.resolve();
          await approval;
        }
        assert.equal(browser().contents, current, 'Zmiana kontekstu A→B→A unieważnia oczekującą zgodę');
        assert.equal(requests.length, 0);
      } finally {
        PinnedBrowserTransport.prototype.configure = configure;
      }
    }
    await checkStaleConsent(async () => {
      browser().navigate('tab-new');
      browser().navigate('tab-select', 0);
      browser().navigate('tab-close', 1);
    });
    await checkStaleConsent(async () => {
      await selectWorkspace(otherId);
      await selectWorkspace('default');
    });
    console.log('PASS TLS QA: card and workspace A→B→A invalidate pending consent');
    async function approve() {
      await click('BrowserTlsAllow');
      await wait('!' + el('BrowserTlsRevoke') + '.hidden && ' + el('Address') + '.value === ' + JSON.stringify(target), 'izolowana karta');
      const pinned = browser().contents;
      assert(await waitForPage(pinned, 'globalThis.fixtureScript === true'));
      return pinned;
    }
    const pinned = await approve();
    assert.equal(await pinned.executeJavaScript('Boolean(globalThis.cspWeakened)'), false);
    assert.equal(await js(el('Credentials') + '.hidden && ' + el('BrowserGrant') + '.hidden && ' + el('Capture') + '.disabled'), true);
    assert.equal(await js(el('Addons') + '.hidden'), true);
    assert.deepEqual(pinned.session.extensions.getAllExtensions(), []);
    for (const [method, ...args] of [
      ['listBrowserAddons'], ['installBrowserAddon'], ['setBrowserAddonEnabled', 'fixture', true],
      ['openBrowserAddonPopup', 'fixture']
    ]) {
      const call = 'workspaceToolsApi.' + method + '(...' + JSON.stringify(['default', ...args]) + ')';
      await assert.rejects(js(call), /aktywnego projektu/);
    }
    const hud = browser().window.webContents;
    const token = registerTerminal(hud.id, url => terminalLink(hud, url));
    try {
      await assert.rejects(browserCommand(token, ['read']), /Brak widocznej karty/);
      await assert.rejects(browserCommand(token, ['open', origin + '/cli']), /tymczasowej karcie TLS/);
      assert(!requests.includes('GET /cli'));
    } finally { unregisterTerminal(token); }
    void pinned.executeJavaScript("location.href = '/transient-only'").catch(() => {});
    assert(await waitForPage(pinned, "location.pathname === '/transient-only' && globalThis.fixtureScript === true"));
    assert.equal(await js('Object.keys(localStorage).filter(key => key.startsWith("browser-tabs-")).some(key => localStorage.getItem(key).includes("/transient-only"))'), false);
    assert.equal(await pinned.executeJavaScript("fetch('/submit',{method:'POST',body:'once'}).then(r=>r.text())"), 'once');
    assert.equal(requests.filter(value => value === 'POST /submit').length, 1);
    assert.equal(await pinned.executeJavaScript("fetch('/redirect-post',{method:'POST',body:'once'}).then(()=>true,()=>false)"), false);
    assert.equal(requests.filter(value => value === 'POST /redirect-post').length, 1);
    assert(!requests.includes('POST /replayed'));
    assert.equal(await pinned.executeJavaScript(
      'fetch(' + JSON.stringify(foreignOrigin + '/port') + ').then(()=>true,()=>false)'
    ), false);
    assert.equal(await pinned.executeJavaScript("fetch('/cookie').then(r=>r.text())"), '');
    assert.equal((await browser().session.cookies.get({ url: target })).length, 0);
    assert.equal(await pinned.executeJavaScript("fetch('/redirect').then(()=>true,()=>false)"), false);
    assert.equal(await pinned.executeJavaScript("navigator.serviceWorker.register('/worker.js').then(()=>true,()=>false)"), false);
    assert.equal(await pinned.executeJavaScript("window.open('/popup') === null"), true);
    assert(!requests.some(value => /\/(?:frame|worker\.js|popup)$/.test(value)));
    assert.equal(outside, 0);
    const external = host + ':' + tcp.address().port;
    assert.equal(await pinned.executeJavaScript(`
      fetch('http://${external}/').then(() => true, () => false)
    `), false);
    await pinned.executeJavaScript(`(() => {
      const ws = new WebSocket('wss://${external}/socket');
      ws.onerror = () => ws.close();
      globalThis.qaPeer = new RTCPeerConnection({ iceServers: [
        { urls: 'stun:${host}:${udp.address().port}' },
        { urls: 'turn:${external}?transport=tcp', username: 'mock', credential: 'mock' }
      ] });
      qaPeer.createDataChannel('fixture');
      return qaPeer.createOffer().then(offer => qaPeer.setLocalDescription(offer));
    })()`);
    const transport = browser().page.transport;
    transport.requestDeadlineMs = 1800;
    const streamingResult = await pinned.executeJavaScript(`Promise.all(Array.from({ length: 16 }, (_, index) =>
      fetch('/stream?' + index, { method: 'POST', body: 'once' })
        .then(async response => {
          try { await response.text(); return 'finished'; } catch { return 'deadline'; }
        }, () => 'limit')
    ))`);
    for (let attempt = 0; transport.sockets.size && attempt < 100; attempt++) await delay(20);
    assert.equal(transport.sockets.size, 0);
    assert.equal(streaming, 0);
    assert.equal(peakStreaming, 12);
    assert.equal(streamingResult.filter(result => result === 'deadline').length, 12);
    assert.equal(streamingResult.filter(result => result === 'limit').length, 4);
    const sent = requests.filter(value => value.startsWith('POST /stream?'));
    assert.equal(sent.length, 12);
    assert.equal(new Set(sent).size, sent.length);
    assert.equal(await pinned.executeJavaScript("fetch('/submit',{method:'POST',body:'after'}).then(r=>r.text())"), 'after');
    assert.equal(externalTcp, 0);
    assert.equal(externalUdp, 0);
    console.log('PASS TLS QA: 12 sockets, continuous POST deadline, no replay, sockets released, no HTTP/WebSocket/TURN/STUN outside');
    assert.equal(httpBeforeRenegotiationDisabled, 0);
    console.log('PASS TLS QA: renegotiation disabled before every HTTP request');
    await selectWorkspace(otherId);
    await js('workspaceToolsApi.openBrowser(' + JSON.stringify(otherId) + ')');
    const separate = browser(otherId);
    assert.notEqual(separate.session, originalSession);
    assert.notEqual(separate.session, pinned.session);
    assert.notEqual(separate.profileId, browser().profileId);
    await assert.rejects(separate.contents.loadURL(target), error => [-200, -202].includes(error.errno));
    const openBotSession = session.fromPartition('persist:desktop-next-openbot');
    assert.notEqual(openBotSession, originalSession);
    assert.notEqual(openBotSession, separate.session);
    assert.notEqual(openBotSession, pinned.session);
    const openBotFixture = new WebContentsView({ webPreferences: { session: openBotSession, sandbox: true } });
    try {
      await assert.rejects(openBotFixture.webContents.loadURL(target), error => [-200, -202].includes(error.errno));
    } finally {
      openBotFixture.webContents.close({ waitForBeforeUnload: false });
    }
    await selectWorkspace('default');
    assert.equal(browser().contents, pinned);
    console.log('PASS TLS QA: second registered workspace and OpenBot use distinct partitions and reject the certificate');

    browser().navigate('tab-new');
    const other = browser().contents;
    await assert.rejects(other.loadURL(target), error => [-200, -202].includes(error.errno));
    browser().navigate('tab-select', 1);
    assert.equal(browser().contents, pinned);
    await pinned.executeJavaScript("fetch('/slow').then(()=>true)");
    const destroyed = once(pinned, 'destroyed');
    await click('BrowserTlsRevoke');
    await Promise.all([destroyed, slow]);
    assert(!browser().isolatedTls);
    console.log('PASS TLS QA: consent, no cookies, POST once, CSP, frames, workers, popup, redirect, second tab, active socket revoked');

    browser().navigate('tab-select', 0);
    await prompt();
    const next = await approve();
    const nextClosed = once(next, 'destroyed');
    const tickets = device.getTicketKeys();
    device.setSecureContext(rotated);
    device.setTicketKeys(tickets);
    void next.executeJavaScript("void fetch('/after-rotation').catch(()=>{})").catch(() => {});
    await nextClosed;
    assert(!requests.includes('GET /after-rotation'));
    assert(resumed.length > 0 && resumed.every(value => !value));
    assert(!browser().isolatedTls);
    console.log('PASS TLS QA: rotated leaf with unchanged tickets closes the card before any HTTP');
  } finally {
    TLSSocket.prototype.disableRenegotiation = disableRenegotiation;
    device.closeAllConnections();
    device.close();
    foreign.closeAllConnections();
    foreign.close();
    if (tcp.listening) tcp.close();
    try { udp.close(); } catch { /* The fixture never bound the socket. */ }
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function waitForPage(contents, condition) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await contents.executeJavaScript(condition)) return true;
    await delay(30);
  }
  return false;
}

module.exports = { runPinnedTlsTest };
