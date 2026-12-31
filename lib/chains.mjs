import crypto from 'node:crypto';
import { b58Decode, b58Encode } from './crypto.mjs';

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');

const MASK64 = 0xffffffffffffffffn;
const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n
];
const KECCAK_ROTC = [1n, 3n, 6n, 10n, 15n, 21n, 28n, 36n, 45n, 55n, 2n, 14n, 27n, 41n, 56n, 8n, 25n, 43n, 62n, 18n, 39n, 61n, 20n, 44n];
const KECCAK_PILN = [10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4, 15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1];

function rotl64(x, s) {
  return ((x << s) | (x >> (64n - s))) & MASK64;
}

function keccakF1600(st) {
  const bc = new Array(5);
  for (let r = 0; r < 24; r++) {
    for (let i = 0; i < 5; i++) {
      bc[i] = st[i] ^ st[i + 5] ^ st[i + 10] ^ st[i + 15] ^ st[i + 20];
    }
    for (let i = 0; i < 5; i++) {
      const t = bc[(i + 4) % 5] ^ rotl64(bc[(i + 1) % 5], 1n);
      for (let j = 0; j < 25; j += 5) st[j + i] = (st[j + i] ^ t) & MASK64;
    }
    let t = st[1];
    for (let i = 0; i < 24; i++) {
      const j = KECCAK_PILN[i];
      bc[0] = st[j];
      st[j] = rotl64(t, KECCAK_ROTC[i]);
      t = bc[0];
    }
    for (let j = 0; j < 25; j += 5) {
      for (let i = 0; i < 5; i++) bc[i] = st[j + i];
      for (let i = 0; i < 5; i++) {
        st[j + i] = (bc[i] ^ ((~bc[(i + 1) % 5] & MASK64) & bc[(i + 2) % 5])) & MASK64;
      }
    }
    st[0] = (st[0] ^ KECCAK_RC[r]) & MASK64;
  }
}

export function keccak256(input) {
  const data = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const rate = 136;
  const st = new Array(25).fill(0n);
  let off = 0;
  while (off + rate <= data.length) {
    for (let i = 0; i < 17; i++) {
      st[i] ^= data.readBigUInt64LE(off + i * 8);
    }
    keccakF1600(st);
    off += rate;
  }
  const block = Buffer.alloc(rate);
  data.copy(block, 0, off);
  block[data.length - off] ^= 0x01;
  block[rate - 1] ^= 0x80;
  for (let i = 0; i < 17; i++) {
    st[i] ^= block.readBigUInt64LE(i * 8);
  }
  keccakF1600(st);
  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) out.writeBigUInt64LE(st[i], i * 8);
  return out;
}

const SECP_P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
const SECP_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const SECP_HALF_N = SECP_N >> 1n;
const SECP_GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n;
const SECP_GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n;

function mod(a, m) {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function invMod(a, m) {
  let x = mod(a, m);
  if (x === 0n) throw new Error('zero modular inverse');
  let lm = 1n, hm = 0n, low = x, high = m;
  while (low > 1n) {
    const q = high / low;
    const nm = hm - lm * q;
    const nw = high - low * q;
    hm = lm; high = low; lm = nm; low = nw;
  }
  return mod(lm, m);
}

function secpDouble(p) {
  if (!p || p[1] === 0n || p[2] === 0n) return null;
  const [X1, Y1, Z1] = p;
  const A = mod(X1 * X1, SECP_P);
  const B = mod(Y1 * Y1, SECP_P);
  const C = mod(B * B, SECP_P);
  const xb = mod(X1 + B, SECP_P);
  const D = mod(2n * (mod(xb * xb, SECP_P) - A - C), SECP_P);
  const E = mod(3n * A, SECP_P);
  const F = mod(E * E, SECP_P);
  const X3 = mod(F - 2n * D, SECP_P);
  const Y3 = mod(E * (D - X3) - 8n * C, SECP_P);
  const Z3 = mod(2n * Y1 * Z1, SECP_P);
  return [X3, Y3, Z3];
}

function secpAdd(p1, p2) {
  if (!p1) return p2;
  if (!p2) return p1;
  const [X1, Y1, Z1] = p1;
  const [X2, Y2, Z2] = p2;
  const Z1Z1 = mod(Z1 * Z1, SECP_P);
  const Z2Z2 = mod(Z2 * Z2, SECP_P);
  const U1 = mod(X1 * Z2Z2, SECP_P);
  const U2 = mod(X2 * Z1Z1, SECP_P);
  const S1 = mod(Y1 * Z2 * Z2Z2, SECP_P);
  const S2 = mod(Y2 * Z1 * Z1Z1, SECP_P);
  if (U1 === U2) {
    if (S1 === S2) return secpDouble(p1);
    return null;
  }
  const H = mod(U2 - U1, SECP_P);
  const I = mod(4n * H * H, SECP_P);
  const J = mod(H * I, SECP_P);
  const r = mod(2n * (S2 - S1), SECP_P);
  const V = mod(U1 * I, SECP_P);
  const X3 = mod(r * r - J - 2n * V, SECP_P);
  const Y3 = mod(r * (V - X3) - 2n * S1 * J, SECP_P);
  const zSum = mod(Z1 + Z2, SECP_P);
  const Z3 = mod((mod(zSum * zSum, SECP_P) - Z1Z1 - Z2Z2) * H, SECP_P);
  return [X3, Y3, Z3];
}

function secpMul(k, base = [SECP_GX, SECP_GY, 1n]) {
  let n = mod(k, SECP_N);
  let res = null;
  let add = base;
  while (n > 0n) {
    if (n & 1n) res = secpAdd(res, add);
    add = secpDouble(add);
    n >>= 1n;
  }
  return res;
}

function secpToAffine(p) {
  if (!p || p[2] === 0n) return null;
  const zInv = invMod(p[2], SECP_P);
  const z2 = mod(zInv * zInv, SECP_P);
  const z3 = mod(z2 * zInv, SECP_P);
  return [mod(p[0] * z2, SECP_P), mod(p[1] * z3, SECP_P)];
}

export function bigIntTo32(n) {
  const hex = n.toString(16).padStart(64, '0');
  if (hex.length > 64) throw new Error('integer exceeds 32 bytes');
  return Buffer.from(hex, 'hex');
}

function bufToBigInt(buf) {
  return buf.length ? BigInt('0x' + buf.toString('hex')) : 0n;
}

export function intToMinBuf(n) {
  const v = BigInt(n);
  if (v < 0n) throw new Error('negative integer not allowed');
  if (v === 0n) return Buffer.alloc(0);
  const hex = v.toString(16);
  return Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex');
}

export function stripLeadingZeros(buf) {
  let i = 0;
  while (i < buf.length && buf[i] === 0) i++;
  return buf.subarray(i);
}

export function parsePrivHex32(hexInput) {
  const clean = String(hexInput || '').trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
    throw new Error('EVM private key must be 32 bytes (64 hex characters)');
  }
  const buf = Buffer.from(clean, 'hex');
  const d = bufToBigInt(buf);
  if (d < 1n || d >= SECP_N) throw new Error('EVM private key out of secp256k1 range');
  return buf;
}

export function privToEvmPub64(priv32) {
  const owned = !Buffer.isBuffer(priv32);
  const keyBuf = owned ? parsePrivHex32(priv32) : priv32;
  try {
    if (keyBuf.length !== 32) throw new Error('EVM private key must be 32 bytes (64 hex characters)');
    const d = bufToBigInt(keyBuf);
    if (d < 1n || d >= SECP_N) throw new Error('EVM private key out of secp256k1 range');
    const aff = secpToAffine(secpMul(d));
    if (!aff) throw new Error('failed to derive secp256k1 public key');
    return Buffer.concat([bigIntTo32(aff[0]), bigIntTo32(aff[1])]);
  } finally {
    if (owned) keyBuf.fill(0);
  }
}

export function toEip55(addrHex) {
  const clean = String(addrHex || '').trim().replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(clean)) throw new Error(`invalid EVM address: ${addrHex}`);
  const hash = keccak256(Buffer.from(clean, 'ascii')).toString('hex');
  let out = '0x';
  for (let i = 0; i < 40; i++) {
    out += parseInt(hash[i], 16) >= 8 ? clean[i].toUpperCase() : clean[i];
  }
  return out;
}

export function evmAddressFromPriv(priv32) {
  const pub64 = privToEvmPub64(priv32);
  const rawAddr = keccak256(pub64).subarray(12).toString('hex');
  return toEip55(rawAddr);
}

export function signSecp256k1(hash32, priv32) {
  const hBuf = Buffer.isBuffer(hash32) ? hash32 : Buffer.from(hash32);
  if (hBuf.length !== 32) throw new Error('secp256k1 digest must be 32 bytes');
  const pBuf = Buffer.isBuffer(priv32) ? priv32 : parsePrivHex32(priv32);
  const d = bufToBigInt(pBuf);
  if (d < 1n || d >= SECP_N) throw new Error('invalid secp256k1 private key');
  const z = mod(bufToBigInt(hBuf), SECP_N);

  const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
  let V = Buffer.alloc(32, 0x01);
  let K = Buffer.alloc(32, 0x00);
  const bx = Buffer.concat([bigIntTo32(d), bigIntTo32(z)]);
  K = hmac(K, Buffer.concat([V, Buffer.from([0x00]), bx]));
  V = hmac(K, V);
  K = hmac(K, Buffer.concat([V, Buffer.from([0x01]), bx]));
  V = hmac(K, V);

  for (let iter = 0; iter < 1000; iter++) {
    V = hmac(K, V);
    const k = bufToBigInt(V);
    if (k >= 1n && k < SECP_N) {
      const aff = secpToAffine(secpMul(k));
      if (aff) {
        const rx = aff[0];
        const ry = aff[1];
        const r = mod(rx, SECP_N);
        if (r !== 0n) {
          let s = mod(invMod(k, SECP_N) * (z + r * d), SECP_N);
          if (s !== 0n) {
            let yParity = Number(ry & 1n);
            if (rx >= SECP_N) yParity |= 2;
            if (s > SECP_HALF_N) {
              s = SECP_N - s;
              yParity ^= 1;
            }
            const rBuf = bigIntTo32(r);
            const sBuf = bigIntTo32(s);
            const v = 27 + (yParity & 1);
            return {
              r: rBuf,
              s: sBuf,
              yParity: yParity & 1,
              v,
              signatureHex: '0x' + rBuf.toString('hex') + sBuf.toString('hex') + v.toString(16).padStart(2, '0')
            };
          }
        }
      }
    }
    K = hmac(K, Buffer.concat([V, Buffer.from([0x00])]));
    V = hmac(K, V);
  }
  throw new Error('RFC 6979 nonce generation failed');
}

export function verifySecp256k1(hash32, rBuf, sBuf, pub64) {
  const z = mod(bufToBigInt(hash32), SECP_N);
  const r = bufToBigInt(rBuf);
  const s = bufToBigInt(sBuf);
  if (r < 1n || r >= SECP_N || s < 1n || s >= SECP_N) return false;
  const qx = bufToBigInt(pub64.subarray(0, 32));
  const qy = bufToBigInt(pub64.subarray(32, 64));
  const w = invMod(s, SECP_N);
  const u1 = mod(z * w, SECP_N);
  const u2 = mod(r * w, SECP_N);
  const pt = secpAdd(secpMul(u1), secpMul(u2, [qx, qy, 1n]));
  const aff = secpToAffine(pt);
  return Boolean(aff && mod(aff[0], SECP_N) === r);
}

export function rlpEncode(item) {
  if (Array.isArray(item)) {
    const body = Buffer.concat(item.map(rlpEncode));
    if (body.length <= 55) return Buffer.concat([Buffer.from([0xc0 + body.length]), body]);
    const lb = intToMinBuf(body.length);
    return Buffer.concat([Buffer.from([0xf7 + lb.length]), lb, body]);
  }
  const buf = Buffer.isBuffer(item)
    ? item
    : (typeof item === 'bigint' || typeof item === 'number'
      ? intToMinBuf(item)
      : Buffer.from(item));
  if (buf.length === 1 && buf[0] < 0x80) return buf;
  if (buf.length <= 55) return Buffer.concat([Buffer.from([0x80 + buf.length]), buf]);
  const lb = intToMinBuf(buf.length);
  return Buffer.concat([Buffer.from([0xb7 + lb.length]), lb, buf]);
}

export function signEvmPersonalMessage(priv32, message) {
  const msgBuf = Buffer.isBuffer(message) ? message : Buffer.from(String(message), 'utf8');
  const prefix = Buffer.from(`\x19Ethereum Signed Message:\n${msgBuf.length}`, 'utf8');
  const digest = keccak256(Buffer.concat([prefix, msgBuf]));
  const sig = signSecp256k1(digest, priv32);
  return {
    scheme: 'eip191-personal-sign',
    address: evmAddressFromPriv(priv32),
    digest: '0x' + digest.toString('hex'),
    signature: sig.signatureHex,
    v: sig.v,
    r: '0x' + sig.r.toString('hex'),
    s: '0x' + sig.s.toString('hex')
  };
}

export function signEvmTx1559(priv32, {
  chainId,
  nonce,
  maxPriorityFeePerGas,
  maxFeePerGas,
  gasLimit,
  to = '',
  value = 0n,
  data = '0x',
  accessList = []
}) {
  const toClean = String(to || '').trim().replace(/^0x/i, '');
  if (toClean && !/^[0-9a-fA-F]{40}$/.test(toClean)) throw new Error(`invalid EVM recipient: ${to}`);
  const toBuf = toClean ? Buffer.from(toClean, 'hex') : Buffer.alloc(0);
  const dataClean = String(data || '0x').trim().replace(/^0x/i, '');
  if (dataClean.length % 2 !== 0 || (dataClean && !/^[0-9a-fA-F]+$/.test(dataClean))) {
    throw new Error('invalid EVM calldata hex');
  }
  const dataBuf = dataClean ? Buffer.from(dataClean, 'hex') : Buffer.alloc(0);

  const fields = [
    BigInt(chainId),
    BigInt(nonce),
    BigInt(maxPriorityFeePerGas),
    BigInt(maxFeePerGas),
    BigInt(gasLimit),
    toBuf,
    BigInt(value),
    dataBuf,
    accessList
  ];
  const unsigned = Buffer.concat([Buffer.from([0x02]), rlpEncode(fields)]);
  const sigHash = keccak256(unsigned);
  const sig = signSecp256k1(sigHash, priv32);
  const signed = Buffer.concat([
    Buffer.from([0x02]),
    rlpEncode([...fields, BigInt(sig.yParity), stripLeadingZeros(sig.r), stripLeadingZeros(sig.s)])
  ]);
  const txHash = '0x' + keccak256(signed).toString('hex');
  return {
    raw_tx: '0x' + signed.toString('hex'),
    tx_hash: txHash,
    from: evmAddressFromPriv(priv32),
    y_parity: sig.yParity
  };
}

export function ed25519KeyPairFromSeed(seed32) {
  const buf = Buffer.isBuffer(seed32) ? seed32 : Buffer.from(seed32);
  if (buf.length !== 32) throw new Error('Ed25519 seed must be 32 bytes');
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519, buf]),
    format: 'der',
    type: 'pkcs8'
  });
  const pubDer = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const pub32 = pubDer.subarray(pubDer.length - 32);
  return { privateKey, seed32: buf, pub32 };
}

export function parseSolanaSecret(input) {
  let rawBytes = null;
  if (Array.isArray(input)) {
    if (!input.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
      throw new Error('Solana keypair array must contain integer bytes 0..255');
    }
    rawBytes = Buffer.from(input);
  } else {
    const s = String(input ?? '').trim();
    if (!s) throw new Error('Solana private key input required');
    if (s.startsWith('[')) {
      const parsed = JSON.parse(s);
      if (!Array.isArray(parsed) || !parsed.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
        throw new Error('Solana JSON keypair must be an array of integer bytes 0..255');
      }
      rawBytes = Buffer.from(parsed);
    } else if (/^(0x)?[0-9a-fA-F]{64}$/.test(s) || /^(0x)?[0-9a-fA-F]{128}$/.test(s)) {
      rawBytes = Buffer.from(s.replace(/^0x/i, ''), 'hex');
    } else if (/^[1-9A-HJ-NP-Za-km-z]{40,96}$/.test(s)) {
      const dec = b58Decode(s);
      if (dec.length === 32 || dec.length === 64) rawBytes = dec;
    }
    if (!rawBytes && /^[A-Za-z0-9+/]+={0,2}$/.test(s) && s.length % 4 === 0) {
      const b64 = Buffer.from(s, 'base64');
      if ((b64.length === 32 || b64.length === 64) && b64.toString('base64') === s) rawBytes = b64;
    }
  }
  if (!rawBytes || (rawBytes.length !== 32 && rawBytes.length !== 64)) {
    throw new Error('Solana key must be a 64-byte keypair or 32-byte seed (base58, JSON array, base64, or hex)');
  }
  const seed32 = rawBytes.subarray(0, 32);
  const { pub32 } = ed25519KeyPairFromSeed(seed32);
  if (rawBytes.length === 64 && !rawBytes.subarray(32, 64).equals(pub32)) {
    throw new Error('Solana 64-byte keypair public key does not match seed');
  }
  const keypair64 = Buffer.concat([seed32, pub32]);
  return {
    seed32,
    pub32,
    keypair64,
    address: b58Encode(pub32)
  };
}

export function encodeShortVec(val) {
  let n = Number(val);
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error('invalid Solana compact-u16');
  const out = [];
  while (true) {
    let b = n & 0x7f;
    n >>= 7;
    if (n === 0) { out.push(b); break; }
    out.push(b | 0x80);
  }
  return Buffer.from(out);
}

export function decodeShortVec(buf, offset = 0) {
  let val = 0;
  let shift = 0;
  let i = offset;
  while (i < buf.length && shift <= 14) {
    const b = buf[i++];
    val |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: val, bytesRead: i - offset };
    shift += 7;
  }
  throw new Error('corrupt Solana compact-u16');
}

export function offchainMessage(chain, message) {
  const bytes = Buffer.isBuffer(message) ? message : Buffer.from(String(message), 'utf8');
  if (!/^[a-z0-9-]{1,48}$/.test(chain)) throw new Error('invalid message domain');
  return Buffer.concat([Buffer.from([0xff]), Buffer.from('octra:offchain:v1\n' + chain + '\n' + bytes.length + '\n', 'ascii'), bytes]);
}

export function signSolanaMessage(seed32, message, chain = 'solana') {
  const { privateKey, pub32 } = ed25519KeyPairFromSeed(seed32);
  const msgBuf = offchainMessage(chain, message);
  const sig = crypto.sign(null, msgBuf, privateKey);
  return {
    scheme: 'solana-offchain-ed25519-v1',
    signed_payload_b64: msgBuf.toString('base64'),
    address: b58Encode(pub32),
    signature_b58: b58Encode(sig),
    signature_hex: '0x' + sig.toString('hex')
  };
}

export function buildSolanaTransferTx({ seed32, toAddress, lamports, recentBlockhash }) {
  const { privateKey, pub32 } = ed25519KeyPairFromSeed(seed32);
  const toPub32 = b58Decode(toAddress);
  if (toPub32.length !== 32) throw new Error(`invalid Solana recipient address: ${toAddress}`);
  const bh32 = b58Decode(recentBlockhash);
  if (bh32.length !== 32) throw new Error(`invalid Solana blockhash: ${recentBlockhash}`);
  const amt = BigInt(lamports);
  if (amt <= 0n) throw new Error('transfer lamports must be greater than zero');

  const same = pub32.equals(toPub32);
  const sysProg = Buffer.alloc(32);
  const accounts = same ? [pub32, sysProg] : [pub32, toPub32, sysProg];
  const progIdx = same ? 1 : 2;
  const toIdx = same ? 0 : 1;

  const data = Buffer.alloc(12);
  data.writeUInt32LE(2, 0);
  data.writeBigUInt64LE(amt, 4);

  const ix = Buffer.concat([
    Buffer.from([progIdx]),
    encodeShortVec(2),
    Buffer.from([0, toIdx]),
    encodeShortVec(data.length),
    data
  ]);

  const msg = Buffer.concat([
    Buffer.from([1, 0, 1]),
    encodeShortVec(accounts.length),
    ...accounts,
    bh32,
    encodeShortVec(1),
    ix
  ]);
  const sig = crypto.sign(null, msg, privateKey);
  const raw = Buffer.concat([encodeShortVec(1), sig, msg]);
  return {
    raw,
    raw_b64: raw.toString('base64'),
    signature: b58Encode(sig),
    from: b58Encode(pub32),
    to: toAddress,
    lamports: amt.toString()
  };
}

export function signSolanaWireTx({ seed32, txB64 }) {
  const { privateKey, pub32 } = ed25519KeyPairFromSeed(seed32);
  const fromAddr = b58Encode(pub32);
  const raw = Buffer.from(String(txB64 || '').trim(), 'base64');
  if (raw.length < 68) throw new Error('Solana serialized transaction too short');

  const { value: numSigs, bytesRead: sigLenBytes } = decodeShortVec(raw, 0);
  if (numSigs < 1 || raw.length <= sigLenBytes + numSigs * 64) {
    throw new Error('corrupt Solana transaction signature section');
  }
  const msgStart = sigLenBytes + numSigs * 64;
  const msg = raw.subarray(msgStart);
  const isVersioned = (msg[0] & 0x80) !== 0;
  const hdrOff = isVersioned ? 1 : 0;
  if (msg.length < hdrOff + 4) throw new Error('corrupt Solana message header');
  const numReqSigs = msg[hdrOff];
  const { value: numKeys, bytesRead: keyCntBytes } = decodeShortVec(msg, hdrOff + 3);
  const keysOff = hdrOff + 3 + keyCntBytes;
  if (numReqSigs > numSigs || numKeys < numReqSigs || msg.length < keysOff + numKeys * 32) {
    throw new Error('corrupt Solana account key list');
  }

  let signerIdx = -1;
  for (let i = 0; i < numReqSigs; i++) {
    const k = msg.subarray(keysOff + i * 32, keysOff + (i + 1) * 32);
    if (k.equals(pub32)) { signerIdx = i; break; }
  }
  if (signerIdx < 0) {
    throw new Error(`Solana wallet ${fromAddr} is not a required signer of this transaction`);
  }

  const sig = crypto.sign(null, msg, privateKey);
  const out = Buffer.from(raw);
  sig.copy(out, sigLenBytes + signerIdx * 64);
  const firstSig = out.subarray(sigLenBytes, sigLenBytes + 64);
  return {
    raw: out,
    raw_b64: out.toString('base64'),
    signature: b58Encode(firstSig),
    signer_index: signerIdx,
    from: fromAddr,
    versioned: isVersioned
  };
}

export function parseDecimalUnits(amount, decimals) {
  const s = String(amount ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`invalid decimal amount: ${amount}`);
  const [whole, frac = ''] = s.split('.');
  if (frac.length > decimals) throw new Error(`amount exceeds ${decimals} decimal places: ${amount}`);
  return BigInt(whole || '0') * (10n ** BigInt(decimals)) + BigInt(frac.padEnd(decimals, '0') || '0');
}

export function formatDecimalUnits(bigVal, decimals, maxFrac = decimals) {
  if (!Number.isInteger(Number(decimals)) || decimals < 0 || decimals > 255) throw new Error('invalid token precision');
  const v = BigInt(bigVal || 0);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(decimals, '0').slice(0, maxFrac).replace(/0+$/, '');
  return (neg ? '-' : '') + (frac ? `${whole}.${frac}` : whole.toString());
}

export function encodeErc20Call(method, addrHex = '') {
  if (method === 'balanceOf') {
    const clean = String(addrHex || '').trim().replace(/^0x/i, '').toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(clean)) throw new Error(`invalid EVM address: ${addrHex}`);
    return '0x70a08231' + clean.padStart(64, '0');
  }
  if (method === 'decimals') return '0x313ce567';
  if (method === 'symbol') return '0x95d89b41';
  throw new Error(`unsupported ERC-20 helper: ${method}`);
}

export function decodeAbiString(hexStr) {
  const clean = String(hexStr || '').replace(/^0x/i, '');
  if (!clean) return '';
  const buf = Buffer.from(clean, 'hex');
  if (buf.length === 32) {
    return buf.toString('utf8').replace(/\0+$/g, '').trim();
  }
  if (buf.length >= 64) {
    const offset = Number(buf.readBigUInt64BE(24));
    if (offset + 32 <= buf.length) {
      const len = Number(buf.readBigUInt64BE(offset + 24));
      if (offset + 32 + len <= buf.length) {
        return buf.subarray(offset + 32, offset + 32 + len).toString('utf8').trim();
      }
    }
  }
  return '';
}

const ED25519_P = (1n << 255n) - 19n;
const ED25519_D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const SNS_NAME_PROGRAM_ID = 'namesLPneVptA9Z5rqUDD9tMTWEJwofgaYwp8cawRkX';
const SNS_SOL_TLD_AUTHORITY = '58PwtjSDuFHuUkYjH9BYnnQKHfwo9reZhC2zMJv9JPkx';

function modPow(base, exp, modulus) {
  let result = 1n;
  let b = mod(base, modulus);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= 1n;
  }
  return result;
}

export function ensNamehash(rawName) {
  const name = String(rawName || '').trim().toLowerCase();
  if (!name || name.length > 255 || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.eth$/.test(name)) {
    throw new Error(`invalid ENS name: ${rawName}`);
  }
  let node = Buffer.alloc(32, 0);
  const labels = name.split('.');
  for (let i = labels.length - 1; i >= 0; i--) {
    const labelHash = keccak256(Buffer.from(labels[i], 'ascii'));
    node = keccak256(Buffer.concat([node, labelHash]));
  }
  return '0x' + node.toString('hex');
}

export function isOnEd25519Curve(buf32) {
  const b = Buffer.isBuffer(buf32) ? buf32 : Buffer.from(buf32);
  if (b.length !== 32) return false;
  let y = 0n;
  for (let i = 0; i < 32; i++) y |= BigInt(b[i]) << BigInt(i * 8);
  y &= (1n << 255n) - 1n;
  if (y >= ED25519_P) return false;
  const y2 = (y * y) % ED25519_P;
  const u = (y2 - 1n + ED25519_P) % ED25519_P;
  const v = (ED25519_D * y2 + 1n) % ED25519_P;
  if (v === 0n) return false;
  const x2 = (u * modPow(v, ED25519_P - 2n, ED25519_P)) % ED25519_P;
  if (x2 === 0n) return true;
  return modPow(x2, (ED25519_P - 1n) >> 1n, ED25519_P) === 1n;
}

function findSolanaPda(seeds, programIdBytes) {
  const suffix = Buffer.from('ProgramDerivedAddress', 'ascii');
  for (let bump = 255; bump >= 0; bump--) {
    const h = crypto.createHash('sha256');
    for (const s of seeds) h.update(s);
    h.update(Buffer.from([bump]));
    h.update(programIdBytes);
    h.update(suffix);
    const cand = h.digest();
    if (!isOnEd25519Curve(cand)) return cand;
  }
  throw new Error('unable to derive Solana PDA');
}

export function deriveSnsDomainKey(rawDomain) {
  const domain = String(rawDomain || '').trim().toLowerCase();
  if (!domain || domain.length > 255 || !/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.sol$/.test(domain)) {
    throw new Error(`invalid .sol domain: ${rawDomain}`);
  }
  const labels = domain.slice(0, -4).split('.');
  const nameProgram = b58Decode(SNS_NAME_PROGRAM_ID);
  let parent = b58Decode(SNS_SOL_TLD_AUTHORITY);
  let directParent = parent;
  for (let i = labels.length - 1; i >= 0; i--) {
    directParent = parent;
    const prefix = i < labels.length - 1 ? '\x00' : '';
    const hashed = crypto.createHash('sha256').update('SPL Name Service' + prefix + labels[i]).digest();
    parent = findSolanaPda([hashed, Buffer.alloc(32, 0), parent], nameProgram);
  }
  return {
    domain,
    key: b58Encode(parent),
    parent: b58Encode(directParent),
    program: SNS_NAME_PROGRAM_ID
  };
}
