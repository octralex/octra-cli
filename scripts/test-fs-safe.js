import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AuthError,
  BridgeError,
  CryptoError,
  IoError,
  ProtocolError,
  ValidationError,
  isTransientNetworkError
} from '../lib/errors.js';
import { killProcessGroup, readWalletFile, readWasmUpgradePayload, removeIfExists, writeAtomic } from '../lib/fs-safe.js';

const WASM_PATH = fileURLToPath(new URL('../dist/agent-cloud.wasm', import.meta.url));
const EXPECTED_WASM_SHA256 = 'b9a40c865741e13373b56b8e043d2a00462557fbadb07715dea46123c0e13fdf';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-fs-safe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === 'ESRCH') return false;
    throw err;
  }
}

async function waitFor(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(20);
  }
  assert.fail(`condition not met within ${timeoutMs}ms`);
}

test('removeIfExists handles missing files, files, directories, and recursive removal', t => {
  const dir = tempDir(t);
  const missing = path.join(dir, 'missing');
  assert.equal(removeIfExists(missing), false);
  assert.equal(removeIfExists(''), false);
  const file = path.join(dir, 'file');
  fs.writeFileSync(file, 'data');
  assert.equal(removeIfExists(file), true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(removeIfExists(file), false);
  const nested = path.join(dir, 'nested');
  fs.mkdirSync(path.join(nested, 'child'), { recursive: true });
  fs.writeFileSync(path.join(nested, 'child', 'file'), 'data');
  assert.equal(removeIfExists(nested, { recursive: true }), true);
  assert.equal(fs.existsSync(nested), false);
});

test('removeIfExists rethrows EISDIR as IoError with the original cause', t => {
  const dir = tempDir(t);
  const target = path.join(dir, 'directory');
  fs.mkdirSync(target);
  assert.throws(
    () => removeIfExists(target),
    err => {
      assert.ok(err instanceof IoError);
      assert.equal(err.code, 'ERR_IO');
      assert.ok(['EISDIR', 'EPERM'].includes(err.cause?.code), `unexpected code: ${err.cause?.code}`);
      return true;
    }
  );
  assert.equal(fs.existsSync(target), true);
});

test(
  'removeIfExists rethrows a real read-only-parent EACCES error',
  { skip: typeof process.getuid === 'function' && process.getuid() === 0 },
  t => {
    const dir = tempDir(t);
    const parent = path.join(dir, 'locked');
    const target = path.join(parent, 'file');
    fs.mkdirSync(parent);
    fs.writeFileSync(target, 'data');
    fs.chmodSync(parent, 0o500);
    try {
      assert.throws(
        () => removeIfExists(target),
        err => {
          assert.ok(err instanceof IoError);
          assert.equal(err.code, 'ERR_IO');
          assert.equal(err.cause?.code, 'EACCES');
          return true;
        }
      );
      assert.equal(fs.existsSync(target), true);
    } finally {
      fs.chmodSync(parent, 0o700);
    }
  }
);

test('killProcessGroup kills a detached parent and sleeping grandchild and ignores only ESRCH', async t => {
  const dir = tempDir(t);
  const pidFile = path.join(dir, 'grandchild.pid');
  const source = `
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(process.argv[1], String(child.pid));
    setInterval(() => {}, 1000);
  `;
  const parent = spawn(process.execPath, ['-e', source, pidFile], { detached: true, stdio: ['ignore', 'ignore', 'ignore'] });
  const exited = new Promise((resolve, reject) => {
    parent.once('exit', resolve);
    parent.once('error', reject);
  });
  let grandchildPid = null;
  try {
    await waitFor(() => {
      if (!fs.existsSync(pidFile)) return false;
      const value = fs.readFileSync(pidFile, 'utf8').trim();
      if (!/^\d+$/.test(value)) return false;
      grandchildPid = Number(value);
      return grandchildPid > 0;
    });
    assert.equal(processExists(parent.pid), true);
    assert.equal(processExists(grandchildPid), true);
    assert.equal(killProcessGroup(parent.pid, 'SIGKILL'), true);
    await exited;
    await waitFor(() => !processExists(parent.pid) && !processExists(grandchildPid));
    assert.equal(processExists(parent.pid), false);
    assert.equal(processExists(grandchildPid), false);
    assert.equal(killProcessGroup(parent.pid, 'SIGKILL'), false);
  } finally {
    if (processExists(parent.pid)) killProcessGroup(parent.pid, 'SIGKILL');
    if (grandchildPid && processExists(grandchildPid)) process.kill(grandchildPid, 'SIGKILL');
  }
  for (const pid of [1, 0, -5, true, 'not-a-pid']) {
    assert.throws(() => killProcessGroup(pid), ValidationError);
  }
  assert.throws(
    () => killProcessGroup(process.pid, 'OCTRA_INVALID_SIGNAL'),
    err => {
      assert.ok(err instanceof IoError);
      assert.equal(err.cause?.code, 'ERR_UNKNOWN_SIGNAL');
      return true;
    }
  );
});

test('writeAtomic writes mode 0600 atomically and cleans temporary files on directory failure', t => {
  const dir = tempDir(t);
  const target = path.join(dir, 'secure', 'value.json');
  writeAtomic(target, 'first');
  assert.equal(fs.readFileSync(target, 'utf8'), 'first');
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(target)).mode & 0o777, 0o700);
  writeAtomic(target, 'second');
  assert.equal(fs.readFileSync(target, 'utf8'), 'second');
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  const occupied = path.join(dir, 'occupied');
  fs.mkdirSync(occupied);
  fs.writeFileSync(path.join(occupied, 'child'), 'data');
  assert.throws(() => writeAtomic(occupied, 'cannot replace a directory'));
  assert.deepEqual(
    fs.readdirSync(dir).filter(name => name.endsWith('.tmp')),
    []
  );
  assert.deepEqual(
    fs.readdirSync(path.dirname(target)).filter(name => name.endsWith('.tmp')),
    []
  );
  assert.equal(fs.readFileSync(path.join(occupied, 'child'), 'utf8'), 'data');
});

test('readWasmUpgradePayload verifies the pinned WASM and rejects invalid binary versions', t => {
  const dir = tempDir(t);
  const payload = readWasmUpgradePayload(WASM_PATH);
  const bytes = fs.readFileSync(WASM_PATH);
  assert.equal(payload.sha256, EXPECTED_WASM_SHA256);
  assert.equal(payload.byteLength, bytes.length);
  assert.equal(payload.bytes.length, bytes.length);
  assert.equal(Buffer.from(payload.codeB64, 'base64').equals(bytes), true);
  assert.equal(payload.fallbackOu, Math.max(200000, payload.codeB64.length * 16 + 4096));
  const text = path.join(dir, 'not-wasm.bin');
  fs.writeFileSync(text, 'this is not wasm');
  assert.throws(() => readWasmUpgradePayload(text), ValidationError);
  const wrongVersion = path.join(dir, 'wrong-version.wasm');
  fs.writeFileSync(wrongVersion, Buffer.from([0, 0x61, 0x73, 0x6d, 2, 0, 0, 0]));
  assert.throws(() => readWasmUpgradePayload(wrongVersion), ValidationError);
});

test('readWalletFile blocks prototype-pollution account names and validates account existence', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'wallet.json');
  const wallet = {
    main: { address: 'oct-main', private_key: 'test-only' },
    backup: { address: 'oct-backup', private_key: 'test-only-backup' }
  };
  fs.writeFileSync(file, JSON.stringify(wallet));
  assert.deepEqual(readWalletFile(file, 'main'), wallet.main);
  assert.deepEqual(readWalletFile(file), wallet);
  for (const account of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(() => readWalletFile(file, account), ValidationError);
  }
  assert.throws(() => readWalletFile(file, 'missing'), ValidationError);
  assert.equal({}.polluted, undefined);
});

test('isTransientNetworkError recognizes network failures and preserves security error failures', () => {
  for (const err of [
    Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }),
    Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
    Object.assign(new Error('aborted'), { name: 'AbortError' }),
    { status: 429 },
    { status: 503 },
    new Error('fetch failed')
  ]) {
    assert.equal(isTransientNetworkError(err), true);
  }
  for (const err of [
    new CryptoError('ETIMEDOUT'),
    new ValidationError('HTTP 503'),
    new ProtocolError('ECONNRESET'),
    new AuthError('AbortError'),
    new BridgeError('fetch failed'),
    new IoError('wrapper', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) }),
    new Error('validation failed'),
    { status: 400 },
    null,
    'ETIMEDOUT'
  ]) {
    assert.equal(isTransientNetworkError(err), false);
  }
});
