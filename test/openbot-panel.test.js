'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { layoutOpenBot, disposeOpenBot, allowed } = require('../src/main/openbot-panel');

test('OpenBot accepts only HTTPS at the official origin', () => {
  assert.ok(allowed('https://openbot.run/app'));
  for (const url of ['https://openbot.run.other/app', 'https://x@openbot.run/', 'file:///tmp/', 'http://openbot.run', 'https://openbot.run:444', 'invalid']) assert.equal(allowed(url), false);
});

test('one view survives project changes, hiding and resizing until window disposal', () => {
  let loads = 0, closed = 0, removed = 0;
  const view = {
    setVisible(v) { this.visible = v; }, setBounds(v) { this.bounds = v; },
    startOpenBot() { loads++; },
    webContents: { isDestroyed: () => false, close: () => closed++ }
  };
  const host = { webContents: { getZoomFactor: () => 1 }, getContentBounds: () => ({width: 900, height: 600}), isDestroyed: () => false,
    contentView: { removeChildView: () => removed++ } };
  const owner = { openBot: view, active: 'A' };
  const rect = { x: 400, y: 80, width: 500, height: 520 };
  layoutOpenBot(owner, host, rect);
  owner.active = 'B';
  layoutOpenBot(owner, host, null);
  assert.equal(view.visible, false);
  layoutOpenBot(owner, host, rect);
  assert.equal(view.visible, true);
  assert.deepEqual(view.bounds, rect);
  assert.equal(loads, 0);
  layoutOpenBot(owner, host, {...rect, x: -1});
  assert.equal(view.visible, false);
  layoutOpenBot(owner, host, rect, true);
  assert.equal(loads, 1);
  disposeOpenBot(owner, host);
  disposeOpenBot(owner, host);
  assert.equal(closed, 1);
  assert.equal(removed, 1);
});

test('failed OpenBot stays hidden after duty and resize until explicit retry', async () => {
  const { EventEmitter } = require('node:events');
  const { readFileSync } = require('node:fs');
  const { compileFunction } = require('node:vm');
  const loads = [], events = [];
  class WebContentsView {
    constructor() {
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler() {},
        loadURL: () => new Promise((resolve, reject) => loads.push({ resolve, reject }))
      });
    }
    setVisible(value) { this.visible = value; }
    setBounds() {}
  }
  const api = { exports: {} };
  const fake = { WebContentsView, session: { fromPartition: () => ({
    setPermissionRequestHandler() {}, setPermissionCheckHandler() {}
  }) } };
  compileFunction(readFileSync(require.resolve('../src/main/openbot-panel'), 'utf8'),
    ['require', 'module'])(id => {
      if (id === './panel-bounds') return require('../src/main/panel-bounds');
      assert.equal(id, 'electron');
      return fake;
    }, api);
  const owner = {};
  const host = { getContentBounds: () => ({width:900,height:600}), isDestroyed: () => false,
    contentView: { addChildView() {} }, webContents: { getZoomFactor: () => 1, send: (...args) => events.push(args) } };
  const rect = { x: 100, y: 80, width: 500, height: 300 };
  const show = (bounds, reload) => api.exports.layoutOpenBot(owner, host, bounds, reload);
  show(rect);
  loads[0].reject(new Error('offline'));
  await Promise.resolve();
  assert.deepEqual(events, [['openbot-load-error']]);
  show(null);
  show(rect);
  show({...rect, width: 460});
  assert.equal(owner.openBot.visible, false);
  assert.equal(loads.length, 1);
  show(rect, true);
  assert.equal(owner.openBot.visible, true);
  assert.equal(loads.length, 2);
  show(rect, true);
  loads[1].reject(new Error('superseded'));
  loads[2].resolve();
  await Promise.resolve();
  assert.equal(events.length, 1);
  assert.equal(owner.openBot.visible, true);
  owner.openBot.webContents.emit('render-process-gone');
  show(rect);
  assert.equal(owner.openBot.visible, false);
  assert.equal(loads.length, 3);
});

test('OpenBot beside the browser uses the HUD zoom, including a zoom change', () => {
  let zoom = 1.2 ** -0.5;
  const window = { webContents: { getZoomFactor: () => zoom }, getContentBounds: () => ({ width: 1440, height: 900 }) };
  const view = { setVisible(v) { this.visible = v; }, setBounds(b) { this.bounds = b; } };
  const owner = { openBot: view };
  const css = { x: 1250, y: 137, width: 314, height: 801 };
  layoutOpenBot(owner, window, css);
  assert.equal(view.visible, true);
  assert.deepEqual(view.bounds, {x: 1141, y: 125, width: 287, height: 731});
  zoom = 1;
  layoutOpenBot(owner, window, css);
  assert.equal(view.visible, false);
  zoom = 1.2;
  layoutOpenBot(owner, window, { x: 600, y: 110, width: 580, height: 600 });
  assert.deepEqual(view.bounds, {x: 720, y: 132, width: 696, height: 720});
  assert.equal(view.visible, true);
});

test('browser clips after scaling, invalid and collapsed bounds are never shown', () => {
  const { panelBounds } = require('../src/main/panel-bounds');
  let zoom = 0.8;
  const window = { webContents: { getZoomFactor: () => zoom }, getContentBounds: () => ({ width: 800, height: 600 }) };
  const css = { x: 600, y: 100, width: 450, height: 500 };
  assert.equal(panelBounds(window, css), null);
  assert.deepEqual(panelBounds(window, css, { clip: true }), {x:480,y:80,width:320,height:400});
  for (const x of [-1, 0.2, Infinity, Number.MAX_SAFE_INTEGER]) assert.equal(panelBounds(window, {...css,x}), null);
  for (zoom of [0, NaN, -1, Infinity, 0.00001]) assert.equal(panelBounds(window, css), null);
});
