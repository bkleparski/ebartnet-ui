'use strict';

const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { initializeAddonStorage, snapshotPackage, scanPackage } = require('./browser-addon-package');

const ENTRY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const EXTENSION_ID = /^[a-p]{32}$/;
const MAX_ADDONS = 16;

class BrowserAddons {
  constructor(userData, profileId, extensions) {
    this.userData = userData;
    this.profileId = profileId;
    this.directory = path.join(userData, 'browser-addons', profileId);
    this.extensions = extensions;
    this.records = new Map();
    this.browsers = new Set();
    this.ready = this.restore().catch(() => {
      this.unavailable = true;
    });
    this.pending = this.ready;
  }

  async restore() {
    await initializeAddonStorage(this.userData, this.profileId);
    const entries = await fs.readdir(this.directory, { withFileTypes: true });
    for (const entry of entries.filter(item => item.isDirectory() && ENTRY_ID.test(item.name)).slice(0, MAX_ADDONS)) {
      const record = { id: entry.name, name: 'Dodatek', version: '', digest: '', enabled: false };
      try {
        const reviewed = await scanPackage(this.file(record, 'package'), 'restore');
        const { digest, enabled } = reviewed.state;
        if (!/^[0-9a-f]{64}$/.test(digest) || typeof enabled !== 'boolean') continue;
        record.digest = digest;
        if (reviewed.digest !== digest) throw Error('Pakiet zmienił się od chwili potwierdzenia uprawnień.');
        Object.assign(record, { name: reviewed.name, version: reviewed.version, key: reviewed.key, popup: reviewed.popup });
        if (this.duplicate(reviewed)) throw Error('Powielony dodatek.');
        if (enabled) await this.load(record);
      } catch {
        record.error = 'Nie można uruchomić zatwierdzonej kopii. Dodaj pakiet ponownie.';
      }
      this.records.set(record.id, record);
    }
  }

  file(record, relative) { return path.join(this.directory, record.id, relative); }

  run(operation) {
    const next = this.pending.then(() => {
      if (this.unavailable) throw Error('Magazyn dodatków tego profilu jest niedostępny.');
      return operation();
    });
    this.pending = next.catch(() => {});
    return next;
  }

  publicList() {
    return [...this.records.values()].map(({ id, name, version, enabled, popup, error }) => ({
      id, name, version, enabled, popup: Boolean(enabled && popup), error: error || ''
    }));
  }

  list() { return this.run(() => this.publicList()); }

  duplicate({ digest, key }) {
    return [...this.records.values()].some(record => record.digest === digest || (key && record.key === key));
  }

  async verify(record) {
    const snapshot = await scanPackage(this.file(record, 'package'));
    if (snapshot.digest !== record.digest) throw Error('Pakiet zmienił się od chwili potwierdzenia uprawnień.');
    return snapshot;
  }

  async persist(record, enabled) {
    const temporary = this.file(record, 'state-' + randomUUID() + '.tmp');
    try {
      await fs.writeFile(temporary, JSON.stringify({ digest: record.digest, enabled }), { mode: 0o600, flag: 'wx' });
      await fs.rename(temporary, this.file(record, 'state.json'));
    } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
  }

  async load(record, assertCurrent = () => {}) {
    assertCurrent();
    let extension;
    try {
      extension = await this.extensions.loadExtension(this.file(record, 'package'), { allowFileAccess: false });
    } catch { throw Error('Electron nie mógł załadować dodatku w tym profilu.'); }
    try {
      assertCurrent();
      if (!EXTENSION_ID.test(extension.id)) throw Error('Nieprawidłowy identyfikator dodatku.');
    } catch (error) {
      this.extensions.removeExtension(extension.id);
      await this.resetPages();
      throw error;
    }
    record.extensionId = extension.id;
    record.enabled = true;
    record.error = '';
  }

  install(select, confirm, assertCurrent) {
    return this.run(async () => {
      assertCurrent();
      if (this.records.size >= MAX_ADDONS) throw Error('Osiągnięto limit dodatków w tym profilu.');
      const source = await select();
      assertCurrent();
      if (!source) return this.publicList();
      const record = { id: randomUUID(), enabled: false };
      const directory = this.file(record, '');
      await fs.mkdir(directory, { mode: 0o700 });
      try {
        const reviewed = await snapshotPackage(source, directory);
        if (this.duplicate(reviewed)) throw Error('Ten dodatek już znajduje się w tym profilu.');
        assertCurrent();
        if (!await confirm(reviewed)) return this.publicList();
        Object.assign(record, { digest: reviewed.digest, name: reviewed.name, version: reviewed.version,
          key: reviewed.key, popup: reviewed.popup });
        await this.verify(record);
        await this.load(record, assertCurrent);
        await this.persist(record, true);
        this.records.set(record.id, record);
        return this.publicList();
      } finally {
        if (!this.records.has(record.id)) {
          if (record.enabled) await this.unload(record);
          await fs.rm(directory, { recursive: true, force: true });
        }
      }
    });
  }

  setEnabled(id, enabled, confirm, assertCurrent) {
    return this.run(async () => {
      assertCurrent();
      const record = this.records.get(id);
      if (!record || typeof enabled !== 'boolean') throw Error('Nieprawidłowy dodatek lub stan.');
      if (enabled === record.enabled) return this.publicList();
      if (enabled) {
        const reviewed = await this.verify(record);
        assertCurrent();
        if (!await confirm(reviewed)) return this.publicList();
        await this.verify(record);
        await this.load(record, assertCurrent);
        try { await this.persist(record, true); } catch (error) { await this.unload(record); throw error; }
      } else {
        if (!await confirm(record)) return this.publicList();
        assertCurrent();
        await this.persist(record, false);
        await this.unload(record);
      }
      return this.publicList();
    });
  }

  async unload(record) {
    this.extensions.removeExtension(record.extensionId);
    record.enabled = false;
    record.extensionId = undefined;
    // Unloading does not stop scripts that already registered DOM listeners.
    await this.resetPages();
  }

  async resetPages() {
    await Promise.all([...this.browsers].map(browser => browser.resetAddonPages()));
  }

  popup(id, assertCurrent) {
    return this.run(() => {
      assertCurrent();
      const record = this.records.get(id);
      if (!record?.enabled || !record.popup || !EXTENSION_ID.test(record.extensionId)
          || !this.extensions.getExtension(record.extensionId)) throw Error('Dodatek nie ma dostępnego panelu.');
      return { title: record.name, url: 'chrome-extension://' + record.extensionId + '/' + record.popup };
    });
  }
}

module.exports = { BrowserAddons };
