'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');

const PROFILE = /^[a-f0-9]{32}$/;
const WORKSPACE = /^[a-zA-Z0-9_-]{1,64}$/;

function workspaceKey(entry) {
  return entry && typeof entry.id === 'string' && WORKSPACE.test(entry.id)
    && Number.isSafeInteger(entry.createdAt) && entry.createdAt >= 0
    ? (entry.id === 'default' ? 'default' : entry.id + ':' + entry.createdAt)
    : null;
}

class BrowserProfiles {
  constructor(userData, sessionData) {
    this.file = path.join(userData, 'workspace-browser-profiles.json');
    this.partitions = path.join(sessionData, 'Partitions');
  }

  load() {
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!Array.isArray(saved)) throw Error('Nieprawidłowy rejestr profili.');
      const profiles = new Map(saved);
      const ids = [...profiles.values()];
      if (profiles.size !== saved.length || ids.some(id => typeof id !== 'string' || !PROFILE.test(id))
          || new Set(ids).size !== ids.length) throw Error('Nieprawidłowe przypisania profili przeglądarki.');
      return profiles;
    } catch (error) {
      // eslint-disable-next-line preserve-caught-error -- Keep app-data filesystem paths out of IPC errors.
      if (error.code !== 'ENOENT') throw Error('Nie można odczytać przypisań profili przeglądarki.');
      return new Map();
    }
  }

  inspect(workspace, library) {
    const row = library.find(entry => entry?.id === workspace);
    const key = workspaceKey(row);
    if (!key) throw Error('Brak obszaru roboczego w bibliotece aplikacji.');
    const profiles = this.load();
    if (profiles.has(key)) return { key, id: profiles.get(key) };
    const legacy = row.browserProfile;
    if (typeof legacy === 'string' && PROFILE.test(legacy) && ![...profiles.values()].includes(legacy)) {
      const partition = fs.lstatSync(path.join(this.partitions, 'edex-browser-' + legacy), { bigint: true, throwIfNoEntry: false });
      if (partition?.isDirectory()) return { key, legacy, identity: partition.dev + ':' + partition.ino };
    }
    return { key };
  }

  assign(candidate) {
    const profiles = this.load();
    if (profiles.has(candidate.key)) {
      const assigned = profiles.get(candidate.key);
      if (candidate.legacy && candidate.legacy !== assigned) throw Error('Profil został już przypisany.');
      return assigned;
    }
    if (candidate.legacy && [...profiles.values()].includes(candidate.legacy)) {
      throw Error('Ten istniejący profil należy już do innego obszaru.');
    }
    const id = candidate.legacy || randomBytes(16).toString('hex');
    profiles.set(candidate.key, id);
    const temporary = this.file + '.' + randomUUID();
    try {
      fs.writeFileSync(temporary, JSON.stringify([...profiles]), { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, this.file);
    } finally { fs.rmSync(temporary, { force: true }); }
    return id;
  }
}

module.exports = { BrowserProfiles };
