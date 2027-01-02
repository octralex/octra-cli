import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { CryptoError, ValidationError } from './errors.js';
const pbkdf2Async = promisify(crypto.pbkdf2);
const scryptAsync = (pw, salt, len, opts) =>
  new Promise((res, rej) => crypto.scrypt(pw, salt, len, opts, (err, key) => (err ? rej(err) : res(key))));
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const PASSPHRASE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const [SPKI_ED25519, PBKDF2_ITERS] = [Buffer.from('302a300506032b6570032100', 'hex'), 600000];
const SCRYPT_DEFAULTS = { logN: 17, r: 8, p: 1 };
const [SCRYPT_MAX_MEM, SCRYPT_HEADROOM] = [256 * 1024 * 1024, 16 * 1024 * 1024];
const [SCRYPT_HEADER_LEN, GCM_TAG_LEN, MAX_SCRYPT_WORK] = [6, 16, 2 ** 22];
const VAULT_DOMAIN = Buffer.from('octra:cloud:v2:s1:', 'utf8');
const [VAULT_LEN, PW1_LEN] = [
  { pbkdf2: 108, scrypt: 114 },
  { pbkdf2: 92, scrypt: 98 }
];
export const CIRCLE_RE = /^oct[1-9A-HJ-NP-Za-km-z]{44}$/;
export function ensure(ok, message, ErrorType = ValidationError) {
  if (!ok) throw new ErrorType(message);
}
export function canonicalBase64(text, length = null) {
  if (typeof text !== 'string' || !text) return null;
  const buf = Buffer.from(text, 'base64');
  return (length === null || buf.length === length) && buf.toString('base64') === text ? buf : null;
}
export const useAndWipe = (buf, use) => {
  try {
    return use(buf);
  } finally {
    buf.fill(0);
  }
};
export async function useAndWipeAsync(buf, use) {
  try {
    return await use(buf);
  } finally {
    buf.fill(0);
  }
}
export function parsePrivateJson(text, message) {
  try {
    return JSON.parse(text);
  } catch (err) {
    const safeCause = Object.assign(new Error(err?.name || 'SyntaxError'), { name: err?.name || 'SyntaxError' });
    throw new CryptoError(message, { cause: safeCause, details: { reason: safeCause.name } });
  }
}
const withPassword = (password, use, isAsync = false) => {
  ensure(typeof password === 'string', 'password must be a string');
  return (isAsync ? useAndWipeAsync : useAndWipe)(Buffer.from(password, 'utf8'), use);
};
const pbkdf2Key = (pw, salt, isAsync = false) =>
  withPassword(pw, b => (isAsync ? pbkdf2Async : crypto.pbkdf2Sync)(b, salt, PBKDF2_ITERS, 32, 'sha256'), isAsync);
const inRange = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const scryptValid = ({ logN, r, p }) => inRange(logN, 14, 18) && inRange(r, 1, 16) && inRange(p, 1, 8);
const scryptFits = ({ logN, r, p }) =>
  128 * (1 << logN) * r + SCRYPT_HEADROOM <= SCRYPT_MAX_MEM && (1 << logN) * r * p <= MAX_SCRYPT_WORK;
const scryptTag = ({ logN, r, p }) => `s1:${logN}:${r}:${p}`;
const wrapHeader = params => Buffer.from(params ? [0x53, 0x31, params.logN, params.r, params.p, 0] : []);
function scryptParams(opts) {
  const kdf = opts?.kdf;
  ensure(kdf === undefined || kdf === 'scrypt' || kdf === 'pbkdf2', `unsupported KDF: ${kdf}`);
  if (kdf === 'pbkdf2') return null;
  const { logN = SCRYPT_DEFAULTS.logN, r = SCRYPT_DEFAULTS.r, p = SCRYPT_DEFAULTS.p } = opts || {};
  return { logN, r, p };
}
function scryptOptions(params) {
  ensure(scryptValid(params), 'invalid scrypt parameters');
  ensure(scryptFits(params), 'scrypt memory limit exceeded');
  return { N: 1 << params.logN, r: params.r, p: params.p, maxmem: SCRYPT_MAX_MEM };
}
const scryptKey = (pw, salt, p, isAsync = false) =>
  withPassword(pw, b => (isAsync ? scryptAsync : crypto.scryptSync)(b, salt, 32, scryptOptions(p)), isAsync);
function parseScryptHeader(buf) {
  if (buf[0] !== 0x53 || buf[1] !== 0x31 || buf[5] !== 0) return null;
  const params = { logN: buf[2], r: buf[3], p: buf[4] };
  return scryptValid(params) && scryptFits(params) ? params : null;
}
function wrapFormat(raw, lengths) {
  if (raw.length === lengths.pbkdf2) return { kdf: 'pbkdf2', params: null, body: raw };
  const params = raw.length === lengths.scrypt ? parseScryptHeader(raw) : null;
  return params && { kdf: 'scrypt', params, body: raw.subarray(SCRYPT_HEADER_LEN) };
}
export function inspectWrapKdf(str) {
  const [, prefix, b64] = /^(V2|PW1):([\s\S]*)$/.exec(typeof str === 'string' ? str : '') || [];
  const raw = prefix ? canonicalBase64(b64) : null;
  return raw ? wrapFormat(raw, prefix === 'V2' ? VAULT_LEN : PW1_LEN)?.kdf || 'unknown' : 'unknown';
}
function requireGcmInputs(key, iv) {
  ensure(Buffer.isBuffer(key) && key.length === 32, 'AES-256-GCM key must be 32 bytes', CryptoError);
  ensure(Buffer.isBuffer(iv) && iv.length === 12, 'AES-256-GCM IV must be 12 bytes', CryptoError);
}
export function sealGcm(key, iv, plain, aad = null) {
  requireGcmInputs(key, iv);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_LEN });
  if (aad) cipher.setAAD(aad);
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}
export function openGcm(key, iv, sealed, aad = null) {
  requireGcmInputs(key, iv);
  const complete = Buffer.isBuffer(sealed) && sealed.length >= GCM_TAG_LEN;
  ensure(complete, 'sealed data is missing its 16-byte authentication tag', CryptoError);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: GCM_TAG_LEN });
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(sealed.subarray(-GCM_TAG_LEN));
  const plain = decipher.update(sealed.subarray(0, -GCM_TAG_LEN));
  try {
    decipher.final();
    return plain;
  } catch (err) {
    plain.fill(0);
    throw new CryptoError('decryption failed (wrong key or modified data)', { cause: err });
  }
}
export const sha256Hex = input => crypto.createHash('sha256').update(input).digest('hex');
export function b58Encode(buf) {
  let n = BigInt('0x' + (buf.toString('hex') || '0'));
  const out = [];
  for (; n > 0n; n /= 58n) out.push(B58[Number(n % 58n)]);
  for (const b of buf) {
    if (b !== 0) break;
    out.push(B58[0]);
  }
  return out.reverse().join('');
}
export function b58Decode(str) {
  const text = String(str ?? '').trim();
  let n = 0n;
  for (const [i, char] of [...text].entries()) {
    const digit = B58.indexOf(char);
    ensure(digit >= 0, `invalid base58 character at index ${i}`);
    n = n * 58n + BigInt(digit);
  }
  const [zeros, hex] = [/^1*/.exec(text)[0].length, n === 0n ? '' : n.toString(16)];
  return Buffer.concat([Buffer.alloc(zeros), Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex')]);
}
export function deriveAddressFromPub(pub32) {
  ensure((Buffer.isBuffer(pub32) || pub32 instanceof Uint8Array) && pub32.length === 32, 'Ed25519 public key must be 32 bytes');
  const digest = crypto.createHash('sha256').update(pub32).digest();
  return 'oct' + b58Encode(digest).padStart(44, '1').slice(0, 44);
}
export function pkcs8FromRawEd25519(privB64) {
  const raw = Buffer.isBuffer(privB64) ? Buffer.from(privB64) : canonicalBase64(privB64, 32);
  ensure(raw?.length === 32, 'Ed25519 private key must be 32 bytes');
  return useAndWipe(raw, seed =>
    useAndWipe(Buffer.concat([PKCS8_ED25519, seed]), key => crypto.createPrivateKey({ key, format: 'der', type: 'pkcs8' }))
  );
}
export const ed25519PublicKey = privateKey =>
  crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
export function verifyEd25519(pubB64, msgBuf, sigB64) {
  const [pub, sig] = [canonicalBase64(pubB64, 32), canonicalBase64(sigB64, 64)];
  if (!pub || !sig) return false;
  const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519, pub]), format: 'der', type: 'spki' });
  return crypto.verify(null, msgBuf, key, sig);
}
function walletFromSeed(seed) {
  const pub = ed25519PublicKey(pkcs8FromRawEd25519(seed));
  const [publicKey, privateKey] = [pub.toString('base64'), seed.toString('base64')];
  return { address: deriveAddressFromPub(pub), public_key: publicKey, private_key: privateKey };
}
export const generateWallet = () => useAndWipe(crypto.randomBytes(32), walletFromSeed);
function decodeWalletKey32(val) {
  if (Buffer.isBuffer(val)) return val.length === 32 ? Buffer.from(val) : null;
  if (typeof val !== 'string') return null;
  const t = val.trim();
  if (!/^[A-Za-z0-9+/]{43}=?$/.test(t) && !/^[A-Za-z0-9_-]{43}=?$/.test(t)) return null;
  const norm = t.replace(/-/g, '+').replace(/_/g, '/');
  return canonicalBase64(norm.length === 43 ? norm + '=' : norm, 32);
}
export function normalizeWallet(raw) {
  const secret = raw?.private_key || raw?.priv;
  ensure(secret, 'wallet missing private key');
  const seedBuf = decodeWalletKey32(secret);
  ensure(seedBuf?.length === 32, 'wallet private key must be 32 bytes');
  return useAndWipe(seedBuf, seed => {
    const wallet = walletFromSeed(seed);
    const pubInput = raw.public_key || raw.pub;
    if (pubInput !== undefined && pubInput !== null && pubInput !== '') {
      const pubBuf = decodeWalletKey32(pubInput);
      const okPub = pubBuf?.length === 32 && pubBuf.toString('base64') === wallet.public_key;
      ensure(okPub, 'wallet public key does not match private key');
    }
    const address = raw.address || raw.addr || wallet.address;
    ensure(address === wallet.address, 'wallet address does not match public key');
    return wallet;
  });
}
function withVaultKey(password, salt, params, use, isAsync = false) {
  const domainSalt = Buffer.concat([VAULT_DOMAIN, salt]);
  const aad = params && Buffer.concat([VAULT_DOMAIN, wrapHeader(params), salt]);
  const derive = () => (params ? scryptKey(password, domainSalt, params, isAsync) : pbkdf2Key(password, salt, isAsync));
  return isAsync ? derive().then(k => useAndWipeAsync(k, key => use(key, aad))) : useAndWipe(derive(), key => use(key, aad));
}
function createVaultCore(wallet, password, opts, isAsync) {
  ensure(typeof password === 'string' && password.length >= 12, 'password must be at least 12 characters');
  const [params, salt, iv] = [scryptParams(opts), crypto.randomBytes(16), crypto.randomBytes(12)];
  const { private_key: priv, public_key: pub } = normalizeWallet(wallet);
  const plain = Buffer.alloc(64);
  plain.write(priv, 0, 'base64');
  plain.write(pub, 32, 'base64');
  const format = sealed => 'V2:' + Buffer.concat([wrapHeader(params), salt, iv, sealed]).toString('base64');
  const seal = () => withVaultKey(password, salt, params, (key, aad) => format(sealGcm(key, iv, plain, aad)), isAsync);
  return (isAsync ? useAndWipeAsync : useAndWipe)(plain, seal);
}
export const createVaultV2 = (wallet, password, opts = null) => createVaultCore(wallet, password, opts, false);
export const createVaultV2Async = (wallet, password, opts = null) => createVaultCore(wallet, password, opts, true);
function openVaultCore(vaultStr, password, isAsync) {
  ensure(typeof vaultStr === 'string' && vaultStr.startsWith('V2:'), 'unsupported vault format', CryptoError);
  const raw = canonicalBase64(vaultStr.slice(3));
  const format = raw && wrapFormat(raw, VAULT_LEN);
  ensure(format, 'corrupt vault', CryptoError);
  const { params, body } = format;
  const open = (key, aad) => {
    try {
      const plain = openGcm(key, body.subarray(16, 28), body.subarray(28), aad);
      return useAndWipe(plain, () =>
        normalizeWallet({ private_key: plain.toString('base64', 0, 32), public_key: plain.toString('base64', 32) })
      );
    } catch (err) {
      throw new CryptoError('wrong cloud password', { cause: err });
    }
  };
  return withVaultKey(password, body.subarray(0, 16), params, open, isAsync);
}
export const openVaultV2 = (vaultStr, password) => openVaultCore(vaultStr, password, false);
export const openVaultV2Async = (vaultStr, password) => openVaultCore(vaultStr, password, true);
export const randomSaltHex = (bytes = 16) => crypto.randomBytes(bytes).toString('hex');
export function generatePassphrase() {
  const group = () => Array.from({ length: 6 }, () => PASSPHRASE_CHARS[crypto.randomInt(PASSPHRASE_CHARS.length)]).join('');
  return Array.from({ length: 4 }, group).join('-');
}
export function generateEpochBundle(existingSlotKey = null) {
  const raw = crypto.randomBytes(64);
  if (existingSlotKey) {
    const src = Buffer.isBuffer(existingSlotKey) ? existingSlotKey : Buffer.from(existingSlotKey);
    ensure(src.length === 32, 'slotKey must be 32 bytes', CryptoError);
    src.copy(raw, 32, 0, 32);
  }
  return { encKey: raw.subarray(0, 32), slotKey: raw.subarray(32, 64), raw };
}
export function splitEpochBundle(bundle) {
  const raw = Buffer.from(bundle);
  ensure(raw.length === 64, 'invalid epoch key bundle length', CryptoError);
  return { encKey: raw.subarray(0, 32), slotKey: raw.subarray(32), raw };
}
const tagKek = (key, cacheKey) => Object.defineProperty(key, '_kdf', { value: cacheKey, enumerable: false });
function kekSalt(version, circleId, salt) {
  ensure(typeof circleId === 'string' && circleId.length > 0 && !circleId.includes(':'), 'invalid circleId for KDF');
  ensure(typeof salt === 'string' && salt.length > 0 && !salt.includes(':'), 'invalid salt for KDF');
  return Buffer.from(`octra:cloud:pw1:${version}:${circleId}:${salt}`, 'utf8');
}
function kekCacheKey(circleId, salt, params) {
  kekSalt(params ? 's1' : 'v1', circleId, salt);
  return `${circleId}:${salt}:${params ? scryptTag(params) : 'pbkdf2'}`;
}
function deriveKekCore(password, circleId, salt, opts, isAsync) {
  const params = scryptParams(opts);
  const cacheKey = kekCacheKey(circleId, salt, params);
  const key = params
    ? scryptKey(password, kekSalt('s1', circleId, salt), params, isAsync)
    : pbkdf2Key(password, kekSalt('v1', circleId, salt), isAsync);
  return isAsync ? key.then(k => tagKek(k, cacheKey)) : tagKek(key, cacheKey);
}
export const deriveLegacyPasswordKek = (password, circleId, salt) =>
  deriveKekCore(password, circleId, salt, { kdf: 'pbkdf2' }, false);
export const derivePasswordKek = (password, circleId, salt, opts = null) => deriveKekCore(password, circleId, salt, opts, false);
export const derivePasswordKekAsync = (password, circleId, salt, opts = null) =>
  deriveKekCore(password, circleId, salt, opts, true);
function withPasswordKek({ kek, password, circleId, salt, params }, use, isAsync = false) {
  const cacheKey = kekCacheKey(circleId, salt, params);
  const derive = () => deriveKekCore(password, circleId, salt, params || { kdf: 'pbkdf2' }, isAsync);
  if (kek instanceof Map) {
    if (kek.has(cacheKey)) return isAsync ? Promise.resolve(use(kek.get(cacheKey))) : use(kek.get(cacheKey));
    if (isAsync) return derive().then(k => (kek.set(cacheKey, k), use(k)));
    kek.set(cacheKey, derive());
    return use(kek.get(cacheKey));
  }
  if (Buffer.isBuffer(kek) && kek._kdf === cacheKey) return isAsync ? Promise.resolve(use(kek)) : use(kek);
  return isAsync ? derive().then(k => useAndWipeAsync(k, use)) : useAndWipe(derive(), use);
}
const pw1Aad = (circleId, epoch, p) =>
  Buffer.from(
    p ? `octra:cloud:pw1:s1:${circleId}:${epoch}:${p.logN}:${p.r}:${p.p}` : `octra:cloud:pw1:${circleId}:${epoch}`,
    'utf8'
  );
function wrapPw1Core(bundleRaw, password, circleId, salt, epoch, kek, opts, isAsync) {
  const ok = (Buffer.isBuffer(bundleRaw) || bundleRaw instanceof Uint8Array) && bundleRaw.length === 64;
  ensure(ok, 'invalid epoch key bundle length', CryptoError);
  const params = scryptParams(opts);
  const seal = key => {
    const iv = crypto.randomBytes(12);
    const body = sealGcm(key, iv, bundleRaw, pw1Aad(circleId, epoch, params));
    return 'PW1:' + Buffer.concat([wrapHeader(params), iv, body]).toString('base64');
  };
  return withPasswordKek({ kek, password, circleId, salt, params }, seal, isAsync);
}
function unwrapPw1Core(wrapStr, password, circleId, salt, epoch, kek, isAsync) {
  ensure(typeof wrapStr === 'string' && wrapStr.startsWith('PW1:'), 'invalid PW1 wrap', CryptoError);
  const raw = canonicalBase64(wrapStr.slice(4));
  ensure(raw, 'corrupt PW1 wrap', CryptoError);
  const format = wrapFormat(raw, PW1_LEN);
  ensure(format, raw.length === PW1_LEN.scrypt ? 'corrupt PW1 wrap' : 'truncated PW1 wrap', CryptoError);
  const { params, body } = format;
  const open = key => {
    try {
      return useAndWipe(openGcm(key, body.subarray(0, 12), body.subarray(12), pw1Aad(circleId, epoch, params)), splitEpochBundle);
    } catch (err) {
      throw new CryptoError('wrong cloud password', { cause: err });
    }
  };
  return withPasswordKek({ kek, password, circleId, salt, params }, open, isAsync);
}
export const wrapEpochWithPassword = (bundleRaw, password, circleId, salt, epoch, kek = null, opts = null) =>
  wrapPw1Core(bundleRaw, password, circleId, salt, epoch, kek, opts, false);
export const wrapEpochWithPasswordAsync = (bundleRaw, password, circleId, salt, epoch, kek = null, opts = null) =>
  wrapPw1Core(bundleRaw, password, circleId, salt, epoch, kek, opts, true);
export const unwrapEpochWithPassword = (wrapStr, password, circleId, salt, epoch, kek = null) =>
  unwrapPw1Core(wrapStr, password, circleId, salt, epoch, kek, false);
export const unwrapEpochWithPasswordAsync = (wrapStr, password, circleId, salt, epoch, kek = null) =>
  unwrapPw1Core(wrapStr, password, circleId, salt, epoch, kek, true);
