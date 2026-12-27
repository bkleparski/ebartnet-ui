'use strict';

const fs = require('node:fs');
const path = require('node:path');

const maxIds = 4096;
const maxBytes = 1024 * 1024;
const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(value);

function valid(record) {
  if (!record || !Number.isSafeInteger(record.cursor) || record.cursor < 0 ||
      typeof record.gap !== 'boolean' || !Array.isArray(record.ids) ||
      record.ids.length > Math.min(record.cursor, maxIds) || !record.ids.every(token)) return false;
  const ids = new Set(record.ids);
  if (ids.size !== record.ids.length) return false;
  if (record.version === 1) return Object.keys(record).length === 4;
  return record.version === 2 && Object.keys(record).length === 5 &&
    Array.isArray(record.uncertainIds) && record.uncertainIds.length <= ids.size &&
    new Set(record.uncertainIds).size === record.uncertainIds.length &&
    record.uncertainIds.every(id => ids.has(id));
}

function checkPrivate(stat) {
  if (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
    throw new Error('Duty storage must be private');
  }
}

function writerLock(file, DatabaseSync) {
  function locked() {
    return Object.assign(new Error('Duty writer lock unavailable'), { code: 'DUTY_LOCKED' });
  }
  try {
    fs.closeSync(fs.openSync(file, 'wx', 0o600));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  // Old writers use a directory at this same path. Leave it intact.
  // Never unlink the SQLite inode, even after a crash.
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0) throw locked();
  checkPrivate(stat);
  const database = new DatabaseSync(file);
  try {
    // No SQL data is written. SQLite holds the OS writer lock until close
    // or process exit, including SIGKILL.
    database.exec('BEGIN IMMEDIATE');
    return database;
  } catch (error) {
    database.close();
    if (error.errcode === 5 || error.errcode === 6) throw locked();
    throw error;
  }
}

function dutyCheckpoints(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
    throw new Error('Supply an absolute private synthetic Duty directory');
  }
  function checkDirectory() {
    if (fs.realpathSync(directory) !== directory) throw new Error('Non-canonical Duty directory');
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory()) throw new Error('Missing Duty directory');
    checkPrivate(stat);
  }
  checkDirectory();
  const { DatabaseSync } = require('node:sqlite');

  function filename(account) {
    // Encode the alias so distinct aliases also stay distinct on case-insensitive volumes.
    if (!token(account)) throw new Error('Invalid synthetic Duty account alias');
    return path.join(directory, Buffer.from(account).toString('hex') + '.json');
  }

  function read(file) {
    let descriptor;
    try {
      descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    try {
      const stat = fs.fstatSync(descriptor);
      checkPrivate(stat);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) throw new Error('Invalid Duty file');
      const buffer = Buffer.alloc(stat.size + 1);
      const size = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
      if (size !== stat.size) throw new Error('Incomplete Duty file read');
      const record = JSON.parse(buffer.toString('utf8', 0, size));
      if (!valid(record)) throw new Error('Invalid Duty checkpoint');
      return {
        cursor: record.cursor, ids: record.ids, gap: record.gap,
        ...(record.uncertainIds?.length ? { uncertainIds: record.uncertainIds } : {})
      };
    } finally {
      fs.closeSync(descriptor);
    }
  }

  return {
    get(account) {
      checkDirectory();
      return read(filename(account));
    },
    save(account, previous, next) {
      checkDirectory();
      const file = filename(account);
      const record = { ...next, version: 2, uncertainIds: next.uncertainIds ?? [] };
      if (!valid(record)) throw new Error('Invalid next Duty checkpoint');
      const lock = writerLock(file + '.lock', DatabaseSync);
      const temporary = file + '.next';
      try {
        if (JSON.stringify(read(file)) !== JSON.stringify(previous)) throw new Error('Stale Duty checkpoint');
        // A killed writer can leave an uncommitted file. Only the lock holder
        // may remove it, and the checkpoint remains authoritative.
        fs.rmSync(temporary, { force: true });
        const descriptor = fs.openSync(temporary, 'wx', 0o600);
        try {
          fs.writeFileSync(descriptor, JSON.stringify(record) + '\n');
          fs.fsyncSync(descriptor);
        } finally {
          fs.closeSync(descriptor);
        }
        fs.renameSync(temporary, file);
        const parent = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
        try {
          fs.fsyncSync(parent);
        } finally {
          fs.closeSync(parent);
        }
      } finally {
        try {
          fs.rmSync(temporary, { force: true });
        } finally {
          lock.close();
        }
      }
    }
  };
}

module.exports = { dutyCheckpoints, token };
