'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { compileFunction } = require('node:vm');
const { layoutT3, disposeT3, allowed } = require('../src/main/t3-panel');

const HOME = 'http://127.0.0.1:3773/';

// Fresh module with a fake Electron, so each test gets its own session registry.
function load() {
  const views = [], partitions = [], loads = [];
  const sessions = new Map();
  class WebContentsView {
    constructor(options) {
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler(handler) { this.openHandler = handler; },
        loadURL: url => new Promise((resolve, reject) => loads.push({ url, resolve, reject })),
        isDestroyed: () => false,
        close() { this.closed = (this.closed || 0) + 1; }
      });
      views.push(this);
    }
    setVisible(value) { this.visible = value; }
    getVisible() { return this.visible; }
    setBounds(value) { this.bounds = value; }
  }
  const session = { fromPartition(name) {
    partitions.push(name);
    if (!sessions.has(name)) sessions.set(name, Object.assign(new EventEmitter(), {
      setPermissionRequestHandler(handler) { this.request = handler; },
      setPermissionCheckHandler(handler) { this.check = handler; }
    }));
    return sessions.get(name);
  } };
  const api = { exports: {} };
  compileFunction(readFileSync(require.resolve('../src/main/t3-panel'), 'utf8'), ['require', 'module'])(id => {
    if (id === './panel-bounds') return require('../src/main/panel-bounds');
    assert.equal(id, 'electron');
    return { WebContentsView, session };
  }, api);
  return { ...api.exports, views, partitions, loads, sessions };
}

function host() {
  const events = [], children = [];
  return {
    events, children, destroyed: false,
    getContentBounds: () => ({ width: 900, height: 600 }),
    isDestroyed() { return this.destroyed; },
    contentView: { addChildView: view => children.push(view), removeChildView: view => children.splice(children.indexOf(view), 1) },
    webContents: { getZoomFactor: () => 1, send: (...args) => events.push(args) }
  };
}

const rect = { x: 100, y: 80, width: 500, height: 300 };
const nav = (url, isMainFrame = true) => ({ url, isMainFrame, preventDefault() { this.prevented = true; } });
const settle = () => new Promise(resolve => setImmediate(resolve));

test('T3 accepts only the fixed local HTTP origin without credentials', () => {
  for (const url of [HOME, 'http://127.0.0.1:3773', 'http://127.0.0.1:3773/thread/a?b=1#c']) assert.ok(allowed(url), url);
  for (const url of [
    'https://127.0.0.1:3773/', 'http://localhost:3773/', 'http://127.0.0.1:3774/', 'http://127.0.0.1/',
    'http://[::1]:3773/', 'http://0.0.0.0:3773/', 'http://' + 'u:p@127.0.0.1:3773/', 'http://u@127.0.0.1:3773/',
    'http://127.0.0.1:3773.evil.test/', 'http://evil.test/?u=http://127.0.0.1:3773/', 'ws://127.0.0.1:3773/',
    'blob:http://127.0.0.1:3773/id', 'file:///tmp/', 'about:blank', 'javascript:alert(1)', 'invalid', '', undefined, null
  ]) assert.equal(allowed(url), false, String(url));
});

test('T3 view is isolated: own persistent partition, sandbox, no preload and no Node', () => {
  const t3 = load();
  const window = host();
  const owner = { openBot: 'untouched' };
  t3.layoutT3(owner, window, rect);
  const [view] = t3.views;
  const prefs = view.options.webPreferences;
  assert.deepEqual(t3.partitions, ['persist:desktop-next-t3']);
  assert.notEqual(t3.partitions[0], 'persist:desktop-next-openbot');
  assert.equal(prefs.session, t3.sessions.get('persist:desktop-next-t3'));
  assert.equal(prefs.partition, undefined);
  assert.equal(prefs.preload, undefined);
  for (const key of ['sandbox', 'contextIsolation', 'webSecurity']) assert.equal(prefs[key], true, key);
  for (const key of ['nodeIntegration', 'nodeIntegrationInWorker', 'nodeIntegrationInSubFrames',
    'allowRunningInsecureContent', 'webviewTag', 'navigateOnDragDrop', 'devTools']) assert.equal(prefs[key], false, key);
  assert.equal(owner.t3, view);
  assert.equal(owner.openBot, 'untouched');
  assert.deepEqual(window.children, [view]);
  assert.deepEqual(t3.loads.map(item => item.url), [HOME]);
  assert.deepEqual(view.bounds, rect);
  assert.equal(view.visible, true);
});

test('T3 denies popups, downloads, webviews, HTTP login and every permission but clipboard write', () => {
  const t3 = load();
  const owner = {};
  t3.layoutT3(owner, host(), rect);
  const page = owner.t3.webContents;
  const storage = t3.sessions.get('persist:desktop-next-t3');
  assert.deepEqual(page.openHandler({ url: HOME }), { action: 'deny' });
  assert.deepEqual(page.openHandler({ url: 'https://example.com/' }), { action: 'deny' });
  const download = nav('');
  storage.emit('will-download', download, {}, page, null);
  assert.equal(download.prevented, true);
  const webview = nav('');
  page.emit('will-attach-webview', webview, {}, {});
  assert.equal(webview.prevented, true);
  const login = nav(HOME);
  const answers = [];
  page.emit('login', login, {}, {}, (...args) => answers.push(args));
  assert.equal(login.prevented, true);
  assert.deepEqual(answers, [[]]);
  const replies = [];
  for (const permission of ['media', 'notifications', 'geolocation', 'clipboard-read', 'openExternal', 'fullscreen']) {
    storage.request(page, permission, value => replies.push(value), { requestingUrl: HOME });
    assert.equal(storage.check(page, permission, 'http://127.0.0.1:3773', {}), false, permission);
  }
  storage.request(page, 'clipboard-sanitized-write', value => replies.push(value), { requestingUrl: 'https://evil.test/' });
  assert.ok(replies.every(value => value === false));
  storage.request(page, 'clipboard-sanitized-write', value => replies.push(value), { requestingUrl: `${HOME}thread/1` });
  assert.equal(replies.at(-1), true);
  assert.equal(storage.check(page, 'clipboard-sanitized-write', 'http://127.0.0.1:3773', {}), true);
  assert.equal(storage.check(page, 'clipboard-sanitized-write', 'http://localhost:3773', {}), false);
});

test('T3 navigation and redirects stay on the local origin in every frame', () => {
  const t3 = load();
  const owner = {};
  t3.layoutT3(owner, host(), rect);
  const page = owner.t3.webContents;
  const cases = [
    ['will-navigate', `${HOME}thread/2`, true, false],
    ['will-navigate', 'https://github.com/', true, true],
    ['will-navigate', 'about:blank', true, true],
    ['will-frame-navigate', 'http://localhost:3773/', true, true],
    ['will-frame-navigate', 'about:srcdoc', false, false],
    ['will-frame-navigate', `${HOME}embed`, false, false],
    ['will-frame-navigate', 'https://evil.test/', false, true],
    ['will-redirect', 'http://127.0.0.1:3773/login', true, false],
    ['will-redirect', 'https://auth.example/', true, true],
    ['will-redirect', 'https://auth.example/', false, true]
  ];
  for (const [name, url, isMainFrame, blocked] of cases) {
    const event = nav(url, isMainFrame);
    page.emit(name, event, url);
    assert.equal(event.prevented === true, blocked, `${name} ${url}`);
  }
  const legacy = { preventDefault() { this.prevented = true; } };
  page.emit('will-navigate', legacy, 'https://evil.test/');
  assert.equal(legacy.prevented, true);
});

test('missing service, HTTP error and renderer crash hide T3 until an explicit retry', async () => {
  const t3 = load();
  const window = host();
  const owner = {};
  const show = (bounds, reload) => t3.layoutT3(owner, window, bounds, reload);
  show(rect);
  const page = owner.t3.webContents;
  page.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', HOME, true);
  t3.loads[0].reject(new Error('ERR_CONNECTION_REFUSED'));
  await settle();
  assert.deepEqual(window.events, [['t3-load-error']]);
  show(null);
  show(rect);
  show({ ...rect, width: 460 });
  assert.equal(owner.t3.visible, false);
  assert.equal(t3.loads.length, 1);

  show(rect, true);
  assert.equal(owner.t3.visible, true);
  page.emit('did-navigate', {}, HOME, 502, 'Bad Gateway');
  t3.loads[1].resolve();
  await settle();
  assert.deepEqual(window.events, [['t3-load-error'], ['t3-load-error']]);
  assert.equal(owner.t3.visible, false);

  show(rect, true);
  show(rect, true);
  page.emit('did-fail-load', {}, -3, 'ERR_ABORTED', HOME, true);
  page.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'https://cdn.test/x.js', false);
  page.emit('did-navigate', {}, HOME, 200, 'OK');
  t3.loads[2].reject(new Error('superseded'));
  t3.loads[3].resolve();
  await settle();
  assert.equal(window.events.length, 2);
  assert.equal(owner.t3.visible, true);

  page.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
  page.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
  show(rect);
  assert.equal(owner.t3.visible, false);
  assert.equal(window.events.length, 3);
  assert.deepEqual(window.events.at(-1), ['t3-load-error']);
  assert.equal(t3.loads.length, 4);

  show(rect, true);
  assert.equal(owner.t3.visible, true);
  assert.ok(t3.loads.every(item => item.url === HOME));
});

test('a retry or layout never takes an address from the renderer', () => {
  const t3 = load();
  const owner = {};
  const window = host();
  t3.layoutT3(owner, window, { ...rect, url: 'https://evil.test/' }, true);
  t3.layoutT3(owner, window, rect, 'https://evil.test/');
  assert.deepEqual(t3.loads.map(item => item.url), [HOME, HOME]);
  assert.equal(t3.layoutT3.length, 3);
  assert.equal(owner.t3.startT3.length, 0);
});

test('focus and shortcuts reach the host only from the visible T3 view', () => {
  const t3 = load();
  const window = host();
  const keys = [];
  const owner = { handlePanelShortcut: (event, input) => keys.push(input.code) };
  t3.layoutT3(owner, window, rect);
  const page = owner.t3.webContents;
  page.emit('before-input-event', {}, { type: 'keyDown', code: 'KeyT' });
  page.emit('focus');
  assert.deepEqual(keys, ['KeyT']);
  assert.deepEqual(window.events, [['t3-focus']]);
  t3.layoutT3(owner, window, null);
  page.emit('before-input-event', {}, { type: 'keyDown', code: 'KeyB' });
  assert.deepEqual(keys, ['KeyT']);
  t3.disposeT3(owner, window);
  page.emit('focus');
  page.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.deepEqual(window.events, [['t3-focus']]);
  assert.equal(page.closed, 1);
  assert.deepEqual(window.children, []);
});

test('windows share one T3 session configured once, each with its own view', () => {
  const t3 = load();
  const [first, second] = [{}, {}];
  t3.layoutT3(first, host(), rect);
  t3.layoutT3(second, host(), rect);
  const storage = t3.sessions.get('persist:desktop-next-t3');
  assert.notEqual(first.t3, second.t3);
  assert.equal(storage.listenerCount('will-download'), 1);
  assert.equal(first.t3.options.webPreferences.session, second.t3.options.webPreferences.session);
});

test('one view survives hiding and resizing until window disposal', () => {
  let loads = 0, closed = 0, removed = 0;
  const view = {
    setVisible(v) { this.visible = v; }, setBounds(v) { this.bounds = v; },
    startT3() { loads++; },
    webContents: { isDestroyed: () => false, close: () => closed++ }
  };
  const window = { webContents: { getZoomFactor: () => 1 }, getContentBounds: () => ({ width: 900, height: 600 }),
    isDestroyed: () => false, contentView: { removeChildView: () => removed++ } };
  const owner = { t3: view };
  const frame = { x: 400, y: 80, width: 500, height: 520 };
  layoutT3(owner, window, frame);
  layoutT3(owner, window, null);
  assert.equal(view.visible, false);
  layoutT3(owner, window, frame);
  assert.equal(view.visible, true);
  assert.deepEqual(view.bounds, frame);
  assert.equal(loads, 0);
  layoutT3(owner, window, { ...frame, x: -1 });
  assert.equal(view.visible, false);
  layoutT3(owner, window, frame, true);
  assert.equal(loads, 1);
  disposeT3(owner, window);
  disposeT3(owner, window);
  assert.equal(owner.t3, null);
  assert.equal(closed, 1);
  assert.equal(removed, 1);
});

test('disposal after the window is gone closes only the page', () => {
  let removed = 0, closed = 0;
  const owner = { t3: { webContents: { isDestroyed: () => false, close: options => { closed++; assert.deepEqual(options, { waitForBeforeUnload: false }); } } } };
  disposeT3(owner, { isDestroyed: () => true, contentView: { removeChildView: () => removed++ } });
  assert.equal(removed, 0);
  assert.equal(closed, 1);
  disposeT3({}, { isDestroyed: () => true });
});

test('T3 uses the HUD zoom for bounds, including a zoom change', () => {
  let zoom = 1.2 ** -0.5;
  const window = { webContents: { getZoomFactor: () => zoom }, getContentBounds: () => ({ width: 1440, height: 900 }) };
  const view = { setVisible(v) { this.visible = v; }, setBounds(b) { this.bounds = b; } };
  const owner = { t3: view };
  const css = { x: 1250, y: 137, width: 314, height: 801 };
  layoutT3(owner, window, css);
  assert.equal(view.visible, true);
  assert.deepEqual(view.bounds, { x: 1141, y: 125, width: 287, height: 731 });
  zoom = 1;
  layoutT3(owner, window, css);
  assert.equal(view.visible, false);
  zoom = 1.2;
  layoutT3(owner, window, { x: 600, y: 110, width: 580, height: 600 });
  assert.deepEqual(view.bounds, { x: 720, y: 132, width: 696, height: 720 });
  assert.equal(view.visible, true);
  for (zoom of [0, NaN, -1, Infinity]) {
    layoutT3(owner, window, css);
    assert.equal(view.visible, false);
  }
});

test('one-time pairing uses only a local link from stdin and never replays it on reload', async () => {
  const {Readable} = require('node:stream');
  const {readPairLink}=require('../src/main/t3-panel');
  const local=HOME+'pair#token=example_value';
  const read=text=>readPairLink(Readable.from([text+'\n']));
  for(const s of ['http://example.test/pair#token=example_value',HOME+'pair?token=example_value',
    local+'&next=other',HOME+'pair#token=',local.repeat(99)]) assert.equal(await read(s),null);
  const t3=load(), owner={}, win=host();
  t3.layoutT3(owner,win,rect);
  assert.equal(t3.layoutT3(owner,win,null,false,await read(local)),undefined);
  assert.equal(t3.layoutT3(owner,win,rect,false,await read(local)),true);
  t3.layoutT3(owner,win,rect,true);
  assert.deepEqual(t3.loads.map(l=>l.url),[HOME,local,HOME]);
});
