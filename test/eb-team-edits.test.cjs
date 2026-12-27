'use strict';

const assert = require('node:assert/strict');
const { Buffer } = require('node:buffer');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { applyEdits, parseEdits } = require('../resources/bin/eb-team-edits.cjs');

function withRoot(files, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eb-team-edits-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    return run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const edit = (rel, before, after) => ({ path: rel, before, after });

test('parseEdits accepts bare JSON and one json fence', () => {
  const json = JSON.stringify({ edits: [edit('lib/a.js', 'x', 'y')] });
  assert.deepEqual(parseEdits(json), [edit('lib/a.js', 'x', 'y')]);
  assert.deepEqual(parseEdits(`\n\`\`\`json\n${json}\n\`\`\`\n`), [edit('lib/a.js', 'x', 'y')]);
  const withFenceInside = JSON.stringify({ edits: [edit('README.md', '```js', '```ts')] });
  assert.equal(parseEdits(`\`\`\`json\n${withFenceInside}\n\`\`\``)[0].after, '```ts');
});

test('parseEdits rejects prose, extra fields, wrong types and oversized input without echoing it', () => {
  const json = JSON.stringify({ edits: [edit('a.js', 'x', 'y')] });
  const rejected = [
    `Oto poprawki: ${json}`,
    `\`\`\`json\n${json}\n\`\`\`\n\`\`\`json\n${json}\n\`\`\``,
    JSON.stringify({ edits: [edit('a.js', 'x', 'y')], note: 'SEKRET-123' }),
    JSON.stringify({ edits: [{ ...edit('a.js', 'x', 'y'), mode: 'delete' }] }),
    JSON.stringify({ edits: [{ path: 'a.js', before: 'x', after: 1 }] }),
    JSON.stringify({ edits: [] }),
    JSON.stringify([edit('a.js', 'x', 'y')]),
    `{"edits":"SEKRET-123"`,
    JSON.stringify({ edits: [edit('a.js', 'x', 'y'.repeat(1024 * 1024))] })
  ];
  for (const text of rejected) {
    assert.throws(() => parseEdits(text), (error) => {
      assert.doesNotMatch(error.message, /SEKRET-123/);
      return true;
    });
  }
  assert.throws(() => parseEdits(42), /tekstem/);
});

test('protected, absolute and traversal paths are rejected', () => {
  const paths = [
    '/etc/passwd', 'C:/x.js', 'C:\\x.js', '../x.js', 'a/../../x.js', './a.js', 'a//b.js', 'a/', 'a\\b.js',
    '.git/config', 'sub/.GIT/hooks/pre-commit', '.github/workflows/ci.yml', '.github/actions/x/action.yml',
    '.env', 'app/.env.local', '.envrc', 'prod.env', 'id_rsa', 'keys/id_ed25519', 'certs/server.pem', 'tls.key',
    '.claude/settings.json', '.codex/config.toml', '.vscode/tasks.json', 'AGENTS.md', 'docs/CLAUDE.md', '.mcp.json',
    '.github/copilot-instructions.md', '.npmrc', '.g\u200Cit/config', 'a\0b.js', 'file.', 'dir /a.js', 'x'.repeat(600)
  ];
  withRoot({}, (root) => {
    for (const rel of paths) {
      assert.throws(() => applyEdits(root, [edit(rel, '', 'x')]), /Edycja #1/, rel);
    }
    assert.deepEqual(fs.readdirSync(root), []);
  });
});

test('applies sequential edits, creates new files and returns changed relative paths', () => {
  withRoot({ 'lib/a.js': 'const a = 1;\nconst b = 2;\n' }, (root) => {
    const changed = applyEdits(root, [
      edit('lib/a.js', 'const a = 1;', 'const a = 10;'),
      edit('lib/a.js', 'const a = 10;\nconst b = 2;', 'const a = 10;\nconst b = 20;'),
      edit('lib/new/deep.js', '', 'export {};\n'),
      edit('lib/new/deep.js', 'export {};', 'module.exports = {};')
    ]);
    assert.deepEqual(changed, ['lib/a.js', 'lib/new/deep.js']);
    assert.equal(read(root, 'lib/a.js'), 'const a = 10;\nconst b = 20;\n');
    assert.equal(read(root, 'lib/new/deep.js'), 'module.exports = {};\n');
  });
});

test('replacement text is literal and BOM is preserved', () => {
  withRoot({ 'a.txt': '\uFEFFhello world' }, (root) => {
    applyEdits(root, [edit('a.txt', 'world', "$& $' $1")]);
    assert.equal(read(root, 'a.txt'), "\uFEFFhello $& $' $1");
  });
});

test('edits that cancel out are not written or reported', () => {
  withRoot({ 'a.js': 'one' }, (root) => {
    const before = fs.statSync(path.join(root, 'a.js')).mtimeMs;
    assert.deepEqual(applyEdits(root, [edit('a.js', 'one', 'two'), edit('a.js', 'two', 'one')]), []);
    assert.equal(fs.statSync(path.join(root, 'a.js')).mtimeMs, before);
  });
});

test('one invalid edit blocks every write', () => {
  withRoot({ 'a.js': 'alpha', 'b.js': 'beta beta' }, (root) => {
    const cases = [
      [edit('a.js', 'alpha', 'ALPHA'), edit('b.js', 'gamma', 'x')],
      [edit('a.js', 'alpha', 'ALPHA'), edit('b.js', 'beta', 'x')],
      [edit('a.js', 'alpha', 'ALPHA'), edit('b.js', '', 'x')],
      [edit('a.js', 'alpha', 'ALPHA'), edit('missing.js', 'x', 'y')],
      [edit('a.js', 'alpha', 'ALPHA'), edit('new.js', '', 'x'), edit('new.js', '', 'y')],
      [edit('a.js', 'alpha', 'ALPHA'), edit('a.js', 'alpha', 'again')]
    ];
    for (const edits of cases) {
      assert.throws(() => applyEdits(root, edits), /Edycja #/);
      assert.equal(read(root, 'a.js'), 'alpha');
      assert.equal(read(root, 'b.js'), 'beta beta');
      assert.equal(fs.existsSync(path.join(root, 'new.js')), false);
    }
  });
});

test('overlapping matches count as ambiguous', () => {
  withRoot({ 'a.txt': 'aaa' }, (root) => {
    assert.throws(() => applyEdits(root, [edit('a.txt', 'aa', 'b')]), /więcej niż raz/);
  });
});

test('error messages never include file contents', () => {
  withRoot({ 'a.js': 'SEKRET-123' }, (root) => {
    assert.throws(() => applyEdits(root, [edit('a.js', 'SEKRET-1234', 'x')]), (error) => {
      assert.match(error.message, /nie znaleziono/);
      assert.doesNotMatch(error.message, /SEKRET/);
      return true;
    });
  });
});

test('symlinks anywhere in the path and hardlinks are rejected', () => {
  withRoot({ 'real/a.js': 'x', 'b.js': 'y' }, (root) => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'eb-team-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'target.js'), 'x');
      fs.symlinkSync(outside, path.join(root, 'linkdir'));
      fs.symlinkSync(path.join(outside, 'target.js'), path.join(root, 'link.js'));
      fs.linkSync(path.join(root, 'b.js'), path.join(root, 'hard.js'));
      assert.throws(() => applyEdits(root, [edit('linkdir/target.js', 'x', 'z')]), /symboliczne/);
      assert.throws(() => applyEdits(root, [edit('linkdir/new.js', '', 'z')]), /symboliczne/);
      assert.throws(() => applyEdits(root, [edit('link.js', 'x', 'z')]), /symboliczne/);
      assert.throws(() => applyEdits(root, [edit('hard.js', 'y', 'z')]), /twarde/);
      assert.equal(fs.readFileSync(path.join(outside, 'target.js'), 'utf8'), 'x');
      assert.deepEqual(fs.readdirSync(outside), ['target.js']);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

test('binary, invalid UTF-8, directories and oversized files are rejected', () => {
  withRoot({ 'bin.dat': Buffer.from([0x61, 0x00, 0x62]), 'latin.txt': Buffer.from([0x61, 0xff]), 'dir/x.js': 'x' }, (root) => {
    fs.writeFileSync(path.join(root, 'big.txt'), 'a'.repeat(2 * 1024 * 1024 + 1));
    assert.throws(() => applyEdits(root, [edit('bin.dat', 'a', 'b')]), /binarny/);
    assert.throws(() => applyEdits(root, [edit('latin.txt', 'a', 'b')]), /UTF-8/);
    assert.throws(() => applyEdits(root, [edit('dir', 'a', 'b')]), /zwykłym plikiem/);
    assert.throws(() => applyEdits(root, [edit('dir/x.js/y.js', '', 'b')]), /nie jest katalogiem/);
    assert.throws(() => applyEdits(root, [edit('big.txt', 'a', 'b')]), /za duży/);
    assert.throws(() => applyEdits(root, [edit('new.txt', '', 'a\0b')]), /binarną/);
  });
});

test('no deletion, no-op edits, case collisions and path conflicts are rejected', () => {
  withRoot({ 'a.js': 'only' }, (root) => {
    assert.throws(() => applyEdits(root, [edit('a.js', 'only', '')]), /opróżnić/);
    assert.throws(() => applyEdits(root, [edit('a.js', 'only', 'only')]), /niczego/);
    assert.throws(() => applyEdits(root, [edit('new.js', '', '')]), /niczego/);
    assert.throws(() => applyEdits(root, [edit('A.js', 'only', 'x'), edit('a.js', 'only', 'y')]), /zapisem liter/);
    assert.throws(() => applyEdits(root, [edit('n.js', '', 'x'), edit('n.js/b.js', '', 'y')]), /koliduje/);
    assert.equal(read(root, 'a.js'), 'only');
  });
});

test('root must be an existing absolute directory', () => {
  withRoot({ 'file.txt': 'x' }, (root) => {
    assert.throws(() => applyEdits('relative/root', [edit('a.js', '', 'x')]), /absolutną/);
    assert.throws(() => applyEdits(path.join(root, 'missing'), [edit('a.js', '', 'x')]), /nie istnieje/);
    assert.throws(() => applyEdits(path.join(root, 'file.txt'), [edit('a.js', '', 'x')]), /nie jest katalogiem/);
    assert.throws(() => applyEdits(root, []), /niepustą tablicą/);
  });
});
