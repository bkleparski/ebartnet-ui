'use strict';

// Parse and apply exact-text edits proposed by a read-only delegate.
// Every edit is validated before anything is written; writes stay inside root.

const fs = require('node:fs');
const path = require('node:path');
const { Buffer } = require('node:buffer');
const { TextDecoder } = require('node:util');

const LIMITS = Object.freeze({
  inputBytes: 1024 * 1024,
  edits: 200,
  textBytes: 1024 * 1024,
  fileBytes: 2 * 1024 * 1024,
  pathLength: 512
});
const FIELDS = ['path', 'before', 'after'];
const BLOCKED_DIRS = new Set([
  '.git', 'node_modules', '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.husky',
  '.claude', '.codex', '.cursor', '.gemini', '.agents', '.windsurf', '.continue',
  '.roo', '.kiro', '.opencode', '.vscode', '.idea'
]);
const BLOCKED_FILES = new Set([
  '.gitmodules', '.gitattributes', 'agents.md', 'claude.md', 'gemini.md', '.mcp.json', '.cursorrules', '.windsurfrules',
  '.clinerules', 'opencode.json', '.aider.conf.yml', 'copilot-instructions.md',
  '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.gitconfig', 'credentials.json'
]);
const SECRET_NAME = /^\.env(?:rc)?(?:\.|$)|\.env$|^id_(?:rsa|dsa|ecdsa|ed25519)|\.(?:pem|key|p12|pfx|jks|keystore|ppk|gpg|asc|kdbx)$/;
const { O_RDONLY, O_WRONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

class EditError extends Error {}

function fail(message) {
  throw new EditError(message);
}

function label(index, rel) {
  return `Edycja #${index + 1} (${JSON.stringify(String(rel).slice(0, 120))})`;
}

function checkPath(rel) {
  if (rel.length === 0 || rel.length > LIMITS.pathLength) return 'ścieżka jest pusta lub za długa.';
  if (/[\p{C}\\]/u.test(rel)) return 'ścieżka zawiera niedozwolone znaki.';
  if (path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel) || /^[a-z]:/i.test(rel)) return 'ścieżki absolutne są zabronione.';
  const segments = rel.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return 'ścieżka musi być względna i znormalizowana (bez "." i "..").';
  }
  if (segments.some((segment) => /[. ]$/.test(segment))) return 'element ścieżki nie może kończyć się kropką ani spacją.';
  const lower = segments.map((segment) => segment.normalize('NFC').toLowerCase());
  const name = lower[lower.length - 1];
  const workflow = lower.some((segment, i) => segment === '.github' && ['workflows', 'actions'].includes(lower[i + 1]));
  if (workflow || lower.some((segment) => BLOCKED_DIRS.has(segment)) || BLOCKED_FILES.has(name) || SECRET_NAME.test(name)) {
    return 'ścieżka jest chroniona (repozytorium, CI, sekrety lub konfiguracja agentów).';
  }
  return null;
}

function checkEdits(edits) {
  if (!Array.isArray(edits) || edits.length === 0) fail('Lista edycji musi być niepustą tablicą.');
  if (edits.length > LIMITS.edits) fail(`Za dużo edycji (limit ${LIMITS.edits}).`);
  let total = 0;
  const spelling = new Map();
  const list = edits.map((edit, index) => {
    const shaped = edit && typeof edit === 'object' && !Array.isArray(edit)
      && Object.keys(edit).every((key) => FIELDS.includes(key))
      && FIELDS.every((key) => typeof edit[key] === 'string');
    if (!shaped) fail(`Edycja #${index + 1}: wymagane wyłącznie pola tekstowe path, before i after.`);
    const { path: rel, before, after } = edit;
    const where = label(index, rel);
    const pathError = checkPath(rel);
    if (pathError) fail(`${where}: ${pathError}`);
    if (before === after) fail(`${where}: edycja niczego nie zmienia.`);
    if (`${before}${after}`.includes('\0') || !before.isWellFormed() || !after.isWellFormed()) {
      fail(`${where}: treść edycji wygląda na binarną.`);
    }
    total += Buffer.byteLength(before) + Buffer.byteLength(after);
    if (total > LIMITS.textBytes) fail(`${where}: łączny rozmiar edycji przekracza limit.`);
    const key = rel.normalize('NFC').toLowerCase();
    if (spelling.has(key) && spelling.get(key) !== rel) fail(`${where}: ścieżka różni się od innej tylko zapisem liter.`);
    spelling.set(key, rel);
    return { path: rel, before, after };
  });
  list.forEach((edit, index) => {
    const parts = edit.path.normalize('NFC').toLowerCase().split('/');
    for (let i = 1; i < parts.length; i += 1) {
      if (spelling.has(parts.slice(0, i).join('/'))) fail(`${label(index, edit.path)}: ścieżka koliduje z innym edytowanym plikiem.`);
    }
  });
  return list;
}

function parseEdits(text) {
  if (typeof text !== 'string') fail('Odpowiedź z edycjami musi być tekstem.');
  if (Buffer.byteLength(text) > LIMITS.inputBytes) fail('Odpowiedź z edycjami jest za duża.');
  let body = text.replace(/^\uFEFF/, '').trim();
  const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/i.exec(body);
  if (fence) body = fence[1];
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    fail('Odpowiedź nie jest poprawnym JSON-em z edycjami.');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).join() !== 'edits') {
    fail('Oczekiwano obiektu JSON z jedynym polem "edits".');
  }
  return checkEdits(data.edits);
}

function inspect(base, rel, where) {
  const segments = rel.split('/');
  let current = base;
  for (const [i, segment] of segments.entries()) {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return { abs: path.join(base, ...segments), stat: null };
    if (stat.isSymbolicLink()) fail(`${where}: dowiązania symboliczne w ścieżce są zabronione.`);
    if (i < segments.length - 1 && !stat.isDirectory()) fail(`${where}: element ścieżki nie jest katalogiem.`);
    if (i === segments.length - 1) return { abs: current, stat };
  }
  return null;
}

function sameFile(a, b) {
  return a.isFile() && a.nlink === 1 && a.ino === b.ino && a.dev === b.dev;
}

function readTarget(base, rel, where) {
  const { abs, stat } = inspect(base, rel, where);
  const file = { rel, abs, where, stat, original: null, content: null };
  if (!stat) return file;
  if (!stat.isFile()) fail(`${where}: cel nie jest zwykłym plikiem.`);
  if (stat.nlink > 1) fail(`${where}: twarde dowiązania są zabronione.`);
  if (stat.size > LIMITS.fileBytes) fail(`${where}: plik jest za duży.`);
  let buffer;
  try {
    const fd = fs.openSync(abs, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      if (!sameFile(fs.fstatSync(fd), stat)) fail(`${where}: plik zmienił się podczas odczytu.`);
      buffer = fs.readFileSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (error instanceof EditError) throw error;
    fail(`${where}: nie można odczytać pliku (${error.code || 'błąd'}).`);
  }
  if (buffer.length > LIMITS.fileBytes) fail(`${where}: plik jest za duży.`);
  if (buffer.includes(0)) fail(`${where}: plik binarny nie może być edytowany.`);
  try {
    file.original = utf8.decode(buffer);
  } catch {
    fail(`${where}: plik nie jest poprawnym UTF-8.`);
  }
  file.content = file.original;
  return file;
}

function applyEdit(file, edit, where) {
  if (edit.before === '') {
    if (file.content !== null) fail(`${where}: pusty before jest dozwolony tylko dla nowego, nieistniejącego pliku.`);
    return edit.after;
  }
  if (file.content === null) fail(`${where}: plik nie istnieje.`);
  const at = file.content.indexOf(edit.before);
  if (at < 0) fail(`${where}: nie znaleziono tekstu before.`);
  if (file.content.indexOf(edit.before, at + 1) >= 0) fail(`${where}: tekst before występuje więcej niż raz.`);
  return file.content.slice(0, at) + edit.after + file.content.slice(at + edit.before.length);
}

function writeTarget(base, file) {
  try {
    if (!file.stat) {
      fs.mkdirSync(path.dirname(file.abs), { recursive: true });
      if (inspect(base, file.rel, file.where).stat) fail(`${file.where}: plik pojawił się podczas zapisu.`);
      fs.writeFileSync(file.abs, file.content, { flag: 'wx' });
      return;
    }
    const fd = fs.openSync(file.abs, O_WRONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      if (!sameFile(fs.fstatSync(fd), file.stat)) fail(`${file.where}: plik zmienił się przed zapisem.`);
      fs.ftruncateSync(fd, 0);
      fs.writeFileSync(fd, file.content);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (error instanceof EditError) throw error;
    fail(`${file.where}: zapis nie powiódł się (${error.code || 'błąd'}).`);
  }
}

function applyEdits(root, edits) {
  const list = checkEdits(edits);
  if (typeof root !== 'string' || !path.isAbsolute(root)) fail('Katalog docelowy musi być ścieżką absolutną.');
  let base;
  try {
    base = fs.realpathSync(root);
  } catch {
    fail('Katalog docelowy nie istnieje.');
  }
  if (!fs.statSync(base).isDirectory()) fail('Katalog docelowy nie jest katalogiem.');
  const files = new Map();
  list.forEach((edit, index) => {
    const where = label(index, edit.path);
    if (!files.has(edit.path)) files.set(edit.path, readTarget(base, edit.path, where));
    const file = files.get(edit.path);
    file.content = applyEdit(file, edit, where);
    if (Buffer.byteLength(file.content) > LIMITS.fileBytes) fail(`${where}: wynikowy plik jest za duży.`);
  });
  const changed = [...files.values()].filter((file) => file.content !== file.original);
  for (const file of changed) {
    if (file.stat && file.content === '') fail(`${file.where}: edycje nie mogą opróżnić istniejącego pliku.`);
  }
  for (const file of changed) writeTarget(base, file);
  return changed.map((file) => file.rel);
}

module.exports = { applyEdits, parseEdits };
