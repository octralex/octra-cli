import crypto from 'node:crypto';
import fs from 'node:fs';
import { isMainThread, parentPort } from 'node:worker_threads';
import { ensure, sha256Hex } from './crypto-kdf.js';
import { CryptoError, errorMessage, OctraError, ValidationError } from './errors.js';
export const PVAC_PROOF_KIND = Object.freeze({ AMOUNT: 0, REFRESH: 1, RANGE: 2, HISTORY: 3 });
export const PVAC_AES_KAT = '38ef214f42fc92da82c20dc20374ad63';
export const HFHE_PREFIX = 'hfhe_v1|';
export const RP_PREFIX = 'rp_v1|';
export const ZKZP_PREFIX = 'zkzp_v2|';
const [MAX_CIPHER_CHARS, MAX_BALANCE_LAYERS, MAX_BALANCE_RAW] = [8 * 1024 * 1024, 1024, 1000000000000000n];
const [MAX_KEY_CACHE, READY_POINTS] = [4, 2048];
const WASM_URL = new URL('../dist/pvac.wasm', import.meta.url);
let cachedInst = null;
let readyBuilt = false;
const keyCache = new Map();
function makeWasmInstance() {
  let mem = null;
  const dv = () => new DataView(mem.buffer);
  const imports = {
    env: {
      emscripten_notify_memory_growth() {},
      pvac_host_random(ptr, len) {
        if (!mem || ptr < 0 || len < 0 || (len > 0 && ptr === 0) || ptr + len > mem.buffer.byteLength) return -1;
        if (len === 0) return 0;
        try {
          crypto.randomFillSync(new Uint8Array(mem.buffer, ptr, len));
          return 0;
        } catch (err) {
          process.emitWarning('pvac_host_random failed: ' + errorMessage(err));
          return -1;
        }
      }
    },
    wasi_snapshot_preview1: {
      clock_time_get: (_id, _prec, outPtr) => (dv().setBigUint64(outPtr, BigInt(Date.now()) * 1000000n, true), 0),
      environ_sizes_get: (cPtr, sPtr) => (dv().setUint32(cPtr, 0, true), dv().setUint32(sPtr, 0, true), 0),
      environ_get: () => 0,
      fd_close: () => 0,
      fd_seek: () => 0,
      fd_read: (_fd, _iovs, _len, nPtr) => (dv().setUint32(nPtr, 0, true), 8),
      fd_write(_fd, iovs, iovsLen, nPtr) {
        let total = 0;
        const view = dv();
        for (let i = 0; i < iovsLen; i++) total += view.getUint32(iovs + i * 8 + 4, true);
        view.setUint32(nPtr, total, true);
        return 0;
      }
    }
  };
  const inst = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(WASM_URL)), imports);
  const e = inst.exports;
  mem = e.memory;
  if (typeof e._initialize === 'function') e._initialize();
  const api = { e, mem, poisoned: false, dv: () => new DataView(mem.buffer), u8: () => new Uint8Array(mem.buffer) };
  const kat = readKat(api);
  ensure(kat === PVAC_AES_KAT, `PVAC WASM AES KAT mismatch: ${kat}`, CryptoError);
  return api;
}
const getInst = () => (cachedInst ??= makeWasmInstance());
function ensureReady(inst) {
  if (readyBuilt) return;
  inst.e.pvac_ready_build(READY_POINTS);
  readyBuilt = true;
}
function alloc(inst, size) {
  const ptr = inst.e.malloc(Math.max(1, size));
  ensure(ptr !== 0, 'PVAC WASM memory allocation failed', CryptoError);
  return ptr;
}
function allocBytes(inst, buf) {
  const ptr = alloc(inst, buf.length);
  if (buf.length) inst.u8().set(buf, ptr);
  return ptr;
}
function freePtrs(inst, ...pairs) {
  if (inst.poisoned) return;
  for (const [fn, ptr] of pairs) if (ptr) fn(ptr);
}
function wipeAndFree(inst, ptr, len = 0) {
  if (!ptr) return;
  if (len > 0) inst.u8().fill(0, ptr, ptr + len);
  if (!inst.poisoned) inst.e.free(ptr);
}
function readKat(inst) {
  const ptr = alloc(inst, 16);
  try {
    inst.e.pvac_aes_kat(ptr);
    return Buffer.from(inst.u8().subarray(ptr, ptr + 16)).toString('hex');
  } finally {
    freePtrs(inst, [inst.e.free, ptr]);
  }
}
function serializePtr(inst, fn, handle) {
  ensure(handle, 'PVAC handle is missing', CryptoError);
  let [lenPtr, dataPtr] = [0, 0];
  try {
    lenPtr = alloc(inst, 4);
    inst.dv().setUint32(lenPtr, 0, true);
    dataPtr = fn(handle, lenPtr);
    const len = inst.dv().getUint32(lenPtr, true);
    ensure(dataPtr && len > 0, 'PVAC serialization failed', CryptoError);
    return Buffer.from(inst.u8().subarray(dataPtr, dataPtr + len));
  } finally {
    freePtrs(inst, [inst.e.pvac_free_bytes, dataPtr], [inst.e.free, lenPtr]);
  }
}
function deserializeHandle(inst, b64, fn, label) {
  const raw = Buffer.from(String(b64 || ''), 'base64');
  ensure(raw.length > 0, `empty ${label}`, ValidationError);
  const ptr = allocBytes(inst, raw);
  try {
    const handle = fn(ptr, raw.length);
    ensure(handle, `invalid ${label}`, CryptoError);
    return handle;
  } finally {
    freePtrs(inst, [inst.e.free, ptr]);
  }
}
const deserializePubkey = (inst, b64) => deserializeHandle(inst, b64, inst.e.pvac_deserialize_pubkey, 'PVAC public key');
function decodeCipherHandle(inst, cipherStr) {
  const text = String(cipherStr || '');
  ensure(text.length <= MAX_CIPHER_CHARS && text.startsWith(HFHE_PREFIX), 'invalid hfhe_v1 ciphertext', ValidationError);
  return deserializeHandle(inst, text.slice(HFHE_PREFIX.length), inst.e.pvac_deserialize_cipher, 'hfhe_v1 ciphertext');
}
function keypairForSeed(inst, privB64) {
  const raw = Buffer.from(String(privB64 || ''), 'base64');
  let seed = null;
  try {
    ensure(raw.length >= 32, 'Ed25519 private key must be at least 32 bytes', CryptoError);
    seed = Buffer.from(raw.subarray(0, 32));
  } finally {
    raw.fill(0);
  }
  const id = sha256Hex(seed);
  const hit = keyCache.get(id);
  if (hit) {
    seed.fill(0);
    keyCache.delete(id);
    keyCache.set(id, hit);
    return hit;
  }
  let [prm, seedPtr, pkOut, skOut, pk, sk] = [0, 0, 0, 0, 0, 0];
  try {
    prm = inst.e.pvac_default_params();
    ensure(prm, 'PVAC params allocation failed', CryptoError);
    [seedPtr, pkOut, skOut] = [allocBytes(inst, seed), alloc(inst, 4), alloc(inst, 4)];
    seed.fill(0);
    const dv = inst.dv();
    dv.setUint32(pkOut, 0, true);
    dv.setUint32(skOut, 0, true);
    inst.e.pvac_keygen_from_seed(prm, seedPtr, pkOut, skOut);
    [pk, sk] = [inst.dv().getUint32(pkOut, true), inst.dv().getUint32(skOut, true)];
    ensure(pk && sk, 'PVAC keygen from seed failed', CryptoError);
    const pkBytes = serializePtr(inst, inst.e.pvac_serialize_pubkey, pk);
    const entry = { pk, sk, pubkey_b64: pkBytes.toString('base64'), key_hash_hex: sha256Hex(pkBytes) };
    if (keyCache.size >= MAX_KEY_CACHE) {
      const [oldId, old] = keyCache.entries().next().value;
      keyCache.delete(oldId);
      freePtrs(inst, [inst.e.pvac_free_pubkey, old.pk], [inst.e.pvac_free_seckey, old.sk]);
    }
    keyCache.set(id, entry);
    return entry;
  } catch (err) {
    freePtrs(inst, [inst.e.pvac_free_pubkey, pk], [inst.e.pvac_free_seckey, sk]);
    throw err;
  } finally {
    seed.fill(0);
    wipeAndFree(inst, seedPtr, 32);
    freePtrs(inst, [inst.e.pvac_free_params, prm], [inst.e.free, pkOut], [inst.e.free, skOut]);
  }
}
function withActiveKey(inst, entry, remotePubkeyB64, { mode = 'active' } = {}, run) {
  if (!remotePubkeyB64 || remotePubkeyB64 === entry.pubkey_b64) return run(entry.pk, false);
  const rpk = deserializePubkey(inst, remotePubkeyB64);
  try {
    const allowed =
      mode === 'stored'
        ? inst.e.pvac_pubkey_matches_stored_secret(rpk, entry.pk, entry.sk) === 1
        : inst.e.pvac_pubkey_matches_secret_profile(rpk, entry.pk, entry.sk) === 1 ||
          inst.e.pvac_pubkey_is_key_bound_extension(rpk, entry.pk) === 1;
    ensure(allowed, 'registered PVAC key does not match this wallet secret', CryptoError);
    return run(rpk, true);
  } finally {
    freePtrs(inst, [inst.e.pvac_free_pubkey, rpk]);
  }
}
function parseAmountBig(raw) {
  const s = String(raw ?? '').trim();
  ensure(/^\d+$/.test(s), 'amount_raw must be a non-negative integer', ValidationError);
  const val = BigInt(s);
  ensure(val >= 0n && val <= MAX_BALANCE_RAW, 'amount_raw exceeds PVAC balance limit', ValidationError);
  return val;
}
function parseBytes32(hex, label) {
  const text = String(hex || '');
  ensure(/^[0-9a-f]{64}$/i.test(text), `${label} must be 32 hex bytes`, ValidationError);
  return Buffer.from(text, 'hex');
}
function pedersenBytes(inst, amountBig, blindBuf) {
  let [bPtr, outPtr, lenPtr] = [0, 0, 0];
  try {
    [bPtr, outPtr, lenPtr] = [allocBytes(inst, blindBuf), alloc(inst, 32), alloc(inst, 4)];
    inst.dv().setUint32(lenPtr, 0, true);
    const rc = inst.e.pvac_pedersen_commit_v2(amountBig, bPtr, outPtr, 32, lenPtr);
    ensure(rc === 0 && inst.dv().getUint32(lenPtr, true) === 32, 'pvac_pedersen_commit_v2 failed', CryptoError);
    return Buffer.from(inst.u8().subarray(outPtr, outPtr + 32));
  } finally {
    wipeAndFree(inst, bPtr, 32);
    freePtrs(inst, [inst.e.free, outPtr], [inst.e.free, lenPtr]);
  }
}
function decryptBalance(inst, { privB64, cipher, remotePubkeyB64 = '' }) {
  const entry = keypairForSeed(inst, privB64);
  let [ct, outPtr] = [0, 0];
  try {
    [ct, outPtr] = [decodeCipherHandle(inst, cipher), alloc(inst, 8)];
    const base_layers = inst.e.pvac_cipher_base_layer_count(ct);
    ensure(base_layers <= MAX_BALANCE_LAYERS, 'encrypted balance exceeds base layer limit', CryptoError);
    const has_key_proof = inst.e.pvac_cipher_has_key_bound_material(ct) === 1;
    const decodeWith = pk => {
      const okCur = inst.e.pvac_dec_value_i64(pk, entry.sk, ct, outPtr) !== 0;
      const cur = okCur ? inst.dv().getBigInt64(outPtr, true) : 0n;
      const okLeg = inst.e.pvac_dec_value_legacy_i64(pk, entry.sk, ct, outPtr) !== 0;
      const leg = okLeg ? inst.dv().getBigInt64(outPtr, true) : 0n;
      if (okCur && okLeg && cur !== leg) throw new CryptoError('ambiguous PVAC ciphertext decryption');
      const val = okCur ? cur : okLeg ? leg : -1n;
      const ok = (okCur || okLeg) && val >= 0n && val <= MAX_BALANCE_RAW;
      const has_canonical_r = inst.e.pvac_cipher_has_canonical_r_com(pk, ct) === 1;
      return { ok, raw: ok ? val.toString() : null, legacy: !okCur && okLeg, base_layers, has_key_proof, has_canonical_r };
    };
    const mode = remotePubkeyB64 && remotePubkeyB64 !== entry.pubkey_b64 ? 'stored' : 'active';
    return withActiveKey(inst, entry, remotePubkeyB64, { mode }, pk => decodeWith(pk));
  } finally {
    freePtrs(inst, [inst.e.pvac_free_cipher, ct]);
    wipeAndFree(inst, outPtr, 8);
  }
}
function encryptCipher(inst, { privB64, amountRaw, seedHex, remotePubkeyB64 = '' }) {
  const [entry, amountBig, seed] = [keypairForSeed(inst, privB64), parseAmountBig(amountRaw), parseBytes32(seedHex, 'seed')];
  let [seedPtr, comOut, lenPtr, ct] = [0, 0, 0, 0];
  try {
    [seedPtr, comOut, lenPtr] = [allocBytes(inst, seed), alloc(inst, 32), alloc(inst, 4)];
    seed.fill(0);
    return withActiveKey(inst, entry, remotePubkeyB64, { mode: 'active' }, pk => {
      ct = inst.e.pvac_enc_value_seeded(pk, entry.sk, amountBig, seedPtr);
      ensure(ct, 'PVAC encryption failed', CryptoError);
      const ctBytes = serializePtr(inst, inst.e.pvac_serialize_cipher, ct);
      inst.dv().setUint32(lenPtr, 0, true);
      const rc = inst.e.pvac_commit_ct_v2(pk, ct, comOut, 32, lenPtr);
      ensure(rc === 0 && inst.dv().getUint32(lenPtr, true) === 32, 'pvac_commit_ct_v2 failed', CryptoError);
      const commit_ct_b64 = Buffer.from(inst.u8().subarray(comOut, comOut + 32)).toString('base64');
      return { cipher_str: HFHE_PREFIX + ctBytes.toString('base64'), commit_ct_b64 };
    });
  } finally {
    seed.fill(0);
    wipeAndFree(inst, seedPtr, 32);
    freePtrs(inst, [inst.e.pvac_free_cipher, ct], [inst.e.free, comOut], [inst.e.free, lenPtr]);
  }
}
function subtractCipher(inst, { privB64, currentCipher, deltaCipher, remotePubkeyB64 = '' }) {
  const entry = keypairForSeed(inst, privB64);
  let [curCt, deltaCt, remCt] = [0, 0, 0];
  try {
    [curCt, deltaCt] = [decodeCipherHandle(inst, currentCipher), decodeCipherHandle(inst, deltaCipher)];
    return withActiveKey(inst, entry, remotePubkeyB64, { mode: 'active' }, pk => {
      remCt = inst.e.pvac_ct_sub(pk, curCt, deltaCt);
      ensure(remCt, 'PVAC ciphertext subtraction failed', CryptoError);
      const bytes = serializePtr(inst, inst.e.pvac_serialize_cipher, remCt);
      return { cipher_str: HFHE_PREFIX + bytes.toString('base64'), base_layers: inst.e.pvac_cipher_base_layer_count(remCt) };
    });
  } finally {
    freePtrs(inst, [inst.e.pvac_free_cipher, remCt], [inst.e.pvac_free_cipher, curCt], [inst.e.pvac_free_cipher, deltaCt]);
  }
}
function proveAmount(inst, args) {
  const { privB64, cipher, amountRaw, blindingHex, kind = 0, rule = 3, remotePubkeyB64 = '', useStoredKey = false } = args;
  ensure(Number.isInteger(kind) && kind >= 0 && kind <= 3, 'invalid PVAC proof kind', ValidationError);
  ensure(Number.isInteger(rule) && rule >= 0 && rule <= 3, 'invalid PVAC proof policy', ValidationError);
  const [entry, amountBig, blind] = [
    keypairForSeed(inst, privB64),
    parseAmountBig(amountRaw),
    parseBytes32(blindingHex, 'blind')
  ];
  let [ct, blindPtr, comPtr, proof] = [0, 0, 0, 0];
  try {
    [ct, blindPtr] = [decodeCipherHandle(inst, cipher), allocBytes(inst, blind)];
    const comBytes = pedersenBytes(inst, amountBig, blind);
    blind.fill(0);
    comPtr = allocBytes(inst, comBytes);
    return withActiveKey(inst, entry, remotePubkeyB64, { mode: useStoredKey ? 'stored' : 'active' }, pk => {
      proof = inst.e.pvac_prove_amount(pk, entry.sk, ct, amountBig, blindPtr, kind, rule);
      ensure(proof, 'PVAC zero-knowledge proof generation failed', CryptoError);
      let verified = false;
      if (args.selfCheck !== false) {
        ensureReady(inst);
        verified = inst.e.pvac_verify_amount(pk, ct, proof, comPtr, kind, rule) === 1;
        ensure(verified, 'local PVAC proof self-check failed', CryptoError);
      }
      const isRange = kind === PVAC_PROOF_KIND.RANGE;
      const fn = isRange ? inst.e.pvac_serialize_bound_range_proof : inst.e.pvac_serialize_zero_proof;
      const bytes = serializePtr(inst, fn, proof);
      const proof_str = (isRange ? RP_PREFIX : ZKZP_PREFIX) + bytes.toString('base64');
      return { proof_str, commitment_b64: comBytes.toString('base64'), verified };
    });
  } finally {
    blind.fill(0);
    wipeAndFree(inst, blindPtr, 32);
    freePtrs(inst, [inst.e.pvac_free_zero_proof, proof], [inst.e.pvac_free_cipher, ct], [inst.e.free, comPtr]);
  }
}
function inspectKey(inst, { privB64, remotePubkeyB64 }) {
  const entry = keypairForSeed(inst, privB64);
  if (!remotePubkeyB64) return { current: false, compatible: false, local_pubkey_b64: entry.pubkey_b64 };
  if (remotePubkeyB64 === entry.pubkey_b64)
    return { current: true, compatible: true, extends_local: false, matches_secret: true, matches_stored: true };
  const rpk = deserializePubkey(inst, remotePubkeyB64);
  try {
    const [e, pk, sk] = [inst.e, entry.pk, entry.sk];
    const [extends_local, legacy_profile] = [
      e.pvac_pubkey_is_key_bound_extension(rpk, pk) === 1,
      e.pvac_pubkey_is_legacy_v1_profile(rpk, pk) === 1
    ];
    const [matches_secret, matches_stored] = [
      e.pvac_pubkey_matches_secret_profile(rpk, pk, sk) === 1,
      e.pvac_pubkey_matches_stored_secret(rpk, pk, sk) === 1
    ];
    return {
      current: false,
      compatible: extends_local || legacy_profile || matches_secret,
      extends_local,
      legacy_profile,
      matches_secret,
      matches_stored
    };
  } finally {
    freePtrs(inst, [inst.e.pvac_free_pubkey, rpk]);
  }
}
export function clearPvacCache() {
  if (!cachedInst || cachedInst.poisoned) return keyCache.clear();
  for (const [id, entry] of [...keyCache.entries()]) {
    keyCache.delete(id);
    freePtrs(cachedInst, [cachedInst.e.pvac_free_pubkey, entry.pk], [cachedInst.e.pvac_free_seckey, entry.sk]);
  }
}
export function wipeWasmMemory() {
  const inst = cachedInst;
  if (!inst) return;
  clearPvacCache();
  new Uint8Array(inst.mem.buffer).fill(0);
  cachedInst = null;
  readyBuilt = false;
}
const OPS = {
  kat: inst => ({ kat: readKat(inst) }),
  pubkey: (inst, a) => (({ pubkey_b64, key_hash_hex }) => ({ pubkey_b64, key_hash_hex }))(keypairForSeed(inst, a.privB64)),
  inspect_key: inspectKey,
  decrypt_balance: decryptBalance,
  encrypt_cipher: encryptCipher,
  subtract_cipher: subtractCipher,
  prove_amount: proveAmount,
  pedersen_commit(inst, a) {
    const blind = parseBytes32(a.blindingHex, 'blinding');
    try {
      return { commitment_b64: pedersenBytes(inst, parseAmountBig(a.amountRaw), blind).toString('base64') };
    } finally {
      blind.fill(0);
    }
  }
};
export function handlePvacOp(op, args = {}) {
  if (op === 'wipe') return (wipeWasmMemory(), { ok: true, wiped: true });
  const fn = Object.hasOwn(OPS, op) ? OPS[op] : null;
  ensure(fn, `unknown PVAC worker op: ${op}`);
  const inst = getInst();
  try {
    return fn(inst, args);
  } catch (err) {
    if (err instanceof WebAssembly.RuntimeError || !(err instanceof OctraError)) {
      inst.poisoned = true;
      wipeWasmMemory();
    }
    throw err;
  } finally {
    if (args?.ephemeral) wipeWasmMemory();
  }
}
if (!isMainThread && parentPort) {
  parentPort.on('message', msg => {
    const { id, op, args } = msg || {};
    try {
      parentPort.postMessage({ id, ok: true, result: handlePvacOp(op, args) });
    } catch (err) {
      parentPort.postMessage({ id, ok: false, error: { code: err?.code || 'ERR_CRYPTO', message: errorMessage(err) } });
    }
  });
}
