'use strict';

const { app, BrowserWindow, Menu, nativeTheme } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const output = process.cwd();
async function until(fn, reason) {
  for (let n = 0; n < 180; n++) {
    const value = await fn();
    if (value) return value;
    await delay(40);
  }
  assert.fail(reason);
}
app.on('browser-window-created', (_e, win) => { win.show = () => win.showInactive(); });
async function check() {
  assert.equal(app.isPackaged, true);
  assert.match(app.getPath('userData'), /^\/tmp\/eb-signal-preview-[a-zA-Z0-9]+\/userData$/);
  assert.equal(app.commandLine.getSwitchValue('host-resolver-rules'), 'MAP * ~NOTFOUND');
  await app.whenReady();
  const hud = await until(() => BrowserWindow.getAllWindows().find(w => w.isVisible()), 'visible HUD');
  hud.webContents.setBackgroundThrottling(false);
  const js = code => hud.webContents.executeJavaScript(code);
  await until(() => js('!!window.workbenchUi && !document.getElementById("workspaceAdd").hidden'), 'HUD initialized');
  assert.equal(hud.webContents.getLastWebPreferences().sandbox, true);
  assert.equal(hud.contentView.children.length, 0);
  assert.equal(await js('window.themeApi.get().style'), 'signal');
  assert.equal(await js('document.getElementById("workspaceAddDuty").textContent'), 'Dyżur');
  console.log('PASS isolated empty profile, Signal, no auto-open, no service adapters');
  const menu = Menu.getApplicationMenu().items.find(i => i.label === 'Widok').submenu.items;
  const click = label => menu.find(i => i.label === label).click();
  click('Signal · Systemowy');
  await until(() => js('window.themeApi.get().mode === "system"'), 'system mode');
  for (const mode of ['dark','light']) {
    nativeTheme.themeSource = mode;
    await delay(350);
    console.log('theme', mode, nativeTheme.shouldUseDarkColors,
      await js(`[themeApi.get().mode, document.documentElement.dataset.themeMode, matchMedia('(prefers-color-scheme: light)').matches]`));
    await until(() =>
      js('document.documentElement.dataset.themeMode === "' + mode + '"'), 'system responds');
    click('Terminy · Dane przykładowe');
    const sample = await until(() => BrowserWindow.getAllWindows().find(w => w !== hud && w.isVisible()), 'preview');
    assert.equal(sample.webContents.getLastWebPreferences().sandbox, true);
    assert.notEqual(sample.webContents.session, hud.webContents.session);
    const page = code => sample.webContents.executeJavaScript(code);
    await until(() => page('document.documentElement.dataset.themeMode === "' + mode + '"'), 'sample mode');
    const frame = () => page('document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true)))))');
    sample.webContents.setBackgroundThrottling(false);
    for (const width of [802,360]) for (const zoom of [1,1.25]) {
      sample.setContentSize(width,760);
      sample.webContents.setZoomFactor(zoom);
      await frame();
      const info = await page(`(() => {
        const q = s => document.querySelector(s);
        const cols = row => [...row.children].map(c=>c.getBoundingClientRect().x);
        const css = getComputedStyle(document.body);
        return {width:innerWidth,overflow:document.documentElement.scrollWidth-innerWidth,
          loaded:document.fonts.check('400 12px "Geist Mono"'),font:css.fontSize,bg:css.backgroundColor,
          label:q('header').innerText.includes('Dane przykładowe'),columns:cols(q('.columns')),
          rows:[...document.querySelectorAll('article')].map(cols)};
      })()`);
      assert.ok(Math.abs(info.width - width/zoom) <= 1);
      assert.equal(info.overflow,0);
      assert.equal(info.bg,mode === 'dark' ? 'rgb(17, 17, 20)' : 'rgb(255, 255, 255)');
      assert.ok(info.label && info.loaded && info.font === '12px');
      assert.equal(info.rows.length,3);
      if (width === 802) {
        assert.equal(new Set(info.columns).size,4);
        for (const row of info.rows) assert.deepEqual(row,info.columns);
      }
      const label = 'sample-' + mode + '-' + width + '-' + zoom*100;
      fs.writeFileSync(path.join(output,label + '.png'), (await sample.webContents.capturePage()).toPNG());
      await page('document.querySelectorAll("details").forEach(d => d.open=true)');
      await frame();
      assert.equal(await page('document.querySelectorAll("details[open]").length'),3);
      assert.equal(await page('document.documentElement.scrollWidth-innerWidth'),0);
      await page('document.querySelectorAll("details").forEach(d => d.open=false)');
      console.log('PASS',label,JSON.stringify(info));
    }
    sample.destroy();
  }
  assert.equal(hud.contentView.children.length,0);
  await js("document.getElementById('workspaceAdd').click()");
  await until(() => js("!document.getElementById('workspaceAddMenu').hidden"), 'menu opened');
  await js("document.getElementById('workspaceAddDuty').click()");
  const contents = await until(() => hud.contentView.children[0]?.webContents, 'isolated Duty');
  await until(() => contents.getURL().endsWith('/test/signal/index.html') && !contents.isLoading(), 'local file');
  assert.ok(contents.getURL().startsWith('file:///'));
  assert.equal(contents.getLastWebPreferences().sandbox, true);
  assert.equal(await contents.executeJavaScript("document.querySelectorAll('form, input').length"), 0);
  assert.equal(await contents.executeJavaScript("document.querySelector('header').innerText.includes('Dane przykładowe')"), true);
  assert.notEqual(contents.session, hud.webContents.session);
  await assert.rejects(contents.session.fetch('https://outside.invalid/'));
  console.log('PASS 8/8 Signal sample, automatic dark/light, + Duty local file only, no login, no OpenBot');
  hud.close();
}
check().catch(error => { console.error(error); app.exit(1); });
