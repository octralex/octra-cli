import crypto from 'node:crypto';
import { ensure, useAndWipe } from './crypto-kdf.js';
import { CryptoError, ValidationError } from './errors.js';
const KECCAK_RATE = 136;
const KECCAK_RC_HEX =
  '1 8082 800000000000808a 8000000080008000 808b 80000001 8000000080008081 8000000000008009 8a 88 80008009 ' +
  '8000000a 8000808b 800000000000008b 8000000000008089 8000000000008003 8000000000008002 8000000000000080 ' +
  '800a 800000008000000a 8000000080008081 8000000000008080 80000001 8000000080008008';
const KECCAK_RC_BIG = KECCAK_RC_HEX.split(' ').map(hex => BigInt('0x' + hex));
const KECCAK_RC_LO = Uint32Array.from(KECCAK_RC_BIG, v => Number(v & 0xffffffffn));
const KECCAK_RC_HI = Uint32Array.from(KECCAK_RC_BIG, v => Number((v >> 32n) & 0xffffffffn));
const KECCAK_ROTC = Int8Array.from({ length: 24 }, (_, i) => (((i + 1) * (i + 2)) / 2) % 64);
const KECCAK_PILN = Int8Array.from([10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1]);
function keccakF1600(st) {
  const [bc, row] = [new Uint32Array(10), new Uint32Array(10)];
  for (let round = 0; round < 24; round++) {
    for (let i = 0; i < 10; i++) bc[i] = st[i] ^ st[i + 10] ^ st[i + 20] ^ st[i + 30] ^ st[i + 40];
    for (let i = 0; i < 10; i += 2) {
      const [p, n] = [(i + 8) % 10, (i + 2) % 10];
      const [tLo, tHi] = [bc[p] ^ ((bc[n] << 1) | (bc[n + 1] >>> 31)), bc[p + 1] ^ ((bc[n + 1] << 1) | (bc[n] >>> 31))];
      for (let j = 0; j < 50; j += 10) {
        st[j + i] ^= tLo;
        st[j + i + 1] ^= tHi;
      }
    }
    let [cLo, cHi] = [st[2], st[3]];
    for (let i = 0; i < 24; i++) {
      const [idx, s] = [KECCAK_PILN[i] * 2, KECCAK_ROTC[i]];
      const [nLo, nHi] = [st[idx], st[idx + 1]];
      if (s < 32) [st[idx], st[idx + 1]] = [(cLo << s) | (cHi >>> (32 - s)), (cHi << s) | (cLo >>> (32 - s))];
      else if (s === 32) [st[idx], st[idx + 1]] = [cHi, cLo];
      else [st[idx], st[idx + 1]] = [(cHi << (s - 32)) | (cLo >>> (64 - s)), (cLo << (s - 32)) | (cHi >>> (64 - s))];
      [cLo, cHi] = [nLo, nHi];
    }
    for (let j = 0; j < 50; j += 10) {
      for (let i = 0; i < 10; i++) row[i] = st[j + i];
      for (let i = 0; i < 10; i++) st[j + i] = row[i] ^ (~row[(i + 2) % 10] & row[(i + 4) % 10]);
    }
    st[0] ^= KECCAK_RC_LO[round];
    st[1] ^= KECCAK_RC_HI[round];
  }
}
export function keccak256(input) {
  const data = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const st = new Uint32Array(50);
  const fullEnd = Math.floor(data.length / KECCAK_RATE) * KECCAK_RATE;
  for (let off = 0; off < fullEnd; off += KECCAK_RATE) {
    for (let i = 0; i < 34; i++) st[i] ^= data.readUInt32LE(off + i * 4);
    keccakF1600(st);
  }
  const tail = Buffer.alloc(KECCAK_RATE);
  data.copy(tail, 0, fullEnd);
  tail[data.length - fullEnd] ^= 0x01;
  tail[KECCAK_RATE - 1] ^= 0x80;
  for (let i = 0; i < 34; i++) st[i] ^= tail.readUInt32LE(i * 4);
  keccakF1600(st);
  const out = Buffer.allocUnsafe(32);
  for (let i = 0; i < 8; i++) out.writeUInt32LE(st[i], i * 4);
  return out;
}
const SECP_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const EVM_KEY_SIZE = 'EVM private key must be 32 bytes (64 hex characters)';
const HMAC_STEP = [Buffer.from([0]), Buffer.from([1])];
const SECP_G = [
  0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
  1n
];
function mod(a, m) {
  const r = a % m;
  return r >= 0n ? r : r + m;
}
const fp = a => mod(a, SECP_P);
function invMod(a, m) {
  let [low, high] = [mod(a, m), m];
  ensure(low !== 0n, 'zero modular inverse', CryptoError);
  let [lm, hm] = [1n, 0n];
  while (low > 1n) {
    const q = high / low;
    [lm, hm, low, high] = [hm - lm * q, lm, high - low * q, low];
  }
  return mod(lm, m);
}
function secpDouble(point) {
  if (!point || point[1] === 0n || point[2] === 0n) return null;
  const [x, y, z] = point;
  const [a, b] = [fp(x * x), fp(y * y)];
  const [c, e] = [fp(b * b), 3n * a];
  const d = fp(2n * ((x + b) * (x + b) - a - c));
  const x3 = fp(e * e - 2n * d);
  return [x3, fp(e * (d - x3) - 8n * c), fp(2n * y * z)];
}
function secpAdd(p1, p2) {
  if (!p1 || !p2) return p1 || p2;
  const [[x1, y1, z1], [x2, y2, z2]] = [p1, p2];
  const [zz1, zz2] = [fp(z1 * z1), fp(z2 * z2)];
  const [u1, s1] = [fp(x1 * zz2), fp(y1 * z2 * zz2)];
  const [h, r] = [fp(x2 * zz1 - u1), fp(2n * (y2 * z1 * zz1 - s1))];
  if (h === 0n) return r === 0n ? secpDouble(p1) : null;
  const i = fp(4n * h * h);
  const [j, v] = [fp(h * i), fp(u1 * i)];
  const x3 = fp(r * r - j - 2n * v);
  return [x3, fp(r * (v - x3) - 2n * s1 * j), fp(2n * z1 * z2 * h)];
}
function secpMul(k, base = SECP_G) {
  let [acc, add] = [null, base];
  for (let n = mod(k, SECP_N); n > 0n; n >>= 1n, add = secpDouble(add)) if (n & 1n) acc = secpAdd(acc, add);
  return acc;
}
function secpToAffine(point) {
  if (!point || point[2] === 0n) return null;
  const zInv = invMod(point[2], SECP_P);
  const zz = fp(zInv * zInv);
  return [fp(point[0] * zz), fp(point[1] * zz * zInv)];
}
export function bigIntTo32(n) {
  ensure(n >= 0n && n < 1n << 256n, 'integer must fit in 32 unsigned bytes');
  return Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
}
const bufToBigInt = buf => (buf.length ? BigInt('0x' + buf.toString('hex')) : 0n);
const isBytes = (buf, min, max = min) => Buffer.isBuffer(buf) && buf.length >= min && buf.length <= max;
export function intToMinBuf(n) {
  const v = BigInt(n);
  ensure(v >= 0n, 'negative integer not allowed');
  if (v === 0n) return Buffer.alloc(0);
  const hex = v.toString(16);
  return Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex');
}
export function stripLeadingZeros(buf) {
  const first = buf.findIndex(b => b !== 0);
  return buf.subarray(first < 0 ? buf.length : first);
}
function privScalar(key) {
  ensure(key.length === 32, EVM_KEY_SIZE);
  const d = bufToBigInt(key);
  ensure(d > 0n && d < SECP_N, 'EVM private key out of secp256k1 range', CryptoError);
  return d;
}
export function parsePrivHex32(hexInput) {
  const clean = stripHexPrefix(hexInput);
  ensure(/^[0-9a-fA-F]{64}$/.test(clean), EVM_KEY_SIZE);
  const key = Buffer.from(clean, 'hex');
  try {
    privScalar(key);
    return key;
  } catch (err) {
    key.fill(0);
    throw err;
  }
}
function withPrivKey(priv32, use) {
  if (Buffer.isBuffer(priv32)) return use(priv32);
  return useAndWipe(parsePrivHex32(priv32), use);
}
function secpPub64FromScalarBuf(scalar32) {
  const ecdh = crypto.createECDH('secp256k1');
  ecdh.setPrivateKey(scalar32);
  return ecdh.getPublicKey().subarray(1);
}
function blindedInvMod(k, m) {
  let b;
  do {
    b = mod(bufToBigInt(crypto.randomBytes(32)), m);
  } while (b === 0n);
  return mod(invMod(mod(k * b, m), m) * b, m);
}
export const privToEvmPub64 = priv32 =>
  withPrivKey(priv32, key => {
    privScalar(key);
    return secpPub64FromScalarBuf(key);
  });
const stripHexPrefix = value => `${value || ''}`.trim().replace(/^0x/i, '');
function cleanEvmAddress(addrHex) {
  const clean = stripHexPrefix(addrHex).toLowerCase();
  ensure(/^[0-9a-f]{40}$/.test(clean), `invalid EVM address: ${addrHex}`);
  return clean;
}
export function toEip55(addrHex) {
  const clean = cleanEvmAddress(addrHex);
  const hash = keccak256(Buffer.from(clean, 'ascii')).toString('hex');
  return '0x' + [...clean].map((c, i) => (parseInt(hash[i], 16) >= 8 ? c.toUpperCase() : c)).join('');
}
export const evmAddressFromPriv = priv32 => toEip55(keccak256(privToEvmPub64(priv32)).subarray(12).toString('hex'));
function ecdsaWithNonce(kBuf, z, d) {
  const k = bufToBigInt(kBuf);
  if (k < 1n || k >= SECP_N) return null;
  const pub64 = secpPub64FromScalarBuf(kBuf);
  const rx = bufToBigInt(pub64.subarray(0, 32));
  if (rx === 0n || rx >= SECP_N) return null;
  const r = rx;
  let s = mod(blindedInvMod(k, SECP_N) * (z + r * d), SECP_N);
  if (s === 0n) return null;
  let [yParity, sig] = [pub64[63] & 1, null];
  if (s > SECP_N >> 1n) [s, yParity] = [SECP_N - s, yParity ^ 1];
  sig = { r: bigIntTo32(r), s: bigIntTo32(s), yParity, v: 27 + yParity };
  return { ...sig, signatureHex: '0x' + Buffer.concat([sig.r, sig.s, Buffer.from([sig.v])]).toString('hex') };
}
export function signSecp256k1(hash32, priv32) {
  const digest = Buffer.isBuffer(hash32) ? hash32 : Buffer.from(hash32);
  ensure(digest.length === 32, 'secp256k1 digest must be 32 bytes');
  return withPrivKey(priv32, key => {
    const [d, z] = [privScalar(key), mod(bufToBigInt(digest), SECP_N)];
    const zBuf = bigIntTo32(z);
    const secrets = [zBuf];
    const hmac = (secret, ...parts) => {
      const mac = crypto.createHmac('sha256', secret);
      for (const part of parts) mac.update(part);
      secrets.push(mac.digest());
      return secrets.at(-1);
    };
    try {
      let V = Buffer.alloc(32, 0x01);
      let K = hmac(Buffer.alloc(32), V, HMAC_STEP[0], key, zBuf);
      V = hmac(K, V);
      K = hmac(K, V, HMAC_STEP[1], key, zBuf);
      V = hmac(K, V);
      for (let iter = 0; iter < 1000; iter++) {
        V = hmac(K, V);
        const sig = ecdsaWithNonce(V, z, d);
        if (sig) return sig;
        K = hmac(K, V, HMAC_STEP[0]);
        V = hmac(K, V);
      }
      throw new CryptoError('RFC 6979 nonce generation failed');
    } finally {
      for (const secret of secrets) secret.fill(0);
    }
  });
}
export function verifySecp256k1(hash32, rBuf, sBuf, pub64, opts = null) {
  if (!isBytes(hash32, 32) || !isBytes(pub64, 64) || !isBytes(rBuf, 1, 32) || !isBytes(sBuf, 1, 32)) return false;
  const [r, s] = [rBuf, sBuf].map(bufToBigInt);
  if (r < 1n || r >= SECP_N || s < 1n || s >= SECP_N) return false;
  if (!opts?.allowHighS && s > SECP_N >> 1n) return false;
  const [x, y] = [pub64.subarray(0, 32), pub64.subarray(32)].map(bufToBigInt);
  if (x >= SECP_P || y >= SECP_P || fp(y * y) !== fp(x * x * x + 7n)) return false;
  const w = invMod(s, SECP_N);
  const u1 = mod(bufToBigInt(hash32) * w, SECP_N);
  const point = secpToAffine(secpAdd(secpMul(u1), secpMul(r * w, [x, y, 1n])));
  return Boolean(point) && mod(point[0], SECP_N) === r;
}
function rlpFrame(base, body) {
  if (body.length <= 55) return Buffer.concat([Buffer.from([base + body.length]), body]);
  const len = intToMinBuf(body.length);
  return Buffer.concat([Buffer.from([base + 55 + len.length]), len, body]);
}
export function rlpEncode(item) {
  if (Array.isArray(item)) return rlpFrame(0xc0, Buffer.concat(item.map(rlpEncode)));
  const numeric = typeof item === 'bigint' || typeof item === 'number';
  const buf = Buffer.isBuffer(item) ? item : numeric ? intToMinBuf(item) : Buffer.from(item);
  return buf.length === 1 && buf[0] < 0x80 ? buf : rlpFrame(0x80, buf);
}
export function signEvmPersonalMessage(priv32, message) {
  const msgBuf = Buffer.isBuffer(message) ? message : Buffer.from(String(message), 'utf8');
  const digest = keccak256(Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${msgBuf.length}`, 'utf8'), msgBuf]));
  const sig = signSecp256k1(digest, priv32);
  const [address, r, s] = [evmAddressFromPriv(priv32), '0x' + sig.r.toString('hex'), '0x' + sig.s.toString('hex')];
  const base = { scheme: 'eip191-personal-sign', address, digest: '0x' + digest.toString('hex') };
  return { ...base, signature: sig.signatureHex, v: sig.v, r, s };
}
function evmUint(value, label) {
  const empty = typeof value === 'string' && value.trim() === '';
  ensure(typeof value !== 'boolean' && value !== null && value !== undefined && !empty, `invalid EVM ${label}`);
  let n;
  try {
    n = BigInt(typeof value === 'string' ? value.trim() : value);
  } catch (err) {
    throw new ValidationError(`invalid EVM ${label}`, { cause: err });
  }
  ensure(n >= 0n, `negative EVM ${label}`);
  return n;
}
function encodeAccessList(list) {
  ensure(Array.isArray(list), 'invalid EVM accessList');
  const slot = k => {
    const clean = Buffer.isBuffer(k) ? k : /^[0-9a-fA-F]{64}$/.test(stripHexPrefix(k)) && Buffer.from(stripHexPrefix(k), 'hex');
    ensure(clean?.length === 32, 'invalid EVM accessList storage key');
    return clean;
  };
  return list.map(entry => {
    const [addr, keys] = Array.isArray(entry) ? entry : [entry?.address, entry?.storageKeys];
    const addrBuf = Buffer.isBuffer(addr) ? addr : Buffer.from(cleanEvmAddress(addr), 'hex');
    ensure(addrBuf.length === 20 && Array.isArray(keys), 'invalid EVM accessList entry');
    return [addrBuf, keys.map(slot)];
  });
}
export function signEvmTx1559(priv32, tx) {
  ensure(tx && typeof tx === 'object', 'EVM transaction required');
  const [toHex, dataHex] = [stripHexPrefix(tx.to || ''), stripHexPrefix(tx.data || '0x')];
  ensure(!toHex || /^[0-9a-fA-F]{40}$/.test(toHex), `invalid EVM recipient: ${tx.to || ''}`);
  ensure(/^([0-9a-fA-F]{2})*$/.test(dataHex), 'invalid EVM calldata hex');
  const [chainId, nonce, gas] = [evmUint(tx.chainId, 'chainId'), evmUint(tx.nonce, 'nonce'), evmUint(tx.gasLimit, 'gasLimit')];
  const [maxPrio, maxFee] = [evmUint(tx.maxPriorityFeePerGas, 'maxPriorityFeePerGas'), evmUint(tx.maxFeePerGas, 'maxFeePerGas')];
  ensure(chainId > 0n, 'EVM chainId must be positive');
  ensure(gas >= 21000n && maxFee >= maxPrio, 'invalid EVM gas settings');
  const [toBuf, val, dataBuf] = [Buffer.from(toHex, 'hex'), evmUint(tx.value ?? 0n, 'value'), Buffer.from(dataHex, 'hex')];
  const fields = [chainId, nonce, maxPrio, maxFee, gas, toBuf, val, dataBuf, encodeAccessList(tx.accessList || [])];
  const envelope = items => Buffer.concat([Buffer.from([0x02]), rlpEncode(items)]);
  const sig = signSecp256k1(keccak256(envelope(fields)), priv32);
  const signed = envelope([...fields, BigInt(sig.yParity), stripLeadingZeros(sig.r), stripLeadingZeros(sig.s)]);
  const [raw_tx, tx_hash] = ['0x' + signed.toString('hex'), '0x' + keccak256(signed).toString('hex')];
  return { raw_tx, tx_hash, from: evmAddressFromPriv(priv32), y_parity: sig.yParity };
}
export function parseDecimalUnits(amount, decimals) {
  const s = String(amount ?? '').trim();
  ensure(/^\d+(\.\d+)?$/.test(s), `invalid decimal amount: ${amount}`);
  const [whole, frac = ''] = s.split('.');
  ensure(frac.length <= decimals, `amount exceeds ${decimals} decimal places: ${amount}`);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
}
export function formatDecimalUnits(bigVal, decimals, maxFrac = decimals) {
  ensure(Number.isInteger(Number(decimals)) && decimals >= 0 && decimals <= 255, 'invalid token precision');
  const v = BigInt(bigVal || 0);
  const [abs, base] = [v < 0n ? -v : v, 10n ** BigInt(decimals)];
  const digits = (abs % base).toString().padStart(decimals, '0');
  const frac = digits.slice(0, maxFrac).replace(/0+$/, '');
  return `${v < 0n ? '-' : ''}${abs / base}${frac ? '.' + frac : ''}`;
}
export function encodeErc20Call(method, addrHex = '') {
  if (method === 'balanceOf') return '0x70a08231' + cleanEvmAddress(addrHex).padStart(64, '0');
  if (method === 'decimals') return '0x313ce567';
  if (method === 'symbol') return '0x95d89b41';
  throw new ValidationError(`unsupported ERC-20 helper: ${method}`);
}
export function decodeAbiString(hexStr) {
  const buf = Buffer.from(String(hexStr || '').replace(/^0x/i, ''), 'hex');
  if (buf.length === 32) return buf.toString('utf8').replace(/\0+$/g, '').trim();
  if (buf.length < 64) return '';
  const start = Number(buf.readBigUInt64BE(24)) + 32;
  if (start > buf.length) return '';
  const len = Number(buf.readBigUInt64BE(start - 8));
  return start + len <= buf.length ? buf.toString('utf8', start, start + len).trim() : '';
}
const ENS_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const ENS_NAME_RE = new RegExp(`^${ENS_LABEL}(?:\\.${ENS_LABEL})*\\.eth$`);
export function ensNamehash(rawName) {
  const name = `${rawName || ''}`.trim().toLowerCase();
  ensure(name.length <= 255 && ENS_NAME_RE.test(name), `invalid ENS name: ${rawName}`);
  const node = name.split('.').reduceRight((parent, label) => {
    return keccak256(Buffer.concat([parent, keccak256(Buffer.from(label, 'ascii'))]));
  }, Buffer.alloc(32));
  return '0x' + node.toString('hex');
}
