import crypto from 'node:crypto';
import { canonicalBase64, deriveAddressFromPub, ensure, normalizeWallet, openGcm, parsePrivateJson } from './crypto-kdf.js';
import { pkcs8FromRawEd25519, splitEpochBundle, useAndWipe, verifyEd25519 } from './crypto-kdf.js';
import { AuthError, CryptoError } from './errors.js';
const [subtle, ECDH_P256] = [globalThis.crypto.subtle, { name: 'ECDH', namedCurve: 'P-256' }];
const [P256_N, P256_POINT_LEN] = [0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n, 65];
const BUNDLE_LEN = 64;
const [MEMBER_WRAP_LEN, MIN_SEALED_LEN] = [12 + BUNDLE_LEN + 16, 12 + 16];
function p256ScalarFromSeed(seed) {
  const digest = crypto.createHash('sha256').update('octra:cloud:ecdh-p256:v1:').update(seed).digest();
  return useAndWipe(digest, () => {
    const d = (BigInt('0x' + digest.toString('hex')) % (P256_N - 1n)) + 1n;
    return Buffer.from(d.toString(16).padStart(64, '0'), 'hex');
  });
}
export async function deriveP256FromSeed(privB64) {
  const seed = Buffer.from(String(privB64 ?? ''), 'base64');
  let scalar = null;
  try {
    ensure(seed.length === 32, 'P-256 key derivation needs a 32-byte wallet seed', CryptoError);
    scalar = p256ScalarFromSeed(seed);
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(scalar);
    const pubRaw = ecdh.getPublicKey();
    const [d, x, y] = [scalar, pubRaw.subarray(1, 33), pubRaw.subarray(33)].map(part => part.toString('base64url'));
    const jwk = { kty: 'EC', crv: 'P-256', d, x, y };
    const privKey = await subtle.importKey('jwk', jwk, ECDH_P256, false, ['deriveBits']);
    return { privKey, pubRaw, pubB64: pubRaw.toString('base64') };
  } finally {
    seed.fill(0);
    scalar?.fill(0);
  }
}
async function importEcdhPub(pubB64) {
  const raw = canonicalBase64(pubB64, P256_POINT_LEN);
  ensure(raw && raw[0] === 0x04, 'member P-256 public key must be 65 bytes of uncompressed canonical base64', CryptoError);
  try {
    return await subtle.importKey('raw', raw, ECDH_P256, false, []);
  } catch (err) {
    throw new CryptoError('invalid member P-256 public key', { cause: err });
  }
}
async function deriveEnvelopeKek(privKey, pubKey, info, usage) {
  const shared = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: pubKey }, privKey, 256));
  try {
    const hkdf = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
    const params = { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info };
    return await subtle.deriveKey(params, hkdf, { name: 'AES-GCM', length: 256 }, false, [usage]);
  } finally {
    shared.fill(0);
  }
}
const envelopeInfo = (tag, circleId, epoch, recipientAddr, ephB64) =>
  Buffer.from(`octra:cloud:${tag}:${circleId}:${epoch}:${recipientAddr}:${ephB64}`, 'utf8');
const w2SigPayload = (...fields) => Buffer.from(`octra:cloud:w2:v1:${fields.join(':')}`, 'utf8');
export async function wrapEpochForMember(bundleRaw, recipientPubB64, circleId, epoch, recipientAddr, ownerSign = null) {
  const ownerPriv = ownerSign?.privB64 || ownerSign?.private_key;
  ensure(ownerPriv, 'owner signature required for new member envelopes', AuthError);
  ensure(bundleRaw?.length === BUNDLE_LEN, 'invalid epoch key bundle length', CryptoError);
  const owner = normalizeWallet({ private_key: ownerPriv, public_key: ownerSign.pubB64 || ownerSign.public_key });
  const recPub = await importEcdhPub(recipientPubB64);
  const eph = await subtle.generateKey(ECDH_P256, false, ['deriveBits']);
  const ephPubB64 = Buffer.from(await subtle.exportKey('raw', eph.publicKey)).toString('base64');
  const info = envelopeInfo('w2', circleId, epoch, recipientAddr, ephPubB64);
  const kek = await deriveEnvelopeKek(eph.privateKey, recPub, info, 'encrypt');
  const iv = crypto.randomBytes(12);
  const sealed = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: info }, kek, bundleRaw);
  const ctB64 = Buffer.concat([iv, Buffer.from(sealed)]).toString('base64');
  const payload = w2SigPayload(circleId, epoch, recipientAddr, recipientPubB64, ephPubB64, ctB64);
  const sigB64 = crypto.sign(null, payload, pkcs8FromRawEd25519(owner.private_key)).toString('base64');
  return `W2:${ephPubB64}:${ctB64}:${owner.public_key}:${sigB64}`;
}
function verifyW2Envelope(parts, circleId, epoch, recipientAddr, opts) {
  ensure(parts.length === 5, 'malformed W2 wrap', CryptoError);
  const [, ephB64, ctB64, ownerPubB64, sigB64] = parts;
  const ownerPub = canonicalBase64(ownerPubB64, 32);
  ensure(ownerPub, 'invalid W2 owner public key', CryptoError);
  const fromOwner = opts?.ownerAddress && deriveAddressFromPub(ownerPub) === opts.ownerAddress;
  ensure(fromOwner, 'W2 wrap signer does not match circle owner', AuthError);
  ensure(opts.recipientPubB64, 'recipient P-256 public key required to verify W2 wrap', AuthError);
  const payload = w2SigPayload(circleId, epoch, recipientAddr, opts.recipientPubB64, ephB64, ctB64);
  ensure(verifyEd25519(ownerPubB64, payload, sigB64), 'invalid W2 owner signature', AuthError);
}
export async function unwrapEpochForMember(wrapped, privKey, circleId, epoch, recipientAddr, opts = null) {
  const parts = typeof wrapped === 'string' ? wrapped.split(':') : [];
  const [kind, ephB64, ctB64] = parts;
  ensure(kind === 'W1' || kind === 'W2', 'invalid member wrap', CryptoError);
  if (kind === 'W2') verifyW2Envelope(parts, circleId, epoch, recipientAddr, opts);
  else {
    const optedIn = opts?.allowUnsignedLegacy && !opts.requireSigned;
    ensure(optedIn, 'unsigned W1 member key envelope rejected (owner signature required)', AuthError);
    ensure(parts.length === 3, 'malformed W1 wrap', CryptoError);
  }
  const sealed = canonicalBase64(ctB64, MEMBER_WRAP_LEN);
  ensure(sealed, `corrupt ${kind} wrap`, CryptoError);
  const info = envelopeInfo(kind.toLowerCase(), circleId, epoch, recipientAddr, ephB64);
  const ephPub = await importEcdhPub(ephB64);
  let bundle = null;
  try {
    const kek = await deriveEnvelopeKek(privKey, ephPub, info, 'decrypt');
    const algorithm = { name: 'AES-GCM', iv: sealed.subarray(0, 12), additionalData: info };
    bundle = Buffer.from(await subtle.decrypt(algorithm, kek, sealed.subarray(12)));
    return splitEpochBundle(bundle);
  } catch (err) {
    throw new CryptoError(`could not decrypt the ${kind} member key envelope`, { cause: err });
  } finally {
    bundle?.fill(0);
  }
}
export function normalizeSlotName(slot) {
  const name = `${slot || ''}`.trim().toLowerCase();
  const clean = name.replace(/^\/+|\/+$/g, '').replace(/\s+/g, '-');
  ensure(clean && clean.length <= 128, 'context slot name must be 1..128 characters');
  return clean;
}
function blindTag(slotKey, domain, name) {
  ensure(Buffer.isBuffer(slotKey) && slotKey.length === 32, 'slotKey must be 32 bytes', CryptoError);
  const label = `octra:cloud:${domain}:v1:${normalizeSlotName(name)}`;
  return crypto.createHmac('sha256', slotKey).update(label, 'utf8').digest('hex').slice(0, 32);
}
export const computeSlotTag = (slotKey, slotName) => blindTag(slotKey, 'slot', slotName);
export const computeSecretTag = (slotKey, secretName) => blindTag(slotKey, 'secret', secretName);
const VERIFIED_SIGNERS = new WeakMap();
function verifiedOwnerWallet(signer) {
  const cached = VERIFIED_SIGNERS.get(signer);
  const privDigest = crypto.createHash('sha256').update(String(signer.privB64)).digest('hex');
  if (cached && cached.address === signer.address && cached.pubB64 === signer.pubB64 && cached.privDigest === privDigest)
    return { address: signer.address, private_key: signer.privB64 };
  const owner = normalizeWallet({ address: signer.address, public_key: signer.pubB64, private_key: signer.privB64 });
  VERIFIED_SIGNERS.set(signer, { address: owner.address, pubB64: owner.public_key, privDigest });
  return owner;
}
export function ownerVaultKey(signer, circleId, epoch, purpose) {
  ensure(signer?.privB64 && signer.address, 'unlock with the Circle owner wallet', AuthError);
  const owner = verifiedOwnerWallet(signer);
  const info = Buffer.from(JSON.stringify(['octra:owner-vault:v2', owner.address, epoch, purpose]));
  const derive = seed => Buffer.from(crypto.hkdfSync('sha256', seed, Buffer.from(circleId, 'utf8'), info, 32));
  return useAndWipe(Buffer.from(owner.private_key, 'base64'), derive);
}
export function deriveSecretSubkey(encKey, circleId, epoch) {
  ensure(Buffer.isBuffer(encKey) && encKey.length === 32, 'encKey must be 32 bytes', CryptoError);
  const info = Buffer.from(`octra:cloud:secret-subkey:v1:${circleId}:${epoch}`, 'utf8');
  return Buffer.from(crypto.hkdfSync('sha256', encKey, Buffer.alloc(32), info, 32));
}
export const recordAad = (circleId, epoch, kind, scope = '') => `octra:cloud:e2e3:${circleId}:${epoch}:${kind}:${scope}`;
const aadBytes = aad => (aad ? Buffer.from(aad, 'utf8') : null);
export function encryptE2E3(encKey, epoch, plaintext, aad = '') {
  const iv = crypto.randomBytes(12);
  const seal = plain => {
    const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv, { authTagLength: 16 });
    const aadBuf = aadBytes(aad);
    if (aadBuf) cipher.setAAD(aadBuf);
    const body = cipher.update(plain);
    const tail = cipher.final();
    const tag = cipher.getAuthTag();
    const out = Buffer.allocUnsafe(12 + body.length + tail.length + 16);
    iv.copy(out, 0);
    body.copy(out, 12);
    if (tail.length) tail.copy(out, 12 + body.length);
    tag.copy(out, 12 + body.length + tail.length);
    return out;
  };
  ensure(Buffer.isBuffer(encKey) && encKey.length === 32, 'AES-256-GCM key must be 32 bytes', CryptoError);
  const packed = Buffer.isBuffer(plaintext) ? seal(plaintext) : useAndWipe(Buffer.from(String(plaintext), 'utf8'), seal);
  return `E2E3:${epoch}:${packed.toString('base64')}`;
}
export function parseE2E3(val) {
  if (typeof val !== 'string' || !val.startsWith('E2E3:')) return null;
  const sep = val.indexOf(':', 5);
  if (sep <= 5 || sep >= val.length - 1) return null;
  const first = val.charCodeAt(5);
  if (first < 49 || first > 57) return null;
  for (let i = 6; i < sep; i++) {
    const c = val.charCodeAt(i);
    if (c < 48 || c > 57) return null;
  }
  const epoch = Number(val.slice(5, sep));
  return Number.isSafeInteger(epoch) ? { epoch, b64: val.slice(sep + 1) } : null;
}
export function decryptE2E3(val, keysByEpoch, aadForEpoch) {
  const parsed = parseE2E3(val);
  ensure(parsed, 'not an E2E3 ciphertext', CryptoError);
  const { epoch, b64 } = parsed;
  const encKey = keysByEpoch instanceof Map ? keysByEpoch.get(epoch) : keysByEpoch?.[epoch];
  ensure(encKey, `missing key for epoch ${epoch}`, CryptoError);
  const raw = canonicalBase64(b64);
  ensure(raw && raw.length >= MIN_SEALED_LEN, 'corrupt ciphertext', CryptoError);
  const aad = typeof aadForEpoch === 'function' ? aadForEpoch(epoch) : aadForEpoch;
  const opened = openGcm(encKey, raw.subarray(0, 12), raw.subarray(12), aadBytes(aad));
  return { epoch, plaintext: useAndWipe(opened, plain => plain.toString('utf8')) };
}
function jsonBuckets(epoch) {
  const prefixLen = 6 + String(Number.isInteger(epoch) && epoch > 0 ? epoch : 10000).length;
  const fit = cap => Math.floor((cap - prefixLen) / 4) * 3 - MIN_SEALED_LEN;
  const small = [256, 512, 1024, fit(2048), 2048, 4096, fit(8192), 8192, fit(16384), 16384];
  return [...small, fit(24000), fit(24576)];
}
export function padJsonPlaintext(json, epoch = 10000) {
  const text = String(json);
  const size = Buffer.byteLength(text, 'utf8');
  const padded = Buffer.alloc(jsonBuckets(epoch).find(bucket => bucket >= size) ?? size, 0x20);
  padded.write(text, 'utf8');
  return padded;
}
export function encryptJsonE2E3(encKey, epoch, obj, aad = '', opts = null) {
  const json = JSON.stringify(obj);
  const plain = opts?.pad === false ? Buffer.from(json, 'utf8') : padJsonPlaintext(json, epoch);
  return useAndWipe(plain, () => encryptE2E3(encKey, epoch, plain, aad));
}
export function decryptJsonE2E3(val, keysByEpoch, aadForEpoch) {
  const { epoch, plaintext } = decryptE2E3(val, keysByEpoch, aadForEpoch);
  return { epoch, data: parsePrivateJson(plaintext, 'decrypted record is not valid JSON') };
}
