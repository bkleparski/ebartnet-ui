'use strict';

const { panelBounds } = require('./panel-bounds');

const { WebContentsView, app, session } = require('electron');
const { BrowserAddons } = require('./browser-addons');
const { popupNavigation, closeAddonPopup } = require('./browser-addon-popup');

const { bindVisibleBrowser, forgetBrowser } = require('./browser-grants');
const { webUrl, addressBarUrl } = require('./browser-address');
const { PinnedBrowserTransport } = require('./browser-pinned-tls');
const { certificateWarning, warningForFailedLoad } = require('./browser-tls-warning');

const browserViews = new WeakMap();
const canUseFullscreen = (contents, permission) => permission === 'fullscreen' && browserViews.get(contents)?.visible === true;

const PERSONAL_PROFILE = 'personal';
const personalPageLifetimes = new Set();

function waitForPersonalBrowserPages() {
  return Promise.all([...personalPageLifetimes]);
}
const configuredSessions = new WeakSet();
const profileAddons = new WeakMap();
function browserSession(profileId) {
  const personal = profileId === PERSONAL_PROFILE;
  if (!personal && (typeof profileId !== 'string' || !/^[a-f0-9]{32}$/.test(profileId))) {
    throw Error('Nieprawidłowy profil przeglądarki.');
  }
  const profile = session.fromPartition(personal ? 'persist:edex-personal-browser' : 'persist:edex-browser-' + profileId);
  if (!configuredSessions.has(profile)) {
    profile.setPermissionRequestHandler((contents, permission, callback) => callback(canUseFullscreen(contents, permission)));
    profile.setPermissionCheckHandler(canUseFullscreen);
    profile.setDevicePermissionHandler(() => false);
    profile.setDisplayMediaRequestHandler((_request, callback) => callback({}));
    profile.on('will-download', event => event.preventDefault());
    profile.webRequest.onBeforeRequest((details, callback) => {
      const navigation = details.resourceType === 'mainFrame' || details.resourceType === 'subFrame';
      const popup = popupNavigation(profile, details);
      callback({ cancel: /^file:/i.test(details.url) || (navigation && (popup ?? !webUrl(details.url))) });
    });
    configuredSessions.add(profile);
  }
  return profile;
}

function addonsFor(profile, profileId) {
  if (!profileAddons.has(profile)) {
    profileAddons.set(profile, new BrowserAddons(app.getPath('userData'), profileId, profile.extensions));
  }
  return profileAddons.get(profile);
}

class BrowserPage {
  constructor(window, publish, exitFocus, profileId, openTab, handlePanelShortcut, transport) {
    this.window = window;
    this.hudId = window.webContents.id;
    this.publish = publish;
    this.visible = false;
    this.error = '';
    this.tlsWarning = null;
    this.navigationRevision = 0;
    this.transport = transport;
    this.profileId = transport ? null : profileId;
    this.session = transport?.session || browserSession(profileId);

    this.view = new WebContentsView({
      webPreferences: {
        session: this.session, disableHtmlFullscreenWindowResize: true, sandbox: true, contextIsolation: true, nodeIntegration: false,
        nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webviewTag: false,
        navigateOnDragDrop: false, devTools: false
      }
    });
    this.contents = this.view.webContents;
    if (!transport && profileId === PERSONAL_PROFILE) {
      const closed = new Promise(resolve => this.contents.once('destroyed', resolve));
      personalPageLifetimes.add(closed);
      closed.then(() => personalPageLifetimes.delete(closed));
    }
    if (transport) this.contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    else browserViews.set(this.contents, this);
    this.onWindowResize = () => {
      if (this.fullscreen) this.fillWindow();
    };
    this.onWindowEnter = () => {
      if (this.fullscreen) this.fillWindow();
      else if (this.restoreWindow) window.setFullScreen(false);
    };
    this.onWindowLeave = () => {
      this.restoreWindow = false;
      this.endFullscreen();
    };
    window.on('resize', this.onWindowResize);
    window.on('enter-full-screen', this.onWindowEnter);
    window.on('leave-full-screen', this.onWindowLeave);
    this.contents.on('enter-html-full-screen', () => this.startFullscreen());
    this.contents.on('leave-html-full-screen', () => this.endFullscreen());
    this.view.setVisible(false);
    this.window.contentView.addChildView(this.view);
    this.contents.setWindowOpenHandler(({ url, postBody }) => {
      if (!transport && this.visible && webUrl(url) && !postBody) openTab(url);
      return { action: 'deny' };
    });
    this.contents.on('will-attach-webview', event => event.preventDefault());
    this.contents.on('select-bluetooth-device', (event, _devices, callback) => {
      event.preventDefault();
      callback('');
    });
    const preventUnsafeNavigation = (event, legacyUrl) => {
      const url = event.url || legacyUrl;
      if (transport ? (!event.isMainFrame || !transport.allows(url)) : !webUrl(url)) event.preventDefault();
    };
    this.contents.on('will-frame-navigate', preventUnsafeNavigation);
    this.contents.on('will-redirect', preventUnsafeNavigation);
    for (const name of ['did-navigate', 'did-navigate-in-page', 'did-start-loading', 'did-stop-loading', 'page-title-updated']) {
      this.contents.on(name, () => this.update());
    }
    this.contents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
      if (isMainFrame) this.navigationRevision++;
    });
    this.contents.on('did-start-navigation', (details, _url, sameDocument, mainFrame) => {
      if (!(details.isMainFrame ?? mainFrame)) return;
      this.navigationRevision++;
      if (!(details.isSameDocument ?? sameDocument)) {
        if (this.tlsWarning) this.error = '';
        this.tlsWarning = null;
        this.endFullscreen();
        forgetBrowser(this.hudId, this);
        this.update();
      }
    });
    this.contents.on('certificate-error', (_event, target, error, certificate, _callback, isMainFrame) => {
      // Observe the failure only. Chromium can reuse an allowed TLS connection across tabs and frames.
      if (!transport && isMainFrame) this.tlsWarning = certificateWarning(target, error, certificate, isMainFrame);
    });
    this.contents.on('did-fail-load', (_event, code, description, target, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      this.error = warningForFailedLoad(this.tlsWarning, target, description)
        || 'Nie udało się otworzyć strony (' + code + ').';
      this.update();
    });
    this.contents.on('render-process-gone', () => {
      this.endFullscreen();
      this.error = 'Proces strony zakończył działanie. Odśwież stronę lub wpisz adres.';
      this.update();
    });

    this.contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      if (this.visible && handlePanelShortcut?.(event, input)) {
        if (!input.isAutoRepeat && !input.isComposing) this.endFullscreen();
        return;
      }
      if (input.key === 'Escape' && this.fullscreen) {
        event.preventDefault();
        this.endFullscreen();
        return;
      }
      if (process.platform === 'darwin' && input.code === 'KeyF' && input.meta
        && !input.shift && input.alt && !input.control) {
        event.preventDefault();
        this.window.webContents.focus();
        this.window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'F', modifiers: ['meta', 'alt'] });
        return;
      }
      const address = input.key.toLowerCase() === 'l' && (process.platform === 'darwin' ? input.meta : input.control);
      if (input.key !== 'F6' && !address) return;
      event.preventDefault();
      this.endFullscreen();
      this.window.webContents.focus();
      exitFocus();
    });
  }

  fillWindow() {
    const { width, height } = this.window.getContentBounds();
    this.view.setBounds({ x: 0, y: 0, width, height });
  }

  startFullscreen() {
    if (!this.visible || this.fullscreen || this.window.isDestroyed()) return;
    this.fullscreen = true;
    this.restoreWindow = !this.window.isFullScreen();
    if (this.restoreWindow) this.window.setFullScreen(true);
    this.fillWindow();
    this.contents.focus();
  }

  endFullscreen() {
    if (!this.fullscreen) return;
    this.fullscreen = false;
    if (this.window.isDestroyed() || this.contents.isDestroyed()) return;
    this.contents.executeJavaScriptInIsolatedWorld(1003, [{
      code: 'document.fullscreenElement && document.exitFullscreen().catch(() => {})'
    }]).catch(() => {});
    if (this.restoreWindow) this.window.setFullScreen(false);
    this.layout(this.requestedBounds);
  }

  update() {
    if (this.contents.isDestroyed()) return;
    this.publish({
      cliShared: !this.transport && this.profileId !== PERSONAL_PROFILE && bindVisibleBrowser(this.hudId, this),
      pinnedTls: this.transport?.target.origin,
      tlsConsent: this.tlsWarning && this.error === this.tlsWarning.message ? this.tlsWarning.consentId : null,
      profileId: this.profileId,
      url: webUrl(this.contents.getURL()) || '', error: this.error,
      reopenUrl: this.reopenUrl || '',
      loading: this.contents.isLoadingMainFrame(),
      back: !this.transport && this.contents.navigationHistory.canGoBack(),
      forward: !this.transport && this.contents.navigationHistory.canGoForward()
    });
  }

  layout(requested) {
    if (this.contents.isDestroyed()) return;
    this.requestedBounds = requested;
    if (this.fullscreen) {
      if (requested) return this.fillWindow();
      this.endFullscreen();
    }
    const wasVisible = this.visible;
    const frame = panelBounds(this.window, requested, { clip: true });
    this.visible = Boolean(frame);
    if (frame) this.view.setBounds(frame);
    this.view.setVisible(this.visible);
    if (this.visible !== wasVisible) this.update();
    if (!this.visible && wasVisible && this.contents.isFocused()) this.window.webContents.focus();
  }

  navigate(action, value) {
    const navigation = this.contents.navigationHistory;
    if (this.transport && !['go', 'focus'].includes(action)) return;
    if (!this.transport && ['go', 'back', 'forward', 'reload'].includes(action)) this.error = '';
    if (action === 'go') {
      const target = addressBarUrl(value);
      if (!target) throw Error('Wpisz adres HTTP lub HTTPS bez danych logowania.');
      if (this.transport && !this.transport.allows(target)) throw Error('Ta karta obsługuje wyłącznie zatwierdzony adres HTTPS.');
      this.error = '';
      this.reopenUrl = '';
      this.navigationRevision++;
      this.contents.loadURL(target).catch(() => this.update());
    } else if (action === 'back' && navigation.canGoBack()) {
      this.navigationRevision++;
      navigation.goBack();
    } else if (action === 'forward' && navigation.canGoForward()) {
      this.navigationRevision++;
      navigation.goForward();
    } else if (action === 'reload' && webUrl(this.contents.getURL())) {
      this.navigationRevision++;
      this.contents.reload();
    } else if (action === 'fullscreen') this.startFullscreen();
    else if (action === 'focus' && this.visible) this.contents.focus();
    this.update();
  }

  async capture() {
    const url = webUrl(this.contents.getURL());
    if (this.transport || !this.visible || !this.window.isVisible() || this.window.isMinimized() || !url || this.contents.isLoadingMainFrame() || this.error) {
      throw Error('Poczekaj na załadowanie widocznej strony, a następnie spróbuj ponownie.');
    }
    const bounds = this.view.getBounds();
    const image = await this.contents.capturePage({ x: 0, y: 0, width: bounds.width, height: bounds.height });
    const currentBounds = this.view.getBounds();
    if (this.contents.isDestroyed() || !this.visible || !this.window.isVisible() || this.window.isMinimized()
      || url !== webUrl(this.contents.getURL()) || this.contents.isLoadingMainFrame()
      || bounds.width !== currentBounds.width || bounds.height !== currentBounds.height || image.isEmpty()) {
      throw Error('Widok strony zmienił się w trakcie przechwytywania.');
    }
    const { width, height } = image.getSize();
    const scale = Math.min(1, 1280 / Math.max(width, height));
    const sized = scale === 1 ? image : image.resize({ width: Math.round(width * scale), height: Math.round(height * scale) });
    const png = sized.toPNG();
    return { png, url, preview: 'data:image/png;base64,' + png.toString('base64') };
  }

  dispose() {
    this.transport?.dispose();
    this.endFullscreen();
    this.window.removeListener('resize', this.onWindowResize);
    this.window.removeListener('enter-full-screen', this.onWindowEnter);
    this.window.removeListener('leave-full-screen', this.onWindowLeave);
    browserViews.delete(this.contents);
    forgetBrowser(this.hudId, this);
    this.visible = false;
    if (!this.window.isDestroyed()) this.window.contentView.removeChildView(this.view);
    if (!this.contents.isDestroyed()) this.contents.close({ waitForBeforeUnload: false });
    if (!this.transport) {
      this.session.flushStorageData();
      this.session.cookies.flushStore().catch(() => {});
    }
  }
}

class WorkspaceBrowser {
  constructor(window, publish, exitFocus, profileId, saved, onPageFocus, handlePanelShortcut) {
    this.profileId = profileId;
    this.window = window;
    this.pages = [];
    this.selectionRevision = 0;
    if (profileId !== PERSONAL_PROFILE) {
      this.addons = addonsFor(browserSession(profileId), profileId);
      this.addons.browsers.add(this);
    }
    this.makePage = (url, { transport, manual } = {}) => {
      const page = new BrowserPage(window, state => {
        const title = page.contents.getTitle().trim().slice(0, 256);
        const changed = title !== page.title || (state.url && state.url !== page.address);
        page.title = title;
        if (state.url) page.address = state.url;
        if (changed && this.page && this.page !== page && this.pages.includes(page)) this.page.update();
        if (this.page === page) {
          const savedPages = this.pages.filter(item => !item.transport);
          publish({ ...state, personal: profileId === PERSONAL_PROFILE, active: this.pages.indexOf(page),
            titles: this.pages.map(item => item.transport ? 'Urządzenie TLS' : item.title || ''),
            tabs: this.pages.map(item => item.address || ''),
            profileIdForStorage: profileId === PERSONAL_PROFILE ? null : profileId,
            saved: {
              tabs: savedPages.map(item => item.address || ''),
              active: Math.max(0, savedPages.indexOf(page)),
              reopenTabs: savedPages.map(item => Boolean(item.reopenUrl))
            }
          });
        }
      }, exitFocus, profileId, target => { if (this.pages.length < 64) this.add(target); }, handlePanelShortcut, transport);
      page.contents.on('focus', () => { if (this.page === page) onPageFocus?.(); });
      page.address = webUrl(url) || '';
      this.pages.push(page);
      if (manual) page.reopenUrl = page.address;
      else if (page.address) {
        if (!this.addons) page.navigate('go', page.address);
        else this.addons.ready.then(() => {
          if (this.pages.includes(page) && !page.contents.isDestroyed() && !page.contents.getURL()
              && !page.contents.isLoadingMainFrame()) page.navigate('go', page.address);
        });
      }
      return page;
    };
    const urls = Array.isArray(saved?.tabs) && saved.tabs.length ? saved.tabs.slice(0, 64) : [''];
    urls.forEach((url, index) => this.makePage(url, { manual: saved?.reopenTabs?.[index] === true }));
    this.page = this.pages[saved?.active] || this.pages[0];
  }

  get session() { return this.page.session; }
  get isolatedTls() { return Boolean(this.page.transport); }
  get view() { return this.page.view; }
  get fullscreen() { return this.page.fullscreen; }
  get contents() { return this.page.contents; }
  get visible() { return this.page.visible; }
  update() { this.page.update(); }
  capture() { return this.page.capture(); }
  layout(bounds) { this.bounds = bounds; this.page.layout(bounds); }
  invalidatePendingTls() { this.selectionRevision++; }
  select(page) {
    if (!page) return;
    if (page !== this.page) this.invalidatePendingTls();
    this.page.layout(null);
    this.page = page;
    page.layout(this.bounds);
    page.update();
  }
  add(url) {
    if (this.pages.length >= 64) throw Error('Osiągnięto limit 64 kart.');
    this.select(this.makePage(url));
  }
  async allowTls(consentId, isCurrent) {
    const source = this.page;
    const warning = source.tlsWarning;
    if (!warning || source.error !== warning.message ||
        consentId !== warning.consentId || source.tlsOpening || this.pages.length >= 64) return;
    const revision = this.selectionRevision;
    source.tlsOpening = true;
    let page;
    const transport = new PinnedBrowserTransport(session, warning, () => {
      if (!this.pages.includes(page)) return;
      if (source.error === warning.message && !source.tlsWarning) {
        source.error = 'Certyfikat urządzenia zmienił się. Otwórz adres ponownie i sprawdź nowy odcisk.';
      }
      this.closePage(page, source);
    });
    try {
      await transport.configure();
      if (revision !== this.selectionRevision || !isCurrent() ||
          this.page !== source || source.tlsWarning !== warning || this.pages.length >= 64) {
        transport.dispose();
        return;
      }
      source.tlsWarning = null;
      page = this.makePage('', { transport });
      page.tlsSource = source;
      page.contents.once('render-process-gone', () => this.closePage(page, source));
      this.select(page);
      page.navigate('go', warning.url);
    } catch (error) {
      if (page) this.closePage(page, source);
      else transport.dispose();
      throw error;
    } finally {
      source.tlsOpening = false;
    }
  }

  closePage(page, preferred) {
    const index = this.pages.indexOf(page);
    if (index === -1) return;
    this.pages.splice(index, 1);
    if (this.page === page) this.select(this.pages.includes(preferred)
      ? preferred : this.pages[Math.min(index, this.pages.length - 1)] || this.makePage(''));
    else this.update();
    page.dispose();
  }

  navigate(action, value, isCurrent = () => true) {
    if (action === 'tab-new') return this.add(value);
    if (action === 'tab-select') return this.select(this.pages[Number(value)]);
    if (action === 'tab-close') return this.closePage(value == null ? this.page : this.pages[Number(value)]);
    if (action === 'tls-allow') return this.allowTls(value, isCurrent);
    if (action === 'tls-revoke' && this.page.transport) return this.closePage(this.page, this.page.tlsSource);
    this.page.navigate(action, value);
  }
  async resetAddonPages() {
    closeAddonPopup(this.window, browserSession(this.profileId));
    this.invalidatePendingTls();
    const old = this.pages;
    const active = old.indexOf(this.page);
    this.page = null;
    this.pages = [];
    const closed = [];
    for (const page of old) {
      if (page.transport) {
        this.pages.push(page);
        continue;
      }
      this.makePage(page.address, { manual: true });
      if (!page.contents.isDestroyed()) {
        closed.push(new Promise(resolve => page.contents.once('destroyed', resolve)));
        page.dispose();
      }
    }
    this.page = this.pages[active] || this.pages[0];
    this.page?.update();
    await Promise.all(closed);
  }

  dispose() {
    if (this.addons) closeAddonPopup(this.window, browserSession(this.profileId));
    this.addons?.browsers.delete(this);
    this.page = null;
    this.pages.splice(0).forEach(page => page.dispose());
  }
}

module.exports = { WorkspaceBrowser, browserSession, PERSONAL_PROFILE, waitForPersonalBrowserPages };
