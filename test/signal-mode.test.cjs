'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { normalizeAppearance } = require('../src/main/theme-file-validator');

const source = fs.readFileSync(path.join(__dirname, '../src/renderer/theme.js'), 'utf8');

async function startTheme({ light = false, appearance } = {}) {
  const tokens = new Map();
  const root = { dataset: {}, style: { setProperty: (key, value) => tokens.set(key, value) } };
  const writes = [];
  let stored;
  let update;
  let mediaListener;
  const media = {
    matches: light,
    addEventListener(type, listener) {
      assert.equal(type, 'change');
      mediaListener = listener;
    }
  };
  const window = {
    location: { protocol: 'file:' },
    matchMedia(query) {
      assert.equal(query, '(prefers-color-scheme: light)');
      return media;
    },
    localStorage: {
      getItem: () => stored ?? null,
      setItem: (_, value) => { stored = value; }
    },
    settingsApi: {
      get: async () => ({ appearance: { ...appearance, desktopNextIntroduced: true } }),
      async update(payload) {
        writes.push({ ...payload, appearance: normalizeAppearance(payload.appearance) });
      }
    },
    clearTimeout() { update = undefined; },
    setTimeout(callback) { update = callback; }
  };
  vm.runInNewContext(source, {
    window, document: { documentElement: root, body: { dataset: {} } }, console
  });
  await new Promise(resolve => setImmediate(resolve));
  return {
    api: window.themeApi,
    dataset: root.dataset,
    tokens,
    writes,
    stored: () => JSON.parse(stored),
    flush: () => { const callback = update; update = undefined; callback?.(); },
    preferLight(matches) {
      if (media.matches === matches) return;
      media.matches = matches;
      mediaListener({ matches });
    }
  };
}

test('Signal follows system changes across HUD and terminal while retaining the saved preference', async () => {
  const theme = await startTheme({ light: true });
  const { api, dataset, tokens, writes } = theme;
  const notifications = [];
  api.onChange((terminal, selected) => notifications.push([terminal.signalMode, selected.mode]));
  api.set({ style: 'signal', mode: 'system' });
  theme.flush();

  assert.equal(dataset.themeMode, 'light');
  assert.equal(Object.hasOwn(dataset, 'desktopNext'), false);
  assert.equal(api.appearance().background, '#ffffff');
  const lightForeground = api.appearance().foreground;
  const lightAccent = tokens.get('--s-accent');
  assert.equal(lightAccent, api.accentColor(api.accents[0]));
  assert.equal(theme.stored().mode, 'system');
  assert.equal(writes[0].appearance.mode, 'system');
  assert.equal(writes[0].windowTheme, 'light');

  theme.preferLight(false);
  theme.flush();
  assert.equal(api.get().mode, 'system');
  assert.equal(dataset.themeMode, 'dark');
  assert.equal(api.appearance().background, '#111114');
  assert.notEqual(api.appearance().foreground, lightForeground);
  assert.notEqual(tokens.get('--s-accent'), lightAccent);
  assert.equal(tokens.get('--s-accent'), api.accentColor(api.accents[0]));
  assert.equal(theme.stored().mode, 'system');
  assert.equal(writes.length, 1);
  assert.deepEqual(notifications, [['light', 'system'], ['dark', 'system']]);

  const restarted = await startTheme({ appearance: writes[0].appearance });
  assert.equal(restarted.api.get().mode, 'system');
  assert.equal(restarted.dataset.themeMode, 'dark');
});

test('Manual modes ignore OS changes and Next accepts only light and dark', async () => {
  const theme = await startTheme();
  const { api, dataset } = theme;
  assert.equal(api.get().style, 'next');
  assert.equal(api.get().mode, 'dark');

  for (const style of ['signal', 'next']) {
    api.set({ style });
    for (const mode of ['light', 'dark']) {
      api.set({ mode });
      let changes = 0;
      const unsubscribe = api.onChange(() => { changes += 1; });
      theme.preferLight(true);
      theme.preferLight(false);
      assert.equal(changes, 0);
      assert.equal(api.get().mode, mode);
      assert.equal(dataset.themeMode, mode);
      assert.equal(api.appearance().signalMode, mode);
      unsubscribe();
    }
  }
  theme.preferLight(true);
  api.set({ mode: 'system' });
  assert.equal(api.get().mode, 'dark');
  assert.equal(dataset.themeMode, 'dark');
  assert.equal(Object.hasOwn(dataset, 'desktopNext'), true);
  assert.deepEqual(normalizeAppearance({ style: 'next', mode: 'system' }), { style: 'next' });
});
