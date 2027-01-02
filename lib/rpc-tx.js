import crypto from 'node:crypto';
import { b58Encode, canonicalBase64, ensure, sha256Hex } from './crypto-kdf.js';
import { formatOctRaw, NETWORKS } from './networks.js';
const PRIVACY_CLASSES = ['scoped', 'sealed', 'circle', 'public'];
const [PROGRAM_OPS, PVAC_FEE_OPS] = [
  ['deploy_circle', 'circle_program_update'],
  ['encrypt', 'decrypt', 'stealth', 'claim', 'key_switch']
];
const PROGRAM_SIGN_OPS = new Set(
  'deploy program_deploy program_upgrade call program_exec multi_exec upgrade program_owner'.split(' ')
);
const [WASM_V1_HEADER, MAX_BYTES] = [Buffer.from('0061736d01000000', 'hex'), '33554432'];
const lengthPrefixed = fields =>
  Buffer.concat(
    fields.flatMap(f => {
      const [body, len] = [Buffer.isBuffer(f) ? f : Buffer.from(String(f), 'utf8'), Buffer.alloc(4)];
      return (len.writeUInt32BE(body.length, 0), [len, body]);
    })
  );
const h256 = (tag, parts) => crypto.createHash('sha256').update(`${tag}\0`).update(lengthPrefixed(parts)).digest();
export function deriveCircleId(deployer, nonce, deployBody) {
  const [payloadHash, nonceBe] = [h256('octra:circle_deploy_payload:v1', [deployBody]).toString('hex'), Buffer.alloc(8)];
  nonceBe.writeBigUInt64BE(BigInt(nonce), 0);
  let b58 = b58Encode(h256('octra:circle_deploy_id:v1', [deployer, nonceBe, payloadHash])) || '1';
  while (b58.length < 44) b58 += b58;
  return 'oct' + b58.slice(0, 44);
}
export function normalizePrivacyClass(raw = 'scoped') {
  if (raw === null || raw === '') return 'scoped';
  const cls = String(raw).trim().toLowerCase();
  const known = PRIVACY_CLASSES.includes(cls);
  ensure(known, `unsupported privacy class "${raw}" (expected scoped, sealed, circle, or public)`);
  return cls;
}
export function deployPayloadJson(codeB64, { privacyClass = 'scoped' } = {}) {
  const cls = normalizePrivacyClass(privacyClass);
  const pub = cls === 'public';
  const modes = { runtime: 'wasm_v1', privacy_class: cls, browser_mode: pub ? 'gateway_allowed' : 'native_sealed' };
  const refs = { resource_mode: pub ? 'public_resources' : 'sealed_read', code_b64: codeB64, policy_hash: null };
  const limits = {
    max_stable_bytes: MAX_BYTES,
    max_assets_bytes: MAX_BYTES,
    max_inline_value: '65536',
    max_wasm_bytes: MAX_BYTES
  };
  return JSON.stringify({ ...modes, ...refs, members_root: null, export_policy: null, limits });
}
export function formatTimestamp(ts) {
  const s = String(ts);
  return /[.eE]/.test(s) ? s : `${s}.0`;
}
function canonicalTx(tx) {
  ensure(Number.isSafeInteger(tx.nonce) && tx.nonce >= 0, 'transaction nonce must be a non-negative integer');
  ensure(typeof tx.timestamp === 'number' && Number.isFinite(tx.timestamp) && tx.timestamp > 0, 'invalid transaction timestamp');
  const field = key => `"${key}":${JSON.stringify(tx[key])}`;
  const fields = [...['from', 'to_', 'amount'].map(field), `"nonce":${tx.nonce}`, field('ou')];
  fields.push(`"timestamp":${formatTimestamp(tx.timestamp)}`);
  fields.push(`"op_type":${JSON.stringify(tx.op_type || 'standard')}`);
  fields.push(...['encrypted_data', 'message'].filter(key => tx[key]).map(field));
  return `{${fields.join(',')}}`;
}
export function txSigningPayload(tx, runtime = null) {
  const body = canonicalTx(tx);
  if (runtime?.tx_signing?.mode !== 'opening') return Buffer.from(body, 'utf8');
  const [chain, op] = [String(runtime.chain_id || ''), tx.op_type || 'standard'];
  const domain = String(runtime.tx_signing.domain || chain);
  ensure(chain, 'missing chain_id or signing domain from RPC runtimeVersion');
  const scoped =
    op === 'deploy_circle' || op.startsWith('circle_')
      ? 'circle'
      : op === 'stealth' || op === 'claim'
        ? op
        : PROGRAM_SIGN_OPS.has(op)
          ? 'program'
          : '';
  if (scoped) return lengthPrefixed([`octra:transaction:${scoped}`, chain, domain, body]);
  if (chain === domain) return lengthPrefixed(['octra:transaction:network', chain, body]);
  return lengthPrefixed(['octra:transaction:scope', chain, domain, body]);
}
export function octraTxHash(signedTx) {
  const f = (k, v) => `"${k}":${JSON.stringify(v ?? null)}`;
  const { from, to_, amount, nonce, ou, timestamp, signature, op_type, public_key, message, encrypted_data } = signedTx;
  const fields = [
    f('from', from),
    f('to_', to_),
    f('amount', String(amount)),
    `"nonce":${nonce}`,
    f('ou', String(ou)),
    `"timestamp":${formatTimestamp(timestamp)}`,
    f('signature', signature),
    f('op_type', op_type || 'standard'),
    f('public_key', public_key || null),
    f('message', message || null),
    f('encrypted_data', encrypted_data || null)
  ];
  return sha256Hex(`{${fields.join(',')}}`);
}
export function estimateCircleCallWork(method, meta = null, payloadBytes = 0) {
  const [entries, bytes, payload] = [meta?.kv_entries, meta?.kv_bytes, payloadBytes].map(v =>
    BigInt(Math.max(0, Math.trunc(Number(v) || 0)))
  );
  const [base, floor] =
    method === 'spawn_next'
      ? [2000000n + entries * 3000n + bytes * 2n + payload * 8n, 4000000n]
      : method === 'put_blob' || method === 'put_context'
        ? [950000n + (entries + 1n) * 2600n + ((bytes + payload) * 9n) / 5n, 2200000n]
        : [900000n + entries * 2600n + (bytes * 3n) / 2n + payload * 3n, 2000000n];
  const scaled = (base * 16n + 9n) / 10n;
  const need = scaled > floor ? scaled : floor;
  return need > 20000000n ? 20000000n : need;
}
export function checkSigningNetwork(runtime, network, expectedNetwork = '') {
  const target = network === 'custom' ? expectedNetwork : network;
  const chainId = Object.hasOwn(NETWORKS, target) && NETWORKS[target].chain_id;
  ensure(chainId, 'select mainnet or devnet explicitly before signing on a custom RPC');
  ensure(
    runtime?.chain_id === chainId && (!expectedNetwork || target === expectedNetwork),
    'RPC network does not match the selected chain. no transaction signed'
  );
  if (target === 'devnet' && runtime.tx_signing === undefined) return;
  const expected = runtime.tx_signing?.mode === 'opening' && runtime.tx_signing.domain === chainId;
  ensure(expected, 'unexpected transaction signing mode or domain. no transaction signed');
}
export function checkFee(opType, ou) {
  const cap = PROGRAM_OPS.includes(opType) ? 1000000n : PVAC_FEE_OPS.includes(opType) ? 350000n : 50000n;
  const [allowed, limit] = [/^[1-9]\d{0,6}$/.test(String(ou)) && BigInt(ou) <= cap, formatOctRaw(cap)];
  ensure(allowed, `invalid fee or fee above the local limit of ${limit} OCT. no transaction signed`);
  return String(ou);
}
export function parseWasmUpgradePayload(input) {
  const encoded = input?.codeB64;
  const packed = typeof encoded === 'string' && encoded !== '';
  const accepted = packed || input instanceof Uint8Array;
  ensure(accepted, 'WASM input must be a Buffer or { codeB64, fallbackOu }, not a file path');
  const rawBytes = packed ? canonicalBase64(encoded) : Buffer.from(input);
  ensure(rawBytes?.subarray(0, 8).equals(WASM_V1_HEADER), 'invalid WASM binary');
  const codeB64 = rawBytes.toString('base64');
  const fallbackOu = input.fallbackOu ?? Math.max(200000, codeB64.length * 16 + 4096);
  ensure(Number.isSafeInteger(fallbackOu) && fallbackOu > 0, 'WASM fallbackOu must be a positive integer');
  const version = rawBytes.toString('latin1').match(/octracloud-wasm\/\d+\.\d+(?:\.\d+)?/)?.[0] || '';
  const byteLength = rawBytes.length;
  return { rawBytes, bytes: rawBytes, codeB64, fallbackOu, sha256: sha256Hex(rawBytes), version, byteLength };
}
