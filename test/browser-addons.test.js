'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { BrowserAddons } = require('../src/main/browser-addons');
const { readManifest, initializeAddonStorage } = require('../src/main/browser-addon-package');
const { openBrowserExternally } = require('../src/main/browser-address');

const manifest = {
  manifest_version: 3, name: 'Fikcyjny dodatek', version: '1.0',
  permissions: ['storage'], optional_permissions: ['tabs'],
  host_permissions: ['https://example.test/*'], optional_host_permissions: ['https://optional.test/*'],
  content_scripts: [{ matches: ['http://127.0.0.1/*'], js: ['script.js'] }],
  action: { default_popup: 'panel/index.html' }
};
const extensionId = 'a'.repeat(32);
const current = () => {};

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'edex-addons-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  await fs.mkdir(path.join(source, 'panel'), { recursive: true });
  const putManifest = value => fs.writeFile(path.join(source, 'manifest.json'), JSON.stringify(value));
  await putManifest(manifest);
  await fs.writeFile(path.join(source, 'script.js'), 'document.documentElement.dataset.fixture = "true";');
  await fs.writeFile(path.join(source, 'panel', 'index.html'), '<title>Fikcyjny panel</title>');
  function profile(name) {
    const profileId = name.padEnd(32, '0');
    const directory = path.join(root, 'browser-addons', profileId);
    const loaded = new Map();
    const events = [];
    const exports = {
      async loadExtension(folder, options) {
        const copy = JSON.parse(await fs.readFile(path.join(folder, 'manifest.json'), 'utf8'));
        events.push(['load', folder, options, copy]);
        loaded.set(extensionId, { id: extensionId });
        return loaded.get(extensionId);
      },
      removeExtension(id) { events.push(['unload', id]); loaded.delete(id); },
      getExtension(id) { return loaded.get(id); }
    };
    return { directory, addons: new BrowserAddons(root, profileId, exports), events };
  }
  return { root, source, putManifest, profile };
}

test('permission review includes optional requests and content-script hosts and refuses local access', () => {
  assert.throws(() => readManifest(Buffer.from('{"name":"first","name":"second"}')), /powielony klucz/);
  const read = value => readManifest(Buffer.from(JSON.stringify(value)));
  const review = read(manifest);
  for (const value of ['storage', 'tabs', 'https://example.test/*', 'https://optional.test/*', 'http://127.0.0.1/*']) {
    assert(review.review.includes(value), value);
  }
  assert.equal(review.popup, 'panel/index.html');
  for (const field of ['permissions', 'optional_permissions']) {
    const { review: details } = read({ ...manifest, [field]: ['tabs', 'webRequest'] });
    assert.match(details, /tabs:.*adresy i tytuły kart/);
    assert.match(details, /webRequest:.*dane żądań do dozwolonych hostów/);
  }
  for (const unsafe of [
    { permissions: ['nativeMessaging'] },
    { optional_permissions: ['debugger'] },
    { optional_host_permissions: ['file:///*'] },
    { host_permissions: ['<all_urls>'] },
    ...['world', 'all_frames', 'match_about_blank', 'match_origin_as_fallback'].map(key => ({
      content_scripts: [{ ...manifest.content_scripts[0], [key]: key === 'world' ? 'MAIN' : true }]
    })),
    { content_scripts: [{ matches: ['file:///*'] }] },
    { manifest_version: 2 }
  ]) assert.throws(() => read({ ...manifest, ...unsafe }));
  assert.equal(read({ ...manifest, action: { default_popup: '../index.html' } }).popup, '');
});

test('install waits for consent and uses the reviewed snapshot independently for each profile', async t => {
  const { source, profile, putManifest } = await fixture(t);
  const a = profile('a');
  const b = profile('b');
  assert.deepEqual(await a.addons.install(() => source, () => false, current), []);
  assert.deepEqual(a.events, []);
  const [record] = await a.addons.install(() => source, async reviewed => {
    assert.deepEqual(a.events, []);
    assert.deepEqual(reviewed.manifest.permissions, ['storage']);
    await putManifest({ ...manifest, permissions: ['cookies'] });
    return true;
  }, current);
  assert.deepEqual(a.events[0][2], { allowFileAccess: false });
  assert.deepEqual(a.events[0][3].permissions, ['storage']);
  assert.notEqual(a.events[0][1], source);
  assert.deepEqual(await b.addons.list(), []);
  assert.deepEqual(b.events, []);
  assert.equal((await a.addons.popup(record.id, current)).url, 'chrome-extension://' + extensionId + '/panel/index.html');
  const restored = profile('a');
  assert.equal((await restored.addons.list())[0].enabled, true);
  assert.deepEqual(restored.events[0][3].permissions, ['storage']);
});

test('rejects a symbolic link in the source or its parent path', async t => {
  const { root, source, profile } = await fixture(t);
  const { addons, events } = profile('a');
  const linkedParent = path.join(root, 'linked-parent');
  await fs.symlink(root, linkedParent);
  await assert.rejects(addons.install(() => path.join(linkedParent, 'source'), () => true, current), /dowiązania/);
  await fs.symlink(path.join(source, 'script.js'), path.join(source, 'linked.js'));
  await assert.rejects(addons.install(() => source, () => true, current), /dowiązanie/);
  assert.deepEqual(events, []);
});

test('rejects a different allowed manifest in the managed copy after approval', async t => {
  const { source, profile } = await fixture(t);
  const { addons, events, directory } = profile('a');
  await assert.rejects(addons.install(() => source, async () => {
    const [id] = await fs.readdir(directory);
    const destination = path.join(directory, id, 'package', 'manifest.json');
    await fs.writeFile(destination, JSON.stringify({ ...manifest, permissions: ['storage', 'tabs'] }));
    return true;
  }, current), /zmienił się/);
  assert.deepEqual(events, []);
  assert.deepEqual(await fs.readdir(directory), []);
});

test('restoring refuses a managed package whose parent is accessible to other users', async t => {
  const { source, profile } = await fixture(t);
  const { addons, directory } = profile('a');
  const [{ id }] = await addons.install(() => source, () => true, current);
  await fs.chmod(path.join(directory, id), 0o755);
  const restored = profile('a');
  const [record] = await restored.addons.list();
  assert.equal(record.enabled, false);
  assert.match(record.error, /zatwierdzonej kopii/);
  assert.deepEqual(restored.events, []);
});

test('Linux rejects writable ancestors unless sticky protects the owned child', {
  skip: process.platform !== 'linux'
}, async t => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'edex-addons-posix-'));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'user-data');
  await fs.mkdir(root, { mode: 0o700 });
  const profile = 'a'.repeat(32);
  for (const mode of [0o720, 0o702, 0o777]) {
    await fs.chmod(parent, mode);
    await assert.rejects(initializeAddonStorage(root, profile), /Katalog nadrzędny/);
    assert.equal((await fs.stat(parent)).mode & 0o7777, mode);
  }
  await fs.chmod(parent, 0o1777);
  await initializeAddonStorage(root, profile);
  assert.equal((await fs.stat(parent)).mode & 0o7777, 0o1777);
});

test('macOS refuses ACL write grants on the store and ancestors while preserving harmless ACLs', {
  skip: process.platform !== 'darwin'
}, async t => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'edex-addons-acl-'));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'user-data');
  const profile = 'a'.repeat(32);
  const addons = path.join(root, 'browser-addons');
  await fs.mkdir(root, { mode: 0o700 });
  const acl = (target, operation, rule) => execFileSync('/bin/chmod', [operation, rule, target]);
  const deny = 'everyone deny delete';
  acl(parent, '+a', deny);
  try { await initializeAddonStorage(root, profile); }
  finally { acl(parent, '-a', deny); }
  for (const target of [parent, root, addons]) {
    const grant = 'everyone allow add_file,delete_child';
    acl(target, '+a', grant);
    try {
      await assert.rejects(initializeAddonStorage(root, profile), /ACL pozwala/);
      assert.equal((await fs.stat(target)).mode & 0o777, 0o700);
    } finally { acl(target, '-a', grant); }
  }
  await initializeAddonStorage(root, profile);
});

test('disable cancellation preserves live pages; acceptance resets every browser of only that profile', async t => {
  const { source, profile } = await fixture(t);
  const a = profile('a');
  const b = profile('b');
  const reset = [];
  a.addons.browsers.add({ resetAddonPages: () => reset.push('visible') });
  a.addons.browsers.add({ resetAddonPages: () => reset.push('hidden') });
  b.addons.browsers.add({ resetAddonPages: () => reset.push('other profile') });
  const [{ id }] = await a.addons.install(() => source, () => true, current);
  assert.equal((await a.addons.setEnabled(id, false, () => false, current))[0].enabled, true);
  assert.deepEqual(reset, []);
  assert.equal((await a.addons.setEnabled(id, false, () => true, current))[0].enabled, false);
  assert.deepEqual(reset, ['visible', 'hidden']);
  assert.equal(a.events.at(-1)[0], 'unload');
  assert.deepEqual(b.events, []);
  const restored = profile('a');
  assert.equal((await restored.addons.list())[0].enabled, false);
  assert.deepEqual(restored.events, []);
  await a.addons.setEnabled(id, true, () => true, current);
  assert.equal(a.events.at(-1)[0], 'load');
});

test('external opening requires the displayed address, consent, and the same page after consent', async () => {
  const opened = [];
  const shell = { async openExternal(url) { opened.push(url); } };
  const expected = 'https://example.test/path?q=1';
  const page = { isDestroyed: () => false, getURL: () => expected };
  let active = page;
  const open = (displayedUrl, confirm) => openBrowserExternally(() => active, displayedUrl, confirm, shell);
  const unexpected = () => assert.fail('unexpected confirmation');
  await assert.rejects(open('https://different.test/', unexpected), /Adres strony/);
  await open(expected, url => {
    assert.equal(url, expected);
    return false;
  });
  assert.deepEqual(opened, []);
  await assert.rejects(open(expected, () => { active = { ...page }; return true; }), /Karta lub adres/);
  let liveUrl = expected;
  active = { ...page, getURL: () => liveUrl };
  await assert.rejects(open(expected, () => { liveUrl = 'https://different.test/'; return true; }), /Karta lub adres/);
  for (const url of ['file:///tmp/fixture', 'https://' + 'fake:fake@example.test', 'chrome-extension://example/popup.html']) {
    active = { ...page, getURL: () => url };
    await assert.rejects(open(url, unexpected), /HTTP/);
  }
  active = { ...page, isDestroyed: () => true };
  await assert.rejects(open(expected, unexpected), /HTTP/);
  assert.deepEqual(opened, []);
  active = page;
  await open(expected, url => url === expected);
  assert.deepEqual(opened, [expected]);
});
