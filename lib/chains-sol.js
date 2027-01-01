import crypto from 'node:crypto';
import { b58Decode, b58Encode, canonicalBase64, ed25519PublicKey, ensure, pkcs8FromRawEd25519 } from './crypto-kdf.js';
import { CryptoError, ProtocolError, ValidationError } from './errors.js';
const ED25519_P = (1n << 255n) - 19n;
const ED25519_D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const [UINT64_MAX, SIG_LEN] = [0xffffffffffffffffn, 64];
const [VERSION_0, SNS_NAME_PROGRAM_ID] = [0x80, 'namesLPneVptA9Z5rqUDD9tMTWEJwofgaYwp8cawRkX'];
const SNS_SOL_TLD_AUTHORITY = '58PwtjSDuFHuUkYjH9BYnnQKHfwo9reZhC2zMJv9JPkx';
const KEY_FORMATS = 'Solana key must be a 64-byte keypair or 32-byte seed (base58, JSON array, base64, or hex)';
export function ed25519KeyPairFromSeed(seed) {
  const [copied, seed32] = [!Buffer.isBuffer(seed), Buffer.isBuffer(seed) ? seed : Buffer.from(seed)];
  try {
    ensure(seed32.length === 32, 'Ed25519 seed must be 32 bytes');
    const privateKey = pkcs8FromRawEd25519(seed32);
    return { privateKey, seed32, pub32: ed25519PublicKey(privateKey) };
  } catch (err) {
    if (copied) seed32.fill(0);
    throw err;
  }
}
function withEd25519KeyPair(seed, use) {
  const copied = !Buffer.isBuffer(seed);
  const pair = ed25519KeyPairFromSeed(seed);
  try {
    return use(pair);
  } finally {
    if (copied) pair.seed32.fill(0);
  }
}
const isKeyLength = buf => buf?.length === 32 || buf?.length === 64;
function keyFromByteArray(bytes) {
  const valid = Array.isArray(bytes) && bytes.every(n => Number.isInteger(n) && n >= 0 && n <= 255);
  ensure(valid, 'Solana keypair array must contain integer bytes 0..255');
  return Buffer.from(bytes);
}
function keyFromJson(text) {
  try {
    return keyFromByteArray(JSON.parse(text));
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    throw new ValidationError('Solana JSON keypair is not valid JSON', { details: { reason: err.name } });
  }
}
function decodeSolanaSecret(input) {
  if (Array.isArray(input)) return keyFromByteArray(input);
  const text = String(input ?? '').trim();
  ensure(text, 'Solana private key input required');
  if (text.startsWith('[')) return keyFromJson(text);
  if (/^(0x)?([0-9a-fA-F]{64}|[0-9a-fA-F]{128})$/.test(text)) return Buffer.from(text.replace(/^0x/, ''), 'hex');
  if (/^[1-9A-HJ-NP-Za-km-z]{40,96}$/.test(text)) {
    const decoded = b58Decode(text);
    if (isKeyLength(decoded)) return decoded;
    decoded.fill(0);
  }
  return canonicalBase64(text);
}
export function parseSolanaSecret(input) {
  const raw = decodeSolanaSecret(input);
  try {
    ensure(isKeyLength(raw), KEY_FORMATS);
    const seed32 = raw.subarray(0, 32);
    const { pub32 } = ed25519KeyPairFromSeed(seed32);
    const matches = raw.length === 32 || raw.subarray(32).equals(pub32);
    ensure(matches, 'Solana 64-byte keypair public key does not match seed');
    return { seed32, pub32, keypair64: Buffer.concat([seed32, pub32]), address: b58Encode(pub32) };
  } catch (err) {
    raw?.fill(0);
    throw err;
  }
}
export function encodeShortVec(val) {
  let n = Number(val);
  ensure(Number.isInteger(n) && n >= 0 && n <= 0xffff, 'invalid Solana compact-u16');
  const out = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n >>= 7;
  }
  return Buffer.from([...out, n]);
}
export function decodeShortVec(buf, offset = 0) {
  let value = 0;
  for (let i = 0; i < 3 && offset + i < buf.length; i++) {
    const b = buf[offset + i];
    if ((i > 0 && b === 0) || (i === 2 && b > 3)) break;
    value |= (b & 0x7f) << (7 * i);
    if ((b & 0x80) === 0) return { value, bytesRead: i + 1 };
  }
  throw new ProtocolError('corrupt Solana compact-u16');
}
export function offchainMessage(chain, message) {
  const bytes = Buffer.isBuffer(message) ? message : Buffer.from(String(message), 'utf8');
  ensure(/^[a-z0-9-]{1,48}$/.test(chain), 'invalid message domain');
  const header = Buffer.from(`octra:offchain:v1\n${chain}\n${bytes.length}\n`, 'ascii');
  return Buffer.concat([Buffer.from([0xff]), header, bytes]);
}
export function signSolanaMessage(seed32, message, chain = 'solana') {
  return withEd25519KeyPair(seed32, ({ privateKey, pub32 }) => {
    const msgBuf = offchainMessage(chain, message);
    const sig = crypto.sign(null, msgBuf, privateKey);
    const base = {
      scheme: 'solana-offchain-ed25519-v1',
      signed_payload_b64: msgBuf.toString('base64'),
      address: b58Encode(pub32)
    };
    return { ...base, signature_b58: b58Encode(sig), signature_hex: '0x' + sig.toString('hex') };
  });
}
function decodeKey32(text, label) {
  const buf = b58Decode(text);
  ensure(buf.length === 32, `invalid Solana ${label}: ${text}`);
  return buf;
}
export function buildSolanaTransferTx({ seed32, toAddress, lamports, recentBlockhash }) {
  return withEd25519KeyPair(seed32, ({ privateKey, pub32 }) => {
    const [toPub32, blockhash] = [decodeKey32(toAddress, 'recipient address'), decodeKey32(recentBlockhash, 'blockhash')];
    const amount = BigInt(lamports);
    ensure(amount > 0n, 'transfer lamports must be greater than zero');
    ensure(amount <= UINT64_MAX, 'transfer lamports exceed uint64');
    const same = pub32.equals(toPub32);
    const accounts = same ? [pub32] : [pub32, toPub32];
    const systemProgramIndex = accounts.push(Buffer.alloc(32)) - 1;
    const data = Buffer.alloc(12);
    data.writeUInt32LE(2, 0);
    data.writeBigUInt64LE(amount, 4);
    const msg = Buffer.concat([
      Buffer.from([1, 0, 1]),
      encodeShortVec(accounts.length),
      ...accounts,
      blockhash,
      encodeShortVec(1),
      Buffer.from([systemProgramIndex, 2, 0, same ? 0 : 1, data.length]),
      data
    ]);
    const sig = crypto.sign(null, msg, privateKey);
    const raw = Buffer.concat([encodeShortVec(1), sig, msg]);
    const head = { raw, raw_b64: raw.toString('base64'), signature: b58Encode(sig) };
    return { ...head, from: b58Encode(pub32), to: toAddress, lamports: amount.toString() };
  });
}
function validateSolanaMessageBody(msg, header, versioned, numKeys, required, bodyStart) {
  const check = (ok, message) => ensure(ok, message, ProtocolError);
  check(numKeys <= 256 && msg[header + 1] <= required && msg[header + 2] <= numKeys - required, 'corrupt Solana message header');
  let pos = bodyStart + 32;
  check(pos <= msg.length, 'truncated Solana recent blockhash');
  const vec = () => {
    const r = decodeShortVec(msg, pos);
    pos += r.bytesRead;
    return r.value;
  };
  let maxAccIdx = -1;
  for (let i = vec(); i > 0; i--) {
    check(pos < msg.length && msg[pos++] < numKeys, 'corrupt Solana instruction program index');
    const accCount = vec();
    check(pos + accCount <= msg.length, 'truncated Solana instruction accounts');
    for (let j = 0; j < accCount; j++) if (msg[pos + j] > maxAccIdx) maxAccIdx = msg[pos + j];
    pos += accCount;
    const dLen = vec();
    pos += dLen;
    check(pos <= msg.length, 'truncated Solana instruction data');
  }
  let totalAccounts = numKeys;
  if (versioned) {
    for (let i = vec(); i > 0; i--) {
      pos += 32;
      check(pos <= msg.length, 'truncated Solana address lookup table');
      const wLen = vec();
      pos += wLen;
      check(pos <= msg.length, 'truncated Solana lookup writable indexes');
      const rLen = vec();
      pos += rLen;
      check(pos <= msg.length, 'truncated Solana lookup readonly indexes');
      check(wLen + rLen > 0, 'empty Solana address lookup table entry');
      totalAccounts += wLen + rLen;
    }
  }
  check(totalAccounts <= 256, 'Solana message exceeds 256 account limit');
  check(maxAccIdx < totalAccounts, 'Solana instruction account index out of bounds');
  check(pos === msg.length, 'trailing bytes in Solana message');
}
export function signSolanaWireTx({ seed32, txB64 }) {
  return withEd25519KeyPair(seed32, ({ privateKey, pub32 }) => {
    const check = (ok, message) => ensure(ok, message, ProtocolError);
    const [from, raw] = [b58Encode(pub32), canonicalBase64(String(txB64 || '').trim())];
    check(raw, 'Solana transaction must be canonical base64');
    check(raw.length >= 68, 'Solana serialized transaction too short');
    const { value: numSigs, bytesRead: sigStart } = decodeShortVec(raw, 0);
    const msgStart = sigStart + numSigs * SIG_LEN;
    check(numSigs > 0 && raw.length > msgStart, 'corrupt Solana transaction signature section');
    const msg = raw.subarray(msgStart);
    const versioned = msg[0] >= VERSION_0;
    check(!versioned || msg[0] === VERSION_0, 'unsupported Solana message version');
    const header = versioned ? 1 : 0;
    check(msg.length >= header + 4, 'corrupt Solana message header');
    const required = msg[header];
    check(required === numSigs, 'Solana signature count does not match the message header');
    const { value: numKeys, bytesRead } = decodeShortVec(msg, header + 3);
    const keysStart = header + 3 + bytesRead;
    const bodyStart = keysStart + numKeys * 32;
    check(numKeys >= required && msg.length >= bodyStart, 'corrupt Solana account key list');
    validateSolanaMessageBody(msg, header, versioned, numKeys, required, bodyStart);
    const keyAt = i => msg.subarray(keysStart + i * 32, keysStart + (i + 1) * 32);
    const signerIndex = Array.from({ length: required }, (_, i) => i).findIndex(i => keyAt(i).equals(pub32));
    ensure(signerIndex >= 0, `Solana wallet ${from} is not a required signer of this transaction`);
    crypto.sign(null, msg, privateKey).copy(raw, sigStart + signerIndex * SIG_LEN);
    const signature = b58Encode(raw.subarray(sigStart, sigStart + SIG_LEN));
    return { raw, raw_b64: raw.toString('base64'), signature, signer_index: signerIndex, from, versioned };
  });
}
const fp = a => ((a % ED25519_P) + ED25519_P) % ED25519_P;
function fpPow(base, exp) {
  let result = 1n;
  let b = fp(base);
  for (let e = exp; e > 0n; e >>= 1n) {
    if (e & 1n) result = fp(result * b);
    b = fp(b * b);
  }
  return result;
}
export function isOnEd25519Curve(buf32) {
  const b = Buffer.isBuffer(buf32) ? buf32 : Buffer.from(buf32);
  if (b.length !== 32) return false;
  const y = b.reduceRight((acc, byte) => (acc << 8n) | BigInt(byte), 0n) & ((1n << 255n) - 1n);
  if (y >= ED25519_P) return false;
  const y2 = fp(y * y);
  const [u, v] = [fp(y2 - 1n), fp(ED25519_D * y2 + 1n)];
  if (v === 0n) return false;
  return u === 0n || fpPow(fp(u * v), (ED25519_P - 1n) >> 1n) === 1n;
}
function findSolanaPda(seeds, programId) {
  const suffix = Buffer.from('ProgramDerivedAddress', 'ascii');
  for (let bump = 255; bump >= 0; bump--) {
    const preimage = Buffer.concat([...seeds, Buffer.from([bump]), programId, suffix]);
    const candidate = crypto.createHash('sha256').update(preimage).digest();
    if (!isOnEd25519Curve(candidate)) return candidate;
  }
  throw new CryptoError('unable to derive Solana PDA');
}
export function deriveSnsDomainKey(rawDomain) {
  const domain = `${rawDomain || ''}`.trim().toLowerCase();
  const valid = domain.length <= 255 && /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.sol$/.test(domain);
  ensure(valid, `invalid .sol domain: ${rawDomain}`);
  const [labels, nameProgram] = [domain.slice(0, -4).split('.').reverse(), b58Decode(SNS_NAME_PROGRAM_ID)];
  let key = b58Decode(SNS_SOL_TLD_AUTHORITY);
  let parent = key;
  for (const [depth, label] of labels.entries()) {
    parent = key;
    const hashed = crypto
      .createHash('sha256')
      .update(`SPL Name Service${depth > 0 ? '\x00' : ''}${label}`)
      .digest();
    key = findSolanaPda([hashed, Buffer.alloc(32), parent], nameProgram);
  }
  return { domain, key: b58Encode(key), parent: b58Encode(parent), program: SNS_NAME_PROGRAM_ID };
}
