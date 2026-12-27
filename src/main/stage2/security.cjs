'use strict';

const { randomUUID } = require('node:crypto');
const { app, session, WebContentsView } = require('electron');

const { dutyFeaturesEnabled } = require('./connection-features.cjs');
const { completePhase } = require('./shutdown.cjs');
const build = require('./build-mode.cjs');
const origin = 'https://duty.invalid';
const noExternalConnections = "connect-src 'self'; form-action 'self'; frame-src 'self'; object-src 'none'; worker-src 'none'; sandbox allow-same-origin allow-scripts allow-forms";
const blockedWebCredentials = ['publickey-credentials-get', 'publickey-credentials-create', 'identity-credentials-get', 'otp-credentials'];

function isDutyUrl(value) {
  const url = typeof value === 'string' && URL.parse(value);
  return Boolean(url && url.protocol === 'https:' && url.origin === origin && !url.username && !url.password);
}

function blockRequests(_details, callback) {
  callback({ cancel: true });
}

function configureSession(profile) {
  profile.setPermissionCheckHandler(() => false);
  profile.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  profile.setDevicePermissionHandler(() => false);
  profile.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  profile.setBluetoothPairingHandler((_details, callback) => callback({ confirmed: false }));
  for (const name of ['select-hid-device', 'select-serial-port', 'select-usb-device']) {
    profile.on(name, (event, _details, callback) => {
      event.preventDefault();
      callback();
    });
  }
  profile.on('will-download', (_event, item) => item.cancel());
  profile.webRequest.onBeforeRequest(({ url }, callback) => callback({ cancel: !isDutyUrl(url) }));
  profile.webRequest.onHeadersReceived(({ responseHeaders = {} }, callback) => {
    const headers = {};
    const permissions = [];
    for (const [name, values] of Object.entries(responseHeaders)) {
      const lower = name.toLowerCase();
      if (lower === 'content-disposition' && values.some(value => !/^\s*inline(?:\s*;|\s*$)/i.test(value))) {
        return callback({ cancel: true });
      }
      if (lower === 'alt-svc' || lower === 'x-dns-prefetch-control' || lower === 'connection-allowlist' || lower === 'connection-allowlist-report-only') continue;
      if (lower === 'permissions-policy') {
        const directives = values.flatMap(value => value.split(','));
        permissions.push(...directives.filter(directive => !blockedWebCredentials.includes(directive.split('=')[0].trim())));
        continue;
      }
      if (lower === 'content-security-policy') {
        headers['Content-Security-Policy'] = [...(headers['Content-Security-Policy'] ?? []), ...values];
      } else {
        headers[name] = values;
      }
    }
    headers['Content-Security-Policy'] = [...(headers['Content-Security-Policy'] ?? []), noExternalConnections];
    headers['Connection-Allowlist'] = ['(response-origin);redirects=allow;webrtc=block'];
    headers['Permissions-Policy'] = [[...permissions, ...blockedWebCredentials.map(feature => `${feature}=()`)].join(', ')];
    headers['X-DNS-Prefetch-Control'] = ['off'];
    callback({ responseHeaders: headers });
  });
}

function configureContents(contents) {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  const block = event => event.preventDefault();
  const denyOutsideOrigin = (event, legacyUrl) => {
    if (!isDutyUrl(event.url ?? legacyUrl)) event.preventDefault();
  };
  contents.on('will-attach-webview', block);
  contents.on('will-navigate', denyOutsideOrigin);
  contents.on('will-frame-navigate', denyOutsideOrigin);
  contents.on('will-redirect', denyOutsideOrigin);
  contents.on('login', (event, _response, _info, callback) => {
    event.preventDefault();
    callback();
  });
  contents.on('select-client-certificate', (event, _url, _certificates, callback) => {
    event.preventDefault();
    callback();
  });
  contents.on('select-bluetooth-device', (event, _devices, callback) => {
    event.preventDefault();
    callback('');
  });
}

function createDuty(window, publish) {
  let profile;
  let view;
  let visible = false;
  let loading = false;
  let error = false;
  let closed = false;

  const status = () => ({ visible, loading, error });

  function show(bounds) {
    if (closed || window.isDestroyed()) throw new Error('Karta Dyżuru jest zamknięta.');
    const firstShow = !view;
    if (firstShow) {
      for (const flag of ['remote-debugging-port', 'remote-debugging-pipe', 'ignore-certificate-errors', 'ignore-certificate-errors-spki-list', 'allow-insecure-localhost']) {
        if (app.commandLine.hasSwitch(flag)) throw new Error('Dyżur wymaga standardowej konfiguracji Electron.');
      }
      if (!dutyFeaturesEnabled(app.commandLine)) {
        throw new Error('Dyżur wymaga uruchomienia Chromium z blokadą połączeń poza dozwolonym originem.');
      }
      profile = session.fromPartition(`duty-${randomUUID()}`, { cache: false });
      configureSession(profile);
      view = new WebContentsView({ webPreferences: {
        session: profile,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        devTools: false,
        webviewTag: false,
        navigateOnDragDrop: false,
        spellcheck: false,
        disableDialogs: true
      } });
      const contents = view.webContents;
      configureContents(contents);
      contents.on('did-start-loading', () => {
        if (closed) return;
        loading = true;
        error = false;
        publish();
      });
      contents.on('did-stop-loading', () => {
        if (closed) return;
        loading = false;
        publish();
      });
      contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
        if (!closed && isMainFrame && code !== -3) {
          error = true;
          publish();
        }
      });
      contents.on('render-process-gone', () => {
        if (closed) return;
        loading = false;
        error = true;
        publish();
      });
      view.setVisible(false);
    }
    view.setBounds(bounds);
    if (!visible) window.contentView.addChildView(view);
    view.setVisible(true);
    visible = true;
    if (firstShow) {
      loading = true;
      const request = build.preview
        ? build.loadSample(window, view.webContents)
        : view.webContents.loadURL(`${origin}/`);
      request.catch(() => {
        if (closed) return;
        loading = false;
        error = true;
        publish();
      });
    }
    publish();
    return status();
  }

  function hide() {
    if (!visible) return status();
    visible = false;
    view.setVisible(false);
    if (!window.isDestroyed()) {
      if (view.webContents.isFocused()) window.webContents.focus();
      window.contentView.removeChildView(view);
    }
    publish();
    return status();
  }

  async function close() {
    closed = true;
    visible = false;
    loading = false;
    error = false;

    const detach = () => {
      if (view && !window.isDestroyed()) window.contentView.removeChildView(view);
    };
    const destroy = () => {
      const contents = view?.webContents;
      if (contents && !contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
    };
    // Chromium retains the partition object. Keep its request gate closed.
    const revokeRequests = () => profile?.webRequest.onBeforeRequest(blockRequests);
    const stopConnections = () => profile?.closeAllConnections();
    const stopped = await completePhase([revokeRequests, detach, destroy, stopConnections]);
    view = undefined;

    const cleared = !profile || await completePhase([
      () => profile.clearData(),
      () => profile.clearAuthCache(),
      () => profile.clearCodeCaches({}),
      () => profile.clearHostResolverCache()
    ]);
    if (!stopped) {
      throw Object.assign(new Error('Nie potwierdzono odcięcia sesji Dyżuru.'), { code: 'DUTY_CUTOFF' });
    }
    if (!cleared) {
      throw Object.assign(new Error('Nie udało się całkowicie wyczyścić sesji Dyżuru.'), { code: 'DUTY_CLEANUP' });
    }
  }

  return { show, hide, close, status };
}

function createDutyManager(window, report) {
  const sessions = new Map();
  const closing = new Map();
  let active;
  let closingAll;
  let cutoffFailure;

  function hideActive() {
    const current = active;
    active = undefined;
    return current === undefined ? undefined : sessions.get(current)?.hide();
  }

  function retire(id, duty) {
    sessions.delete(id);
    if (active === id) active = undefined;
    // Keep an uncertain cutoff visible to shutdown after the IPC call settles.
    const cleanup = duty.close().catch(error => {
      if (error.code !== 'DUTY_CLEANUP') cutoffFailure = error;
      throw error;
    });
    closing.set(cleanup, id);
    cleanup.then(() => closing.delete(cleanup), () => closing.delete(cleanup));
    report({ id, ...duty.status() });
    return cleanup;
  }

  async function show(id, bounds) {
    if (typeof id !== 'string' || id.length === 0) throw new TypeError('Brak identyfikatora workspace.');
    if (cutoffFailure) throw cutoffFailure;
    if (closingAll || window.isDestroyed()) throw new Error('Dyżur jest zamykany.');

    if (active !== id) hideActive();
    let duty = sessions.get(id);
    if (!duty) {
      duty = createDuty(window, () => {
        if (sessions.get(id) === duty) report({ id, ...duty.status() });
      });
      sessions.set(id, duty);
    }
    active = id;
    try {
      return duty.show(bounds);
    } catch (error) {
      await retire(id, duty);
      throw error;
    }
  }

  async function hide() {
    return hideActive();
  }

  async function close(id) {
    const duty = sessions.get(id);
    if (duty) {
      await retire(id, duty);
    } else {
      await Promise.all([...closing].filter(([, workspace]) => workspace === id).map(([cleanup]) => cleanup));
    }
  }

  async function closeAll() {
    if (!closingAll) {
      // Mark shutdown before reporting any workspace state.
      closingAll = Promise.resolve().then(async () => {
        const previous = [...closing.keys()];
        const current = [...sessions].map(([id]) => close(id));
        const results = await Promise.allSettled([...previous, ...current]);
        if (cutoffFailure) throw cutoffFailure;
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
      }).finally(() => { closingAll = undefined; });
    }
    await closingAll;
  }

  async function status(id) {
    return sessions.get(id)?.status() ?? { visible: false, loading: false, error: false };
  }

  window.once('closed', () => { closeAll().catch(() => {}); });
  return { show, hide, close, closeAll, status };
}

module.exports = { createDutyManager };
