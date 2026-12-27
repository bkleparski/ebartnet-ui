'use strict';

const fs = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { promisify } = require('node:util');

const execute = promisify(execFile);
const MANIFEST_LIMIT = 128 * 1024;
const UNSAFE_TEXT = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;
const MANIFEST_KEYS = new Set([
  'manifest_version', 'name', 'short_name', 'description', 'version', 'version_name', 'minimum_chrome_version',
  'default_locale', 'icons', 'key', 'permissions', 'optional_permissions', 'host_permissions',
  'optional_host_permissions', 'content_scripts', 'action', 'background', 'web_accessible_resources',
  'externally_connectable'
]);
const ALLOWED_PERMISSIONS = new Set(['activeTab', 'storage', 'scripting', 'tabs', 'webRequest']);
let helper;

async function filesystem(operation, ...args) {
  if (!['darwin', 'linux'].includes(process.platform)) throw Error('Ten system nie udostępnia bezpiecznego odczytu dodatków.');
  if (process.platform === 'darwin') {
    try { await execute('/usr/bin/xcode-select', ['-p'], { timeout: 5000 }); }
    catch { throw Error('Do bezpiecznego odczytu dodatków wymagane są narzędzia wiersza poleceń macOS z Pythonem 3.'); }
  }
  helper ??= fs.readFile(path.join(__dirname, 'browser-addon-fs.py'), 'utf8');
  let result;
  try {
    const { stdout } = await execute('/usr/bin/python3', ['-I', '-S', '-B', '-c', await helper, operation, ...args], {
      maxBuffer: 256 * 1024, timeout: 40_000, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }
    });
    result = JSON.parse(stdout);
  } catch { throw Error('Systemowy Python 3 nie mógł bezpiecznie odczytać dodatku.'); }
  if (result.error) throw Error(result.error);
  return result;
}

function strings(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 200
      || value.some(item => typeof item !== 'string' || !item || item.length > 512 || UNSAFE_TEXT.test(item))) {
    throw Error('Nieprawidłowa lub zbyt długa deklaracja w manifeście.');
  }
  return value;
}

function parseManifest(text) {
  const manifest = JSON.parse(text);
  // A single set of keys keeps the reviewed JSON and Chromium's interpretation aligned.
  const scopes = [];
  let previous;
  for (const [token] of text.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]:,]/gs)) {
    if (token === '{') scopes.push(new Set());
    else if (token === '[') scopes.push(null);
    else if (token === '}' || token === ']') scopes.pop();
    else if (token === ':') {
      const key = JSON.parse(previous);
      const scope = scopes.at(-1);
      if (scope.has(key)) throw Error('Manifest ma powielony klucz.');
      scope.add(key);
    }
    previous = token;
  }
  return manifest;
}

function readManifest(data) {
  if (data.length > MANIFEST_LIMIT) throw Error('Manifest dodatku jest zbyt duży.');
  const manifest = parseManifest(data.toString('utf8').replace(/^\uFEFF/, ''));
  if (!manifest || manifest.manifest_version !== 3 || typeof manifest.name !== 'string'
      || !manifest.name.trim() || manifest.name.length > 160 || UNSAFE_TEXT.test(manifest.name)
      || typeof manifest.version !== 'string' || !/^\d{1,5}(\.\d{1,5}){0,3}$/.test(manifest.version)) {
    throw Error('Wymagany jest manifest rozpakowanego dodatku Manifest V3.');
  }

  const unsupportedField = Object.keys(manifest).find(key => !MANIFEST_KEYS.has(key));
  if (unsupportedField) throw Error('Manifest zawiera nieobsługiwane pole.');
  const permissions = strings(manifest.permissions);
  const optionalPermissions = strings(manifest.optional_permissions);
  if (manifest.content_scripts?.some?.(script => script.world && script.world !== 'ISOLATED'
      || script.all_frames || script.match_about_blank || script.match_origin_as_fallback)) {
    throw Error('Skrypty w świecie MAIN, we wszystkich ramkach lub w ramkach z dziedziczeniem adresu nie są obsługiwane.');
  }
  const matches = (entries, key) => {
    if (entries === undefined) return [];
    if (!Array.isArray(entries) || entries.length > 200) throw Error('Nieprawidłowa deklaracja hostów.');
    return entries.flatMap(entry => strings(entry?.[key]));
  };
  const hostGroups = {
    'Dostęp do hostów': strings(manifest.host_permissions),
    'Opcjonalne hosty': strings(manifest.optional_host_permissions),
    'Skrypty na stronach': matches(manifest.content_scripts, 'matches'),
    'Strony dostępne dla zasobów dodatku': matches(manifest.web_accessible_resources, 'matches'),
    'Połączenia od stron': strings(manifest.externally_connectable?.matches)
  };
  const externalIds = strings(manifest.externally_connectable?.ids);
  const unsupported = [...permissions, ...optionalPermissions].find(permission => !ALLOWED_PERMISSIONS.has(permission));
  if (unsupported) throw Error('Nieobsługiwane uprawnienie dodatku: ' + unsupported);
  if (Object.values(hostGroups).flat().some(host => !/^(?:https?|\*):\/\/[^/]+\/.*$/.test(host))) {
    throw Error('Dozwolone są wyłącznie hosty HTTP(S). Dostęp do plików lokalnych jest wyłączony.');
  }
  if (manifest.key !== undefined && (typeof manifest.key !== 'string'
      || !/^[\w+/]+=*$/.test(manifest.key) || manifest.key.length > 8192)) throw Error('Nieprawidłowy klucz dodatku.');
  const declaredPopup = manifest.action?.default_popup;
  const popup = typeof declaredPopup === 'string' && declaredPopup.length <= 512
    && declaredPopup.split('/').every(part => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..') ? declaredPopup : '';
  const review = Object.entries({
    Uprawnienia: permissions,
    'Opcjonalne uprawnienia': optionalPermissions,
    ...hostGroups,
    'Połączenia od rozszerzeń': externalIds
  }).map(([label, values]) => label + ': ' + (values.length ? [...new Set(values)].join(', ') : 'brak')).join('\n\n');
  if (review.length > 5500) throw Error('Lista uprawnień jest zbyt długa, aby wyświetlić ją w całości.');
  const requested = new Set([...permissions, ...optionalPermissions]);
  const notes = [
    'Obsługiwane uprawnienia: ' + [...ALLOWED_PERMISSIONS].join(', ') + '.',
    requested.has('activeTab')
      ? 'activeTab: tymczasowy dostęp do aktywnej karty po działaniu użytkownika, jeśli Electron obsługuje dany mechanizm.' : '',
    requested.has('scripting')
      ? 'scripting: dodatek może programowo uruchamiać skrypty na stronach, do których uzyskał dostęp, także w ich ramkach i w kontekście strony, jeśli Electron obsługuje dany tryb.' : '',
    requested.has('tabs') ? 'tabs: dodatek może odczytywać adresy i tytuły kart tego profilu.' : '',
    requested.has('webRequest') ? 'webRequest: dodatek może obserwować dane żądań do dozwolonych hostów.' : '',
    manifest.content_scripts?.length
      ? 'Skrypty z manifestu wykonują się w odizolowanym środowisku, w głównym dokumencie pasujących stron.' : ''
  ].filter(Boolean);
  return { manifest, name: manifest.name, version: manifest.version, popup, review: [review, ...notes].join('\n\n'),
    key: manifest.key ? createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex') : '' };
}

async function inspectPackage(operation, directory, ...args) {
  const snapshot = await filesystem(operation, directory, ...args);
  const review = readManifest(Buffer.from(snapshot.manifest, 'base64'));
  return { ...review, popup: snapshot.popupPresent ? review.popup : '', digest: snapshot.digest, state: snapshot.state };
}

const initializeAddonStorage = (userData, profileId) => filesystem('init', userData, profileId);
const snapshotPackage = (source, destination) => inspectPackage('copy', source, destination);
const scanPackage = (directory, ...args) => inspectPackage('check', directory, ...args);

module.exports = { initializeAddonStorage, snapshotPackage, scanPackage, readManifest };
