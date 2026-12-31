import crypto from 'node:crypto';

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');
const PBKDF2_ITERS = 600000;
const SCRYPT_MAGIC = Buffer.from([0x53, 0x31]);
const SCRYPT_LOG_N = 17;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAX_MEM = 256 * 1024 * 1024;
const SCRYPT_HEADROOM = 16 * 1024 * 1024;

function maxPlainForWasmCap(cap, prefixLen) {
  return Math.floor((cap - prefixLen) / 4) * 3 - 28;
}

function jsonBucketsForEpoch(epoch) {
  const ep = Number.isInteger(epoch) && epoch > 0 ? epoch : 10000;
  const prefixLen = 6 + String(ep).length;
  return [
    256, 512, 1024, maxPlainForWasmCap(2048, prefixLen),
    2048, 4096, maxPlainForWasmCap(8192, prefixLen),
    8192, maxPlainForWasmCap(16384, prefixLen),
    16384, maxPlainForWasmCap(24000, prefixLen), maxPlainForWasmCap(24576, prefixLen)
  ];
}

function resolveOrDeriveKek(kek, cacheKey, deriveFn, allowUntaggedDefault = false) {
  if (kek instanceof Map) {
    let cached = kek.get(cacheKey);
    if (!cached) {
      cached = deriveFn();
      kek.set(cacheKey, cached);
    }
    return { key: cached, owned: false };
  }
  if (Buffer.isBuffer(kek) && (kek._kdf === cacheKey || (allowUntaggedDefault && !kek._kdf))) {
    return { key: kek, owned: false };
  }
  return { key: deriveFn(), owned: true };
}

function scryptBytes(password, saltBuf, logN = SCRYPT_LOG_N, r = SCRYPT_R, p = SCRYPT_P) {
  if (!Number.isInteger(logN) || logN < 14 || logN > 18 || !Number.isInteger(r) || r < 1 || r > 16 || !Number.isInteger(p) || p < 1 || p > 8) {
    throw new Error('invalid scrypt parameters');
  }
  const N = 1 << logN;
  const mem = 128 * N * r;
  if (mem + SCRYPT_HEADROOM > SCRYPT_MAX_MEM) throw new Error('scrypt memory limit exceeded');
  return crypto.scryptSync(Buffer.from(password, 'utf8'), saltBuf, 32, { N, r, p, maxmem: SCRYPT_MAX_MEM });
}

function makeScryptHeader(logN = SCRYPT_LOG_N, r = SCRYPT_R, p = SCRYPT_P) {
  return Buffer.from([SCRYPT_MAGIC[0], SCRYPT_MAGIC[1], logN, r, p, 0]);
}

function parseScryptHeader(buf) {
  if (buf.length < 6 || buf[0] !== SCRYPT_MAGIC[0] || buf[1] !== SCRYPT_MAGIC[1] || buf[5] !== 0) return null;
  const logN = buf[2];
  const r = buf[3];
  const p = buf[4];
  if (logN < 14 || logN > 18 || r < 1 || r > 16 || p < 1 || p > 8) return null;
  if (128 * (1 << logN) * r + SCRYPT_HEADROOM > SCRYPT_MAX_MEM) return null;
  return { logN, r, p, header: buf.subarray(0, 6) };
}

export function inspectWrapKdf(str) {
  if (typeof str !== 'string') return 'unknown';
  if (str.startsWith('V2:')) {
    const raw = Buffer.from(str.slice(3), 'base64');
    if (raw.length === 114 && parseScryptHeader(raw)) return 'scrypt';
    if (raw.length === 108) return 'pbkdf2';
    return 'unknown';
  }
  if (str.startsWith('PW1:')) {
    const raw = Buffer.from(str.slice(4), 'base64');
    if (raw.length === 98 && parseScryptHeader(raw)) return 'scrypt';
    if (raw.length === 92) return 'pbkdf2';
    return 'unknown';
  }
  return 'unknown';
}

const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_A = P256_P - 3n;
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_GX = 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n;
const P256_GY = 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n;

const subtle = globalThis.crypto.subtle;

export const CIRCLE_RE = /^oct[1-9A-HJ-NP-Za-km-z]{44}$/;

export function b58Encode(buf) {
  let n = BigInt('0x' + (buf.toString('hex') || '0'));
  const out = [];
  while (n > 0n) {
    out.push(B58[Number(n % 58n)]);
    n /= 58n;
  }
  for (const b of buf) {
    if (b === 0) out.push(B58[0]);
    else break;
  }
  return out.reverse().join('');
}

export function b58Decode(str) {
  const s = String(str ?? '').trim();
  if (!s) return Buffer.alloc(0);
  let n = 0n;
  for (let i = 0; i < s.length; i++) {
    const idx = B58.indexOf(s[i]);
    if (idx < 0) throw new Error(`invalid base58 character at index ${i}`);
    n = n * 58n + BigInt(idx);
  }
  let zeros = 0;
  while (zeros < s.length && s[zeros] === B58[0]) zeros++;
  const hex = n === 0n ? '' : n.toString(16);
  const body = hex ? Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex') : Buffer.alloc(0);
  return Buffer.concat([Buffer.alloc(zeros), body]);
}

export function deriveAddressFromPub(pub32) {
  const h = crypto.createHash('sha256').update(pub32).digest();
  return 'oct' + b58Encode(h).padStart(44, '1').slice(0, 44);
}

export function generateWallet() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' });
  const pub32 = spki.subarray(spki.length - 32);
  const priv32 = pkcs8.subarray(pkcs8.length - 32);
  return {
    address: deriveAddressFromPub(pub32),
    public_key: pub32.toString('base64'),
    private_key: priv32.toString('base64')
  };
}

export function normalizeWallet(raw) {
  const priv = raw.private_key || raw.priv || '';
  let pub = raw.public_key || raw.pub || '';
  let addr = raw.address || raw.addr || '';
  if (!priv) throw new Error('wallet missing private key');
  const privBuf = Buffer.from(priv, 'base64');
  if (privBuf.length !== 32) throw new Error('wallet private key must be 32 bytes');
  const keyObj = crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519, privBuf]),
    format: 'der',
    type: 'pkcs8'
  });
  const pubBuf = crypto.createPublicKey(keyObj).export({ format: 'der', type: 'spki' }).subarray(-32);
  if (pub && !pubBuf.equals(Buffer.from(pub, 'base64'))) {
    throw new Error('wallet public key does not match private key');
  }
  pub = pubBuf.toString('base64');
  if (pubBuf.length !== 32) throw new Error('wallet public key must be 32 bytes');
  if (!addr) addr = deriveAddressFromPub(pubBuf);
  if (deriveAddressFromPub(pubBuf) !== addr) {
    throw new Error('wallet address does not match public key');
  }
  return { address: addr, public_key: pub, private_key: priv };
}

export function createVaultV2(wallet, password, opts = null) {
  if (!password || password.length < 12) throw new Error('password must be at least 12 characters');
  const norm = normalizeWallet(wallet);
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const plain = Buffer.concat([Buffer.from(norm.private_key, 'base64'), Buffer.from(norm.public_key, 'base64')]);
  if (opts?.kdf === 'pbkdf2') {
    const key = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, PBKDF2_ITERS, 32, 'sha256');
    try {
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
      return 'V2:' + Buffer.concat([salt, iv, ct]).toString('base64');
    } finally { key.fill(0); }
  }
  const logN = opts?.logN ?? SCRYPT_LOG_N;
  const r = opts?.r ?? SCRYPT_R;
  const p = opts?.p ?? SCRYPT_P;
  const header = makeScryptHeader(logN, r, p);
  const domainSalt = Buffer.concat([Buffer.from('octra:cloud:v2:s1:', 'utf8'), salt]);
  const key = scryptBytes(password, domainSalt, logN, r, p);
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.concat([Buffer.from('octra:cloud:v2:s1:', 'utf8'), header, salt]));
    const ct = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    return 'V2:' + Buffer.concat([header, salt, iv, ct]).toString('base64');
  } finally { key.fill(0); }
}

export function openVaultV2(vaultStr, password) {
  if (typeof vaultStr !== 'string' || !vaultStr.startsWith('V2:')) {
    throw new Error('unsupported vault format');
  }
  const raw = Buffer.from(vaultStr.slice(3), 'base64');
  let key;
  let dec;
  let ct;
  if (raw.length === 114) {
    const hdr = parseScryptHeader(raw);
    if (!hdr) throw new Error('corrupt vault');
    const salt = raw.subarray(6, 22);
    const iv = raw.subarray(22, 34);
    const tag = raw.subarray(raw.length - 16);
    ct = raw.subarray(34, raw.length - 16);
    const domainSalt = Buffer.concat([Buffer.from('octra:cloud:v2:s1:', 'utf8'), salt]);
    key = scryptBytes(password, domainSalt, hdr.logN, hdr.r, hdr.p);
    dec = crypto.createDecipheriv('aes-256-gcm', key, iv);
    dec.setAAD(Buffer.concat([Buffer.from('octra:cloud:v2:s1:', 'utf8'), hdr.header, salt]));
    dec.setAuthTag(tag);
  } else if (raw.length === 108) {
    const salt = raw.subarray(0, 16);
    const iv = raw.subarray(16, 28);
    const tag = raw.subarray(raw.length - 16);
    ct = raw.subarray(28, raw.length - 16);
    key = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, PBKDF2_ITERS, 32, 'sha256');
    dec = crypto.createDecipheriv('aes-256-gcm', key, iv);
    dec.setAuthTag(tag);
  } else {
    throw new Error('corrupt vault');
  }
  let plain;
  try {
    plain = Buffer.concat([dec.update(ct), dec.final()]);
  } catch {
    throw new Error('wrong cloud password');
  } finally {
    key.fill(0);
  }
  if (plain.length !== 64) throw new Error('corrupt vault payload');
  const priv = plain.subarray(0, 32);
  const pub = plain.subarray(32, 64);
  return normalizeWallet({
    private_key: priv.toString('base64'),
    public_key: pub.toString('base64'),
    address: deriveAddressFromPub(pub)
  });
}

export function randomSaltHex(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

export function generateEpochBundle(existingSlotKey = null) {
  const encKey = crypto.randomBytes(32);
  const slotKey = existingSlotKey ? Buffer.from(existingSlotKey) : crypto.randomBytes(32);
  if (slotKey.length !== 32) throw new Error('slotKey must be 32 bytes');
  return { encKey, slotKey, raw: Buffer.concat([encKey, slotKey]) };
}

export function splitEpochBundle(raw) {
  const buf = Buffer.from(raw);
  if (buf.length !== 64) throw new Error('invalid epoch key bundle length');
  return { encKey: buf.subarray(0, 32), slotKey: buf.subarray(32, 64), raw: buf };
}

export function deriveLegacyPasswordKek(password, circleId, salt) {
  const domainSalt = Buffer.from(`octra:cloud:pw1:v1:${circleId}:${salt}`, 'utf8');
  const key = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), domainSalt, PBKDF2_ITERS, 32, 'sha256');
  Object.defineProperty(key, '_kdf', { value: 'pbkdf2', enumerable: false });
  return key;
}

export function derivePasswordKek(password, circleId, salt, opts = null) {
  if (opts?.kdf === 'pbkdf2') return deriveLegacyPasswordKek(password, circleId, salt);
  const logN = opts?.logN ?? SCRYPT_LOG_N;
  const r = opts?.r ?? SCRYPT_R;
  const p = opts?.p ?? SCRYPT_P;
  const domainSalt = Buffer.from(`octra:cloud:pw1:s1:${circleId}:${salt}`, 'utf8');
  const key = scryptBytes(password, domainSalt, logN, r, p);
  Object.defineProperty(key, '_kdf', { value: `s1:${logN}:${r}:${p}`, enumerable: false });
  return key;
}

export function wrapEpochWithPassword(bundleRaw, password, circleId, salt, epoch, kek = null, opts = null) {
  const iv = crypto.randomBytes(12);
  if (opts?.kdf === 'pbkdf2') {
    const { key: useKek, owned } = resolveOrDeriveKek(kek, 'pbkdf2', () => deriveLegacyPasswordKek(password, circleId, salt));
    try {
      const aad = Buffer.from(`octra:cloud:pw1:${circleId}:${epoch}`, 'utf8');
      const cipher = crypto.createCipheriv('aes-256-gcm', useKek, iv);
      cipher.setAAD(aad);
      const enc = Buffer.concat([cipher.update(bundleRaw), cipher.final(), cipher.getAuthTag()]);
      return 'PW1:' + Buffer.concat([iv, enc]).toString('base64');
    } finally {
      if (owned) useKek.fill(0);
    }
  }
  const logN = opts?.logN ?? SCRYPT_LOG_N;
  const r = opts?.r ?? SCRYPT_R;
  const p = opts?.p ?? SCRYPT_P;
  const kdfTag = `s1:${logN}:${r}:${p}`;
  const isDefault = logN === SCRYPT_LOG_N && r === SCRYPT_R && p === SCRYPT_P;
  const { key: useKek, owned } = resolveOrDeriveKek(
    kek,
    kdfTag,
    () => derivePasswordKek(password, circleId, salt, { logN, r, p }),
    isDefault
  );
  try {
    const header = makeScryptHeader(logN, r, p);
    const aad = Buffer.from(`octra:cloud:pw1:s1:${circleId}:${epoch}:${logN}:${r}:${p}`, 'utf8');
    const cipher = crypto.createCipheriv('aes-256-gcm', useKek, iv);
    cipher.setAAD(aad);
    const enc = Buffer.concat([cipher.update(bundleRaw), cipher.final(), cipher.getAuthTag()]);
    return 'PW1:' + Buffer.concat([header, iv, enc]).toString('base64');
  } finally {
    if (owned) useKek.fill(0);
  }
}

export function unwrapEpochWithPassword(wrapStr, password, circleId, salt, epoch, kek = null) {
  if (typeof wrapStr !== 'string' || !wrapStr.startsWith('PW1:')) {
    throw new Error('invalid PW1 wrap');
  }
  const raw = Buffer.from(wrapStr.slice(4), 'base64');
  let resolved;
  let iv;
  let ct;
  let tag;
  let aad;
  if (raw.length === 98) {
    const hdr = parseScryptHeader(raw);
    if (!hdr) throw new Error('corrupt PW1 wrap');
    const cacheKey = `s1:${hdr.logN}:${hdr.r}:${hdr.p}`;
    const isDefault = hdr.logN === SCRYPT_LOG_N && hdr.r === SCRYPT_R && hdr.p === SCRYPT_P;
    resolved = resolveOrDeriveKek(
      kek,
      cacheKey,
      () => derivePasswordKek(password, circleId, salt, { logN: hdr.logN, r: hdr.r, p: hdr.p }),
      isDefault
    );
    iv = raw.subarray(6, 18);
    tag = raw.subarray(raw.length - 16);
    ct = raw.subarray(18, raw.length - 16);
    aad = Buffer.from(`octra:cloud:pw1:s1:${circleId}:${epoch}:${hdr.logN}:${hdr.r}:${hdr.p}`, 'utf8');
  } else if (raw.length === 92) {
    resolved = resolveOrDeriveKek(kek, 'pbkdf2', () => deriveLegacyPasswordKek(password, circleId, salt));
    iv = raw.subarray(0, 12);
    tag = raw.subarray(raw.length - 16);
    ct = raw.subarray(12, raw.length - 16);
    aad = Buffer.from(`octra:cloud:pw1:${circleId}:${epoch}`, 'utf8');
  } else {
    throw new Error('truncated PW1 wrap');
  }
  try {
    const dec = crypto.createDecipheriv('aes-256-gcm', resolved.key, iv);
    dec.setAAD(aad);
    dec.setAuthTag(tag);
    return splitEpochBundle(Buffer.concat([dec.update(ct), dec.final()]));
  } catch {
    throw new Error('wrong cloud password');
  } finally {
    if (resolved.owned) resolved.key.fill(0);
  }
}

const p256Mod = (a, m = P256_P) => {
  const r = a % m;
  return r < 0n ? r + m : r;
};

function p256Inv(a, m = P256_P) {
  let t = 0n;
  let nt = 1n;
  let r = m;
  let nr = p256Mod(a, m);
  while (nr !== 0n) {
    const q = r / nr;
    [t, nt] = [nt, t - q * nt];
    [r, nr] = [nr, r - q * nr];
  }
  return t < 0n ? t + m : t;
}

function p256Add(p1, p2) {
  if (!p1) return p2;
  if (!p2) return p1;
  const [x1, y1] = p1;
  const [x2, y2] = p2;
  if (x1 === x2) {
    if (p256Mod(y1 + y2) === 0n) return null;
    const lam = p256Mod((3n * x1 * x1 + P256_A) * p256Inv(2n * y1));
    const x3 = p256Mod(lam * lam - 2n * x1);
    return [x3, p256Mod(lam * (x1 - x3) - y1)];
  }
  const lam = p256Mod((y2 - y1) * p256Inv(x2 - x1));
  const x3 = p256Mod(lam * lam - x1 - x2);
  return [x3, p256Mod(lam * (x1 - x3) - y1)];
}

function p256Mul(k) {
  let r = null;
  let a = [P256_GX, P256_GY];
  while (k > 0n) {
    if (k & 1n) r = p256Add(r, a);
    a = p256Add(a, a);
    k >>= 1n;
  }
  return r;
}

function biTo32(bi) {
  const out = Buffer.alloc(32);
  let v = bi;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

export async function deriveP256FromSeed(privB64) {
  const seed = Buffer.from(privB64, 'base64');
  const h = crypto.createHash('sha256')
    .update(Buffer.concat([Buffer.from('octra:cloud:ecdh-p256:v1:'), seed]))
    .digest();
  let d = 0n;
  for (const b of h) d = (d << 8n) | BigInt(b);
  d = (d % (P256_N - 1n)) + 1n;
  const [x, y] = p256Mul(d);
  const xb = biTo32(x);
  const yb = biTo32(y);
  const db = biTo32(d);
  const pubRaw = Buffer.concat([Buffer.from([4]), xb, yb]);
  const privKey = await subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', d: db.toString('base64url'), x: xb.toString('base64url'), y: yb.toString('base64url') },
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits']
  );
  return { privKey, pubRaw, pubB64: pubRaw.toString('base64') };
}

function w2SigPayload(circleId, epoch, recipientAddr, recipientPubB64, ephPubB64, ctB64) {
  return Buffer.from(`octra:cloud:w2:v1:${circleId}:${epoch}:${recipientAddr}:${recipientPubB64}:${ephPubB64}:${ctB64}`, 'utf8');
}

export async function wrapEpochForMember(bundleRaw, recipientPubB64, circleId, epoch, recipientAddr, ownerSign = null) {
  const recPub = await subtle.importKey('raw', Buffer.from(recipientPubB64, 'base64'), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const eph = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const ephPub = Buffer.from(await subtle.exportKey('raw', eph.publicKey));
  const ephPubB64 = ephPub.toString('base64');
  const shared = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: recPub }, eph.privateKey, 256));
  const signed = Boolean(ownerSign?.privB64 || ownerSign?.private_key);
  if (!signed) throw new Error('owner signature required for new member envelopes');
  const tag = 'w2';
  const info = Buffer.from(`octra:cloud:${tag}:${circleId}:${epoch}:${recipientAddr}:${ephPubB64}`, 'utf8');
  const hkdf = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const kek = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );
  const iv = crypto.randomBytes(12);
  const ct = Buffer.from(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: info }, kek, bundleRaw));
  const ctB64 = Buffer.concat([iv, ct]).toString('base64');
  const norm = normalizeWallet({
    private_key: ownerSign.privB64 || ownerSign.private_key,
    public_key: ownerSign.pubB64 || ownerSign.public_key || ''
  });
  const keyObj = pkcs8FromRawEd25519(norm.private_key);
  const sigB64 = crypto.sign(null, w2SigPayload(circleId, epoch, recipientAddr, recipientPubB64, ephPubB64, ctB64), keyObj).toString('base64');
  return `W2:${ephPubB64}:${ctB64}:${norm.public_key}:${sigB64}`;
}

export async function unwrapEpochForMember(wrapped, privKey, circleId, epoch, recipientAddr, opts = null) {
  if (typeof wrapped !== 'string') throw new Error('invalid member wrap');
  const isW2 = wrapped.startsWith('W2:');
  const isW1 = wrapped.startsWith('W1:');
  if (!isW1 && !isW2) throw new Error('invalid member wrap');
  if (isW1 && (opts?.requireSigned || !opts?.allowUnsignedLegacy)) {
    throw new Error('unsigned W1 member key envelope rejected (owner signature required)');
  }
  const parts = wrapped.split(':');
  let ephB64 = '';
  let ctB64 = '';
  if (isW2) {
    if (parts.length !== 5) throw new Error('malformed W2 wrap');
    const [, ephPart, ctPart, ownerPubB64, sigB64] = parts;
    const ownerPubBuf = Buffer.from(ownerPubB64, 'base64');
    if (ownerPubBuf.length !== 32) throw new Error('invalid W2 owner public key');
    const derivedOwner = deriveAddressFromPub(ownerPubBuf);
    if (!opts?.ownerAddress || derivedOwner !== opts.ownerAddress) {
      throw new Error('W2 wrap signer does not match circle owner');
    }
    if (!opts?.recipientPubB64) throw new Error('recipient P-256 public key required to verify W2 wrap');
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), ownerPubBuf]);
    const pubKey = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
    const sigBuf = Buffer.from(sigB64, 'base64');
    const verified = sigBuf.length === 64 && crypto.verify(
      null,
      w2SigPayload(circleId, epoch, recipientAddr, opts.recipientPubB64, ephPart, ctPart),
      pubKey,
      sigBuf
    );
    if (!verified) throw new Error('invalid W2 owner signature');
    ephB64 = ephPart;
    ctB64 = ctPart;
  } else {
    if (parts.length !== 3) throw new Error('malformed W1 wrap');
    [, ephB64, ctB64] = parts;
  }
  const ephPub = await subtle.importKey('raw', Buffer.from(ephB64, 'base64'), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: ephPub }, privKey, 256));
  const tag = isW2 ? 'w2' : 'w1';
  const info = Buffer.from(`octra:cloud:${tag}:${circleId}:${epoch}:${recipientAddr}:${ephB64}`, 'utf8');
  const hkdf = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const kek = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  const raw = Buffer.from(ctB64, 'base64');
  const plain = Buffer.from(await subtle.decrypt(
    { name: 'AES-GCM', iv: raw.subarray(0, 12), additionalData: info },
    kek,
    raw.subarray(12)
  ));
  return splitEpochBundle(plain);
}

export function normalizeSlotName(slot) {
  const s = String(slot || '').trim().toLowerCase().replace(/^\/+|\/+$/g, '').replace(/\s+/g, '-');
  if (!s || s.length > 128) throw new Error('context slot name must be 1..128 characters');
  return s;
}

export function computeSlotTag(slotKey, slotName) {
  const norm = normalizeSlotName(slotName);
  return crypto.createHmac('sha256', slotKey).update(`octra:cloud:slot:v1:${norm}`, 'utf8').digest('hex').slice(0, 32);
}

export function computeSecretTag(slotKey, secretName) {
  const norm = normalizeSlotName(secretName);
  return crypto.createHmac('sha256', slotKey).update(`octra:cloud:secret:v1:${norm}`, 'utf8').digest('hex').slice(0, 32);
}

export function ownerVaultKey(signer, circleId, epoch, purpose) {
  if (!signer?.privB64 || !signer.address) throw new Error('unlock with the Circle owner wallet');
  const owner = normalizeWallet({ address: signer.address, public_key: signer.pubB64, private_key: signer.privB64 });
  const seed = Buffer.from(owner.private_key, 'base64');
  try {
    return Buffer.from(crypto.hkdfSync('sha256', seed, Buffer.from(circleId, 'utf8'),
      Buffer.from(JSON.stringify(['octra:owner-vault:v2', owner.address, epoch, purpose])), 32));
  } finally { seed.fill(0); }
}

export function deriveSecretSubkey(encKey, circleId, epoch) {
  return Buffer.from(crypto.hkdfSync(
    'sha256',
    encKey,
    Buffer.alloc(32),
    Buffer.from(`octra:cloud:secret-subkey:v1:${circleId}:${epoch}`, 'utf8'),
    32
  ));
}

export function generatePassphrase() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < 24; i++) {
    if (i > 0 && i % 6 === 0) out += '-';
    out += alphabet[crypto.randomInt(alphabet.length)];
  }
  return out;
}

export function recordAad(circleId, epoch, kind, scope = '') {
  return `octra:cloud:e2e3:${circleId}:${epoch}:${kind}:${scope}`;
}

export function encryptE2E3(encKey, epoch, plaintext, aad = '') {
  const plainBuf = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
  if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'));
  const enc = Buffer.concat([cipher.update(plainBuf), cipher.final(), cipher.getAuthTag()]);
  return `E2E3:${epoch}:${Buffer.concat([iv, enc]).toString('base64')}`;
}

export function parseE2E3(val) {
  if (typeof val !== 'string' || !val.startsWith('E2E3:')) return null;
  const idx = val.indexOf(':', 5);
  if (idx < 6) return null;
  const epoch = Number(val.slice(5, idx));
  if (!Number.isInteger(epoch) || epoch <= 0) return null;
  const b64 = val.slice(idx + 1);
  if (!b64) return null;
  return { epoch, b64 };
}

export function decryptE2E3(val, keysByEpoch, aadForEpoch) {
  const parsed = parseE2E3(val);
  if (!parsed) throw new Error('not an E2E3 ciphertext');
  const encKey = keysByEpoch instanceof Map ? keysByEpoch.get(parsed.epoch) : keysByEpoch[parsed.epoch];
  if (!encKey) throw new Error(`missing key for epoch ${parsed.epoch}`);
  const raw = Buffer.from(parsed.b64, 'base64');
  if (raw.length < 28) throw new Error('corrupt ciphertext');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ct = raw.subarray(12, raw.length - 16);
  const aad = typeof aadForEpoch === 'function' ? aadForEpoch(parsed.epoch) : aadForEpoch;
  const dec = crypto.createDecipheriv('aes-256-gcm', encKey, iv);
  if (aad) dec.setAAD(Buffer.from(aad, 'utf8'));
  dec.setAuthTag(tag);
  return {
    epoch: parsed.epoch,
    plaintext: Buffer.concat([dec.update(ct), dec.final()]).toString('utf8')
  };
}

export function padJsonPlaintext(json, epoch = 10000) {
  const buf = Buffer.from(String(json), 'utf8');
  const target = jsonBucketsForEpoch(epoch).find(b => b >= buf.length);
  if (!target || target <= buf.length) return buf;
  const out = Buffer.alloc(target, 0x20);
  buf.copy(out, 0);
  return out;
}

export function encryptJsonE2E3(encKey, epoch, obj, aad = '', opts = null) {
  const json = JSON.stringify(obj);
  const plain = opts?.pad === false ? json : padJsonPlaintext(json, epoch);
  return encryptE2E3(encKey, epoch, plain, aad);
}

export function decryptJsonE2E3(val, keysByEpoch, aadForEpoch) {
  const { epoch, plaintext } = decryptE2E3(val, keysByEpoch, aadForEpoch);
  return { epoch, data: JSON.parse(plaintext) };
}

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function pkcs8FromRawEd25519(privB64) {
  return crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519, Buffer.from(privB64, 'base64')]),
    format: 'der',
    type: 'pkcs8'
  });
}

export function verifyEd25519(pubB64, msgBuf, sigB64) {
  const pubKey = crypto.createPublicKey({
    key: Buffer.concat([SPKI_ED25519, Buffer.from(pubB64, 'base64')]),
    format: 'der',
    type: 'spki'
  });
  return crypto.verify(null, msgBuf, pubKey, Buffer.from(sigB64, 'base64'));
}
