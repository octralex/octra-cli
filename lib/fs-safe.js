import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { errorMessage, IoError, parseJson, ValidationError } from './errors.js';
const WASM_V1_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
export const defaultStateDir = () => process.env.OCTRA_HOME || process.env.OCTRA_CLOUD_HOME || path.join(os.homedir(), '.octra');
export function expandHomePath(rawPath) {
  const text = String(rawPath || '').trim();
  if (text === '~') return os.homedir();
  return text.startsWith('~/') || text.startsWith('~\\') ? path.join(os.homedir(), text.slice(2)) : text;
}
export function removeIfExists(targetPath, { recursive = false } = {}) {
  if (!targetPath) return false;
  try {
    return (recursive ? fs.rmSync(targetPath, { recursive: true, force: false }) : fs.unlinkSync(targetPath), true);
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw new IoError(`failed to remove ${targetPath}: ${errorMessage(err)}`, { cause: err });
  }
}
function sendSignal(target, signal, label) {
  try {
    return (process.kill(target, signal), true);
  } catch (err) {
    if (err?.code === 'ESRCH') return false;
    throw new IoError(`failed to signal ${label}: ${errorMessage(err)}`, { cause: err });
  }
}
export function killProcessGroup(pid, signal = 'SIGKILL') {
  if (pid === undefined || pid === null) return false;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1)
    throw new ValidationError(`invalid process group id: ${String(pid)}`);
  if (process.platform === 'win32') return sendSignal(pid, signal, `pid ${pid}`);
  return sendSignal(-pid, signal, `process group -${pid}`) || sendSignal(pid, signal, `pid ${pid}`);
}
export function chmodStrict(targetPath, mode) {
  if (process.platform === 'win32') return;
  try {
    fs.chmodSync(targetPath, mode);
  } catch (err) {
    throw new IoError(`failed to chmod ${targetPath}: ${errorMessage(err)}`, { cause: err });
  }
}
export function ensureDirSecure(dirPath, mode = 0o700) {
  let fd = -1;
  try {
    fs.mkdirSync(dirPath, { recursive: true, mode });
    const flags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) | (fs.constants.O_NOFOLLOW || 0);
    fd = fs.openSync(dirPath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isDirectory()) throw new IoError(`refusing non-directory or symlink: ${dirPath}`);
    if (typeof process.getuid === 'function' && st.uid !== process.getuid())
      throw new IoError(`refusing directory owned by another user: ${dirPath}`);
    if (process.platform !== 'win32') fs.fchmodSync(fd, mode);
  } catch (err) {
    if (err instanceof IoError) throw err;
    if (['ELOOP', 'ENOTDIR'].includes(err?.code))
      throw new IoError(`refusing non-directory or symlink: ${dirPath}`, { cause: err });
    throw new IoError(`failed to secure directory ${dirPath}: ${errorMessage(err)}`, { cause: err });
  } finally {
    if (fd >= 0) fs.closeSync(fd);
  }
  return dirPath;
}
export const fsyncDir = dirPath => {
  if (process.platform === 'win32') return;
  let fd = -1;
  try {
    fd = fs.openSync(dirPath, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0));
    fs.fsyncSync(fd);
  } catch (err) {
    if (!['EINVAL', 'EROFS', 'EACCES', 'EPERM', 'EBADF'].includes(err?.code))
      throw new IoError(`failed to fsync directory ${dirPath}: ${errorMessage(err)}`, { cause: err });
  } finally {
    if (fd >= 0) fs.closeSync(fd);
  }
};
const writeNewFileStrict = (filePath, content, mode, durable = false) => {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(filePath, flags, mode);
  let ok = false;
  try {
    if (!fs.fstatSync(fd).isFile()) throw new IoError(`refusing non-regular file: ${filePath}`);
    fs.writeFileSync(fd, content);
    if (process.platform !== 'win32') fs.fchmodSync(fd, mode);
    if (durable) fs.fsyncSync(fd);
    ok = true;
  } finally {
    fs.closeSync(fd);
    if (!ok) removeIfExists(filePath);
  }
};
function prepareParentDir(dir, secureParent) {
  if (secureParent) return ensureDirSecure(dir, 0o700);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw new IoError(`failed to create directory ${dir}: ${errorMessage(err)}`, { cause: err });
  }
}
export function writeAtomic(filePath, content, mode = 0o600, { secureParent = true, durable = false } = {}) {
  const dir = path.dirname(filePath);
  prepareParentDir(dir, secureParent);
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    writeNewFileStrict(tmp, content, mode, durable);
    fs.renameSync(tmp, filePath);
    if (durable) fsyncDir(dir);
  } catch (err) {
    try {
      removeIfExists(tmp);
    } catch (cleanupErr) {
      throw new IoError(`writeAtomic failed (${errorMessage(err)}), cleanup failed (${errorMessage(cleanupErr)})`, {
        cause: err
      });
    }
    throw err instanceof IoError ? err : new IoError(`writeAtomic failed: ${errorMessage(err)}`, { cause: err });
  }
}
export function writeDurable(filePath, content, mode = 0o600, opts = {}) {
  return writeAtomic(filePath, content, mode, { ...opts, durable: true });
}
export function readBufferNoFollow(filePath, { maxBytes = 64 * 1024 * 1024, requireOwner = true } = {}) {
  let fd = -1;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new IoError(`refusing non-regular file: ${filePath}`);
    if (requireOwner && typeof process.getuid === 'function' && st.uid !== process.getuid())
      throw new IoError(`refusing file owned by another user: ${filePath}`);
    if (st.size > maxBytes) throw new IoError(`file exceeds ${maxBytes}-byte safety limit: ${filePath}`);
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(65536, Math.max(4096, st.size || 4096)));
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) throw new IoError(`file exceeds ${maxBytes}-byte safety limit: ${filePath}`);
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    const stat = { ino: st.ino, dev: st.dev, size: st.size, mtimeMs: st.mtimeMs, mode: st.mode };
    return { bytes: Buffer.concat(chunks, total), stat };
  } catch (err) {
    if (err instanceof IoError) throw err;
    if (err?.code === 'ELOOP') throw new IoError(`refusing symlink: ${filePath}`, { cause: err });
    throw new IoError(`failed to read ${filePath}: ${errorMessage(err)}`, { cause: err });
  } finally {
    if (fd >= 0) fs.closeSync(fd);
  }
}
export function readBufferNoFollowIfExists(filePath, opts = {}) {
  try {
    return { exists: true, ...readBufferNoFollow(filePath, opts) };
  } catch (err) {
    if (err?.cause?.code === 'ENOENT') return { exists: false, bytes: null, stat: null };
    throw err;
  }
}
export function writeExclusive(filePath, content, mode = 0o600, { secureParent = false } = {}) {
  const abs = path.resolve(expandHomePath(filePath));
  prepareParentDir(path.dirname(abs), secureParent);
  try {
    writeNewFileStrict(abs, content, mode);
    return abs;
  } catch (err) {
    throw err instanceof IoError ? err : new IoError(`failed to write ${abs}: ${errorMessage(err)}`, { cause: err });
  }
}
export function readTextFileIfExists(filePath) {
  try {
    return { ok: true, exists: true, text: fs.readFileSync(filePath, 'utf8') };
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, exists: false, text: '' };
    return { ok: false, exists: true, error: new IoError(`failed to read ${filePath}: ${errorMessage(err)}`, { cause: err }) };
  }
}
export function readJsonFileIfExists(filePath) {
  const res = readTextFileIfExists(filePath);
  if (!res.ok || !res.exists) return { ok: res.ok, exists: res.exists, data: null, ...(res.error && { error: res.error }) };
  try {
    return { ok: true, exists: true, data: JSON.parse(res.text) };
  } catch (err) {
    return {
      ok: false,
      exists: true,
      error: new ValidationError(`invalid JSON in ${filePath}: ${errorMessage(err)}`, { cause: err })
    };
  }
}
export function readJsonOrDefault(filePath, fallback = null) {
  if (!filePath) return fallback;
  const res = readJsonFileIfExists(filePath);
  if (!res.ok) throw res.error;
  return res.exists ? res.data : fallback;
}
function readFileOrIo(filePath, enc, label) {
  try {
    return enc ? fs.readFileSync(filePath, enc) : fs.readFileSync(filePath);
  } catch (err) {
    throw new IoError(`failed to read ${label} ${filePath}: ${errorMessage(err)}`, { cause: err });
  }
}
export function readWasmBytes(wasmPath) {
  if (typeof wasmPath !== 'string' || !wasmPath.trim()) throw new ValidationError('wasmPath must be a non-empty file path');
  const bytes = readFileOrIo(wasmPath, null, 'WASM binary');
  if (bytes.length < WASM_V1_HEADER.length || WASM_V1_HEADER.some((b, i) => bytes[i] !== b))
    throw new ValidationError(`invalid WASM binary: ${wasmPath}`);
  return bytes;
}
export function readWasmUpgradePayload(wasmPath) {
  const rawBytes = readWasmBytes(wasmPath);
  const [sha256, codeB64] = [crypto.createHash('sha256').update(rawBytes).digest('hex'), rawBytes.toString('base64')];
  const fallbackOu = Math.max(200000, codeB64.length * 16 + 4096);
  const version = rawBytes.toString('latin1').match(/octracloud-wasm\/\d+\.\d+(?:\.\d+)?/)?.[0] || '';
  return { rawBytes, bytes: rawBytes, sha256, codeB64, version, byteLength: rawBytes.length, fallbackOu };
}
export function readPackageVersion() {
  const res = readTextFileIfExists(new URL('../VERSION', import.meta.url));
  if (!res.ok) throw res.error;
  if (!(res.text || '').trim()) throw new IoError('missing or empty VERSION');
  return res.text.trim();
}
export function readWalletFile(filePath, account = null) {
  if (typeof filePath !== 'string' || !filePath.trim()) throw new ValidationError('wallet file path is required');
  let raw = parseJson(readFileOrIo(filePath, 'utf8', 'wallet file'), `invalid wallet JSON in ${filePath}`, ValidationError);
  if (account !== null && account !== undefined && account !== '') {
    const key = String(account);
    if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new ValidationError(`invalid account name: ${key}`);
    if (!raw || typeof raw !== 'object' || !Object.hasOwn(raw, key))
      throw new ValidationError(`account "${key}" not found in wallet file`);
    raw = raw[key];
  }
  return raw;
}
