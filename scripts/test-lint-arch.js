import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import * as espree from 'espree';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STAGE0_FILES = [
  'lib/errors.js',
  'lib/fs-safe.js',
  'lib/wire-protocol.js',
  'scripts/lint-arch.js',
  'scripts/test-wire-protocol.js',
  'scripts/test-fs-safe.js',
  'scripts/test-lint-arch.js',
  'scripts/test-subprocess-real.js'
];

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-lint-arch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['scripts', 'lib', 'cli', 'dist']) fs.mkdirSync(path.join(root, dir));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  fs.copyFileSync(path.join(ROOT, 'scripts/lint-arch.js'), path.join(root, 'scripts/lint-arch.js'));
  fs.copyFileSync(path.join(ROOT, 'dist/agent-cloud.wasm'), path.join(root, 'dist/agent-cloud.wasm'));
  fs.copyFileSync(path.join(ROOT, 'dist/pvac.wasm'), path.join(root, 'dist/pvac.wasm'));
  if (process.platform !== 'win32') {
    fs.chmodSync(path.join(root, 'dist/agent-cloud.wasm'), 0o644);
    fs.chmodSync(path.join(root, 'dist/pvac.wasm'), 0o644);
  }
  const exports = Object.fromEntries(
    ['.', ...Array.from({ length: 10 }, (_, i) => `./export-${i}`)].map(key => [key, './index.js'])
  );
  const pkg = {
    type: 'module',
    exports,
    bin: { octra: './cli/cloud.js', 'octra-cli': './cli/cloud.js', 'git-remote-octra': './cli/cloud.js' }
  };
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg));
  fs.writeFileSync(
    path.join(root, 'index.js'),
    "export const url = 'https://example.invalid';\n" +
      'export function run(fn) {\n' +
      '  try { return fn(); }\n' +
      '  catch (err) { return String(err); }\n' +
      '}\n'
  );
  fs.writeFileSync(path.join(root, 'cli/cloud.js'), '#!/usr/bin/env node\nexport const ok = true;\n');
  return root;
}

function runLint(root) {
  const result = spawnSync(process.execPath, [path.join(root, 'scripts/lint-arch.js')], {
    cwd: root,
    encoding: 'utf8',
    timeout: 15000
  });
  return { status: result.status, output: `${result.stdout || ''}${result.stderr || ''}`, error: result.error };
}

function expectViolations(t, mutate, patterns) {
  const root = makeFixture(t);
  mutate(root);
  const result = runLint(root);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1, result.output);
  for (const pattern of patterns) assert.match(result.output, pattern);
}

test('lint-arch accepts a clean minimal ESM fixture', t => {
  const result = runLint(makeFixture(t));
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /lint-arch OK .*0 violations/);
});

test('lint-arch catches bare, empty, fake-void, unused, and destructured-unused catches', t => {
  expectViolations(
    t,
    root => {
      fs.writeFileSync(
        path.join(root, 'lib/catches.js'),
        'export function a(fn) { try { fn(); } catch {} }\n' +
          'export function b(fn) { try { fn(); } catch (_) {} }\n' +
          'export function c(fn) { try { fn(); } catch (e) { void e; } }\n' +
          "export function d(fn) { try { fn(); } catch (e) { String('unused'); } }\n" +
          "export function e(fn) { try { fn(); } catch ({ message }) { String('unused'); } }\n"
      );
    },
    [
      /catch without error binding forbidden/,
      /empty catch forbidden/,
      /fake void catch forbidden/,
      /unused catch error binding forbidden/
    ]
  );
});

test('lint-arch catches line comments, em-dashes, en-dashes, and prose semicolons', t => {
  const emDash = String.fromCharCode(0x2014);
  const enDash = String.fromCharCode(0x2013);
  expectViolations(
    t,
    root => {
      fs.writeFileSync(
        path.join(root, 'lib/comments.js'),
        `// forbidden\nexport const dash = '${emDash}';\nexport const en = '${enDash}';\nexport const msg = 'scan incomplete; retry';\n`
      );
      fs.writeFileSync(path.join(root, 'README.md'), `Hello; world ${emDash} ${enDash}\n`);
    },
    [
      /line comment forbidden in source/,
      /em-dash forbidden in source/,
      /en-dash forbidden in source/,
      /prose semicolon forbidden in source string/,
      /em-dash forbidden in README\.md:1/,
      /en-dash forbidden in README\.md:1/,
      /prose semicolon forbidden in README\.md:1/
    ]
  );
});

test('lint-arch catches forbidden .mjs files and source files over 400 lines', t => {
  expectViolations(
    t,
    root => {
      fs.writeFileSync(path.join(root, 'lib/legacy.mjs'), 'export const legacy = true;\n');
      fs.writeFileSync(
        path.join(root, 'lib/large.js'),
        Array.from({ length: 401 }, (_, i) => `export const value${i} = ${i};`).join('\n')
      );
    },
    [/forbidden \.mjs file remains/, /line cap exceeded: lib\/large\.js has 401 lines \(max 400\)/]
  );
});

test('lint-arch catches circular imports', t => {
  expectViolations(
    t,
    root => {
      fs.writeFileSync(path.join(root, 'lib/a.js'), "import './b.js';\nexport const a = 1;\n");
      fs.writeFileSync(path.join(root, 'lib/b.js'), "import './a.js';\nexport const b = 2;\n");
    },
    [/circular import: lib\/a\.js -> lib\/b\.js -> lib\/a\.js/]
  );
});

test('lint-arch catches direct pure-module I/O imports', t => {
  expectViolations(
    t,
    root => {
      fs.writeFileSync(path.join(root, 'lib/errors.js'), "import fs from 'node:fs';\nexport const io = fs;\n");
    },
    [/forbidden I\/O import "node:fs" in pure module lib\/errors\.js/]
  );
});

test('lint-arch catches transitive pure-module I/O imports', t => {
  expectViolations(
    t,
    root => {
      fs.writeFileSync(path.join(root, 'lib/errors.js'), "import { value } from './helper.js';\nexport { value };\n");
      fs.writeFileSync(
        path.join(root, 'lib/helper.js'),
        "export async function value() { return import('node:child_process'); }\n"
      );
    },
    [/pure module lib\/errors\.js transitively imports "node:child_process" via lib\/helper\.js/]
  );
});

test('lint-arch catches runtime dependencies', t => {
  expectViolations(
    t,
    root => {
      const file = path.join(root, 'package.json');
      const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
      pkg.dependencies = { example: '1.0.0' };
      fs.writeFileSync(file, JSON.stringify(pkg));
    },
    [/package\.json must have 0 runtime dependencies, found: example/]
  );
});

test('lint-arch catches WASM SHA-256 drift', t => {
  expectViolations(
    t,
    root => {
      fs.writeFileSync(path.join(root, 'dist/agent-cloud.wasm'), Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1]));
      fs.writeFileSync(path.join(root, 'dist/pvac.wasm'), Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1]));
    },
    [/dist\/agent-cloud\.wasm SHA-256 drift:/, /dist\/pvac\.wasm SHA-256 drift:/]
  );
});

test('Stage 0 library files stay within 400 lines and all deliverables avoid forbidden source style', () => {
  for (const rel of STAGE0_FILES) {
    const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    if (rel.startsWith('lib/')) {
      const lines = raw.split('\n').length - (raw.endsWith('\n') ? 1 : 0);
      assert.ok(lines <= 400, `${rel} has ${lines} lines`);
    }
    const source = raw.startsWith('#!') ? `\n${raw.slice(raw.indexOf('\n') + 1)}` : raw;
    const ast = espree.parse(source, { ecmaVersion: 2024, sourceType: 'module', comment: true });
    assert.equal(ast.comments.filter(comment => comment.type === 'Line').length, 0, `${rel} has a line comment`);
    assert.equal(raw.includes('\u2014'), false, `${rel} has an em-dash`);
  }
});

test('ESLint and Prettier pass on all Stage 0 modules and new test suites', () => {
  for (const [tool, args] of [
    ['eslint', STAGE0_FILES.filter(file => file !== 'scripts/test-subprocess-real.js' || fs.existsSync(path.join(ROOT, file)))],
    [
      'prettier',
      [
        '--check',
        ...STAGE0_FILES.filter(file => file !== 'scripts/test-subprocess-real.js' || fs.existsSync(path.join(ROOT, file)))
      ]
    ]
  ]) {
    const result = spawnSync(path.join(ROOT, 'node_modules', '.bin', tool), args, {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30000
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, `${tool} failed:\n${result.stdout || ''}${result.stderr || ''}`);
  }
});
