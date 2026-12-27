'use strict';

const { randomUUID } = require('node:crypto');
const http = require('node:http');
const tls = require('node:tls');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { privateHttpsUrl } = require('./browser-tls-warning');

const socketLimit = 12;
const csp = "frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; connect-src 'self'; form-action 'self'; base-uri 'self'";
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const blockedDestinations = new Set(['iframe', 'frame', 'object', 'embed', 'worker', 'sharedworker', 'serviceworker']);
const hopHeaders = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

function removeHopHeaders(headers) {
  for (const name of (headers.get('connection') || '').split(',')) {
    if (/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(name.trim())) headers.delete(name.trim());
  }
  for (const name of hopHeaders) headers.delete(name);
}

class PinnedBrowserTransport {
  constructor(sessions, warning, onPinChanged) {
    this.target = privateHttpsUrl(warning.url);
    if (!this.target || !/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(warning.fingerprint)) {
      throw Error('Nieprawidłowy adres lub odcisk certyfikatu.');
    }
    this.fingerprint = warning.fingerprint;
    this.onPinChanged = onPinChanged;
    this.sockets = new Set();
    this.requestDeadlineMs = 30_000;
    this.active = true;
    this.session = sessions.fromPartition('edex-tls-' + randomUUID(), { cache: false });
  }

  allows(value) {
    return this.active && privateHttpsUrl(value)?.origin === this.target.origin;
  }

  async configure() {
    const profile = this.session;
    await profile.setProxy({ mode: 'fixed_servers', proxyRules: '127.0.0.1:1', proxyBypassRules: '<-loopback>' });
    profile.setPermissionCheckHandler(() => false);
    profile.setPermissionRequestHandler((_contents, _permission, done) => done(false));
    profile.setDevicePermissionHandler(() => false);
    profile.setDisplayMediaRequestHandler((_request, done) => done({}));
    profile.on('will-download', event => event.preventDefault());
    profile.webRequest.onBeforeRequest((details, done) => {
      done({ cancel: !this.allows(details.url) || details.resourceType === 'subFrame' });
    });
    profile.protocol.handle('https', request => this.handle(request));
  }

  async handle(request) {
    const initiator = request.initiatorOrigin;
    const destination = request.destination || request.headers.get('sec-fetch-dest');
    if (!this.allows(request.url) || !methods.has(request.method) ||
        (initiator !== undefined && initiator !== this.target.origin) ||
        blockedDestinations.has(destination) || request.signal.aborted ||
        this.sockets.size >= socketLimit) return Response.error();
    try {
      return await this.forward(request);
    } catch {
      return Response.error();
    }
  }

  forward(request) {
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    removeHopHeaders(headers);
    // Electron does not expose Chromium's cookie handling or credentials mode here.
    headers.delete('cookie');
    headers.delete('content-length');
    headers.delete('expect');
    headers.set('host', this.target.host);
    headers.set('connection', 'close');
    headers.set('accept-encoding', 'identity');

    return new Promise((resolve, reject) => {
      const socket = tls.connect({
        host: this.target.hostname,
        port: Number(this.target.port || 443),
        // The only trust decision for this local connection is made below, before HTTP.
        rejectUnauthorized: false
      });
      this.sockets.add(socket);
      const abort = () => socket.destroy(Error('Żądanie przerwane.'));
      request.signal.addEventListener('abort', abort, { once: true });
      const deadline = setTimeout(() => socket.destroy(Error('Upłynął limit czasu żądania.')), this.requestDeadlineMs);
      deadline.unref();
      socket.once('error', reject);
      socket.once('close', () => {
        clearTimeout(deadline);
        this.sockets.delete(socket);
        request.signal.removeEventListener('abort', abort);
        reject(Error('Połączenie zamknięte.'));
      });
      socket.once('secureConnect', () => {
        if (!this.active) return abort();
        if (socket.isSessionReused() || socket.getPeerCertificate().fingerprint256 !== this.fingerprint) {
          this.stop();
          this.onPinChanged?.();
          return;
        }

        try {
          socket.disableRenegotiation();
          this.sendHttp(socket, request, url, headers, resolve);
        } catch (error) {
          socket.destroy(error);
        }
      });
    });
  }

  sendHttp(socket, request, url, headers, resolve) {
    // Give HTTP this proven socket. No default connection, retry, or session cache.
    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = () => socket;
    socket.once('close', () => agent.destroy());
    const outgoing = http.request({
      hostname: this.target.hostname, port: this.target.port || 443,
      path: url.pathname + url.search, method: request.method,
      headers: Object.fromEntries(headers), agent
    }, incoming => {
      try {
        resolve(this.response(request, incoming));
      } catch (error) {
        socket.destroy(error);
      }
    });
    outgoing.once('error', error => socket.destroy(error));
    if (request.body) pipeline(Readable.fromWeb(request.body), outgoing).catch(error => socket.destroy(error));
    else outgoing.end();
  }

  response(request, incoming) {
    const headers = new Headers();
    for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
      headers.append(incoming.rawHeaders[index], incoming.rawHeaders[index + 1]);
    }
    const deviceCsp = headers.get('content-security-policy');
    removeHopHeaders(headers);
    headers.delete('set-cookie');
    headers.delete('alt-svc');
    if (deviceCsp !== null) headers.set('content-security-policy', deviceCsp);
    const status = incoming.statusCode;
    if ([301, 302, 303, 307, 308].includes(status) && headers.has('location')) {
      const target = new URL(headers.get('location'), request.url);
      if (!this.allows(target.href) || !['GET', 'HEAD'].includes(request.method)) {
        throw Error('Przekierowanie niedozwolone w tej karcie.');
      }
      headers.set('location', target.href);
    }
    // Multiple CSP policies are enforced together by Chromium.
    headers.append('content-security-policy', csp);
    headers.set('cache-control', 'no-store');
    headers.set('x-dns-prefetch-control', 'off');
    const empty = request.method === 'HEAD' || [204, 205, 304].includes(status);
    if (empty) incoming.resume();
    return new Response(empty ? null : Readable.toWeb(incoming), { status, headers });
  }

  stop() {
    this.active = false;
    for (const socket of this.sockets) socket.destroy();
  }

  dispose() {
    this.stop();
    this.onPinChanged = null;
    void this.session.closeAllConnections()
      .then(() => this.session.clearStorageData())
      .catch(() => {});
  }
}

module.exports = { PinnedBrowserTransport };
