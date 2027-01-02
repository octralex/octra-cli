import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ensure } from './crypto-kdf.js';
import { errorMessage, IoError, ValidationError } from './errors.js';
import { defaultStateDir, ensureDirSecure, readBufferNoFollow, readBufferNoFollowIfExists } from './fs-safe.js';
import { removeIfExists, writeDurable } from './fs-safe.js';
import { isLocalWorkspaceId, MAX_LOCAL_STORE_BYTES, parseOuterEnvelope } from './local-store-format.js';
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = ms => Atomics.wait(SLEEP_ARR, 0, 0, Math.max(1, ms));
const IN_PROC_QUEUES = new Map();
export const localWorkspacesDir = (stateDir = defaultStateDir()) => path.join(stateDir, 'workspaces');
export function localWorkspaceDir(workspaceId, stateDir = defaultStateDir()) {
  ensure(isLocalWorkspaceId(workspaceId), 'invalid local workspace ID');
  return path.join(localWorkspacesDir(stateDir), workspaceId.slice(6));
}
export function ensureLocalWorkspaceDir(workspaceId, stateDir = defaultStateDir()) {
  return ensureDirSecure(path.join(ensureDirSecure(localWorkspacesDir(stateDir), 0o700), workspaceId.slice(6)), 0o700);
}
export function localStorePaths(workspaceId, stateDir = defaultStateDir()) {
  const dir = localWorkspaceDir(workspaceId, stateDir);
  const storePath = path.join(dir, 'store.enc.json');
  const bakPath = path.join(dir, 'store.enc.json.bak');
  const gradLockPath = path.join(dir, 'graduation.lock');
  return {
    dir,
    storePath,
    bakPath,
    lockPath: path.join(dir, 'store.lock'),
    gradPath: path.join(dir, 'graduation.json'),
    gradLockPath
  };
}
async function withProcessQueue(key, fn, { timeoutMs = 5000, onTimeout } = {}) {
  let entry = IN_PROC_QUEUES.get(key);
  if (!entry) IN_PROC_QUEUES.set(key, (entry = { held: false, waiters: [] }));
  if (entry.held) {
    if (timeoutMs === 0) throw onTimeout ? onTimeout() : new IoError(`lock contention on ${key}`);
    await new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: null };
      if (Number.isFinite(timeoutMs) && timeoutMs >= 0) {
        waiter.timer = setTimeout(() => {
          const idx = entry.waiters.indexOf(waiter);
          if (idx >= 0) entry.waiters.splice(idx, 1);
          let err;
          try {
            err = onTimeout ? onTimeout() : new IoError(`lock contention on ${key}`);
          } catch (cause) {
            err = cause;
          }
          reject(err);
        }, timeoutMs);
      }
      entry.waiters.push(waiter);
    });
  } else entry.held = true;
  try {
    return await fn();
  } finally {
    const next = entry.waiters.shift();
    if (next) {
      if (next.timer) clearTimeout(next.timer);
      next.resolve();
    } else {
      entry.held = false;
      if (IN_PROC_QUEUES.get(key) === entry) IN_PROC_QUEUES.delete(key);
    }
  }
}
function readLockPayload(lockPath) {
  const res = readBufferNoFollowIfExists(lockPath, { maxBytes: 16384 });
  if (!res.exists) return { exists: false, data: null, stat: null };
  try {
    return { exists: true, data: JSON.parse(res.bytes.toString('utf8')), stat: res.stat };
  } catch (err) {
    return { exists: true, data: null, stat: res.stat, parseError: errorMessage(err) };
  }
}
function createLockTemp(lockPath, payload) {
  const tmp = `${lockPath}.${process.pid}.${payload.nonce}.tmp`;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(tmp, flags, 0o600);
  let ok = false;
  try {
    if (!fs.fstatSync(fd).isFile()) throw new IoError(`refusing non-regular lock temp file: ${tmp}`);
    fs.writeFileSync(fd, JSON.stringify(payload) + '\n');
    if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
    ok = true;
    return tmp;
  } finally {
    fs.closeSync(fd);
    if (!ok) removeIfExists(tmp);
  }
}
function lockContentionMessage(lockPath, hint) {
  const { data } = readLockPayload(lockPath);
  const info = data
    ? `held by pid ${data.pid} on host "${data.host || 'unknown'}" since ${data.started_at || 'unknown'}`
    : `held by another process (${lockPath})`;
  return `lock contention (${info}). if no octra process is running, recover with: ${hint}`;
}
function prepLock(abs) {
  ensureDirSecure(path.dirname(abs), 0o700);
  const nonce = crypto.randomBytes(12).toString('hex');
  const tmp = createLockTemp(abs, { pid: process.pid, started_at: new Date().toISOString(), host: os.hostname(), nonce });
  return { nonce, tmp };
}
function tryLink(tmp, abs, deadline, hint) {
  try {
    fs.linkSync(tmp, abs);
    return true;
  } catch (err) {
    if (err?.code !== 'EEXIST') throw new IoError(`failed to acquire lock ${abs}: ${errorMessage(err)}`, { cause: err });
    if (Date.now() >= deadline) throw new IoError(lockContentionMessage(abs, hint));
    return false;
  }
}
function releaseOwnedLock(abs, nonce) {
  const cur = readLockPayload(abs);
  if (cur.exists && cur.data?.nonce === nonce) removeIfExists(abs);
}
export async function withFileLock(lockPath, fn, { timeoutMs = 5000, pollMs = 25, recoveryHint = '' } = {}) {
  const [abs, hint, deadline] = [
    path.resolve(lockPath),
    recoveryHint || 'octra workspace unlock-store --state',
    Date.now() + Math.max(0, Number(timeoutMs))
  ];
  const run = async () => {
    const { nonce, tmp } = prepLock(abs);
    let acquired = false;
    try {
      while (!(acquired = tryLink(tmp, abs, deadline, hint))) await sleep(pollMs);
    } finally {
      removeIfExists(tmp);
    }
    try {
      return await fn();
    } finally {
      if (acquired) releaseOwnedLock(abs, nonce);
    }
  };
  return withProcessQueue(abs, run, { timeoutMs, onTimeout: () => new IoError(lockContentionMessage(abs, hint)) });
}
export function withFileLockSync(lockPath, fn, { timeoutMs = 5000, pollMs = 25, recoveryHint = '' } = {}) {
  const [abs, hint] = [path.resolve(lockPath), recoveryHint || 'octra workspace unlock-store --state'];
  const [deadline, { nonce, tmp }] = [Date.now() + Math.max(0, Number(timeoutMs)), prepLock(abs)];
  let acquired = false;
  try {
    while (!(acquired = tryLink(tmp, abs, deadline, hint))) sleepSync(pollMs);
  } finally {
    removeIfExists(tmp);
  }
  try {
    return fn();
  } finally {
    if (acquired) releaseOwnedLock(abs, nonce);
  }
}
function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    return (process.kill(pid, 0), true);
  } catch (err) {
    return err?.code === 'ESRCH' ? false : err?.code === 'EPERM' ? true : null;
  }
}
const LOCK_OWNED_FILES = {
  'store.lock': ['store.enc.json', 'store.enc.json.bak'],
  'state.lock': ['settings.json', 'workspaces.json', 'config.json']
};
function removeDeadOwnerTemps(lockPath, pid) {
  const [dir, base] = [path.dirname(lockPath), path.basename(lockPath)];
  const prefixes = [base, ...(LOCK_OWNED_FILES[base] || [])].map(name => `${name}.${pid}.`);
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    throw new IoError(`failed to scan lock directory ${dir}: ${errorMessage(err)}`, { cause: err });
  }
  return entries.filter(n => n.endsWith('.tmp') && prefixes.some(p => n.startsWith(p)) && removeIfExists(path.join(dir, n)))
    .length;
}
export async function recoverStaleLock(lockPath, { force = false } = {}) {
  const abs = path.resolve(lockPath);
  return withProcessQueue(abs, async () => {
    const info = readLockPayload(abs);
    if (!info.exists) return { ok: true, existed: false, removed: false, lock_path: abs };
    if (!info.data || typeof info.data !== 'object') {
      if (!force)
        throw new IoError(`corrupt lock file at ${abs}. re-run with --force after confirming no octra process is active`);
      removeIfExists(abs);
      return { ok: true, existed: true, removed: true, forced: true, lock_path: abs };
    }
    const { pid, host = '', nonce = '', started_at = '' } = info.data;
    const sameHost = host === os.hostname();
    if (!sameHost && !force)
      throw new IoError(
        `lock belongs to another host "${host || 'unknown'}" (pid ${pid}). pass --force only if that host is stopped`
      );
    if (sameHost) {
      const alive = isPidAlive(Number(pid));
      if (alive === true) throw new IoError(`refusing to remove lock held by live process pid ${pid} (started ${started_at})`);
      if (alive === null && !force) throw new IoError(`cannot confirm whether pid ${pid} is stopped. stop it or pass --force`);
    }
    const recheck = readLockPayload(abs);
    if (!recheck.exists) return { ok: true, existed: false, removed: false, lock_path: abs };
    if (recheck.stat?.ino !== info.stat?.ino || (nonce && recheck.data?.nonce !== nonce))
      throw new IoError('lock changed during recovery check. retry');
    removeIfExists(abs);
    const cleanedTemps = Number.isSafeInteger(Number(pid)) && Number(pid) > 0 ? removeDeadOwnerTemps(abs, Number(pid)) : 0;
    return { ok: true, existed: true, removed: true, pid, host, cleaned_temps: cleanedTemps, lock_path: abs };
  });
}
export function readStoreFile(filePath) {
  const { bytes, stat } = readBufferNoFollow(filePath, { maxBytes: MAX_LOCAL_STORE_BYTES });
  return { envelope: parseOuterEnvelope(bytes), bytes, stat };
}
export function readStoreFileIfExists(filePath) {
  const res = readBufferNoFollowIfExists(filePath, { maxBytes: MAX_LOCAL_STORE_BYTES });
  const empty = { exists: false, envelope: null, bytes: null, stat: null };
  return res.exists ? { exists: true, envelope: parseOuterEnvelope(res.bytes), bytes: res.bytes, stat: res.stat } : empty;
}
export function commitLocalStoreBytes(paths, newBytes, { changePassword = false } = {}) {
  const payload = Buffer.isBuffer(newBytes) ? newBytes : Buffer.from(String(newBytes), 'utf8');
  ensure(payload.length <= MAX_LOCAL_STORE_BYTES, `local store exceeds ${MAX_LOCAL_STORE_BYTES}-byte limit`, ValidationError);
  const lim = { maxBytes: MAX_LOCAL_STORE_BYTES };
  if (changePassword) {
    writeDurable(paths.bakPath, payload, 0o600);
    ensure(readBufferNoFollow(paths.bakPath, lim).bytes.equals(payload), 'password-change backup verification mismatch', IoError);
  } else {
    const prior = readBufferNoFollowIfExists(paths.storePath, lim);
    if (prior.exists) parseOuterEnvelope(prior.bytes);
    writeDurable(paths.bakPath, prior.exists ? prior.bytes : payload, 0o600);
  }
  writeDurable(paths.storePath, payload, 0o600);
  return readBufferNoFollow(paths.storePath, lim).stat;
}
export const statSame = (a, b) => Boolean(a && b) && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
