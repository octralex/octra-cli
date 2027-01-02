import { ensure } from './crypto-kdf.js';
import { errorMessage, ProtocolError, RpcError } from './errors.js';
import { requireResult, rpcReader } from './octra-privacy.js';
const DEVNET_WIDE_PROFILES = new Set([
  '86a3e354b18cad2cd2ec35c63a61924aa78363fef2e93e1b5f5b37badd7d0c0c',
  '1d46b19e336be6978b7a27b3fc04eda930cd58114858fd8a822c29c2e96ff13a'
]);
export const WALLET_ENTRY_KEYS = Object.freeze(['aes_kat', 'new_pubkey', 'owner_cipher', 'owner_proof']);
export const WALLET_RENEWAL_KEYS = Object.freeze([
  'aes_kat',
  'amount_commitment',
  'new_cipher',
  'new_pubkey',
  'new_zero_proof',
  'old_zero_proof',
  'owner_cipher',
  'owner_proof',
  'source_cipher_hash'
]);
export function parseProofPolicy(status) {
  ensure(status && typeof status === 'object', 'network proof arithmetic is unavailable', RpcError);
  const { proof_math: mode, proof_key: key = false } = status;
  ensure(mode === 'wide' || mode === 'prior', 'network proof arithmetic is unavailable', RpcError);
  ensure(typeof key === 'boolean', 'network proof key policy is unavailable', RpcError);
  return (mode === 'wide' ? 1 : 0) | (key ? 2 : 0);
}
export async function readPvacMigrationStatus(rpc, address) {
  const res = requireResult(await rpcReader(rpc)('octra_pvacMigrationStatus', [address]), 'octra_pvacMigrationStatus');
  ensure(res.address === address, 'octra_pvacMigrationStatus address mismatch', ProtocolError);
  let rule;
  if (Object.hasOwn(res, 'proof_math')) rule = parseProofPolicy(res);
  else {
    const rt = await rpc.runtimeVersion();
    const wide =
      rt?.chain_id === 'octra-devnet-9871-cluster' &&
      rt?.consensus_profile === 16 &&
      DEVNET_WIDE_PROFILES.has(String(rt?.runtime_profile_hash || ''));
    ensure(wide, 'network proof arithmetic is unavailable', RpcError);
    rule = 1;
  }
  return { rule, walletEntry: Boolean(res.wallet_entry), keySwitchAdmitted: res.key_switch_admitted !== false };
}
export async function readProofPolicy(rpc, address) {
  return (await readPvacMigrationStatus(rpc, address)).rule;
}
export async function isMainnetRpc(rpc) {
  if (rpc?.network === 'mainnet') return true;
  if (rpc?.network === 'devnet') return false;
  if (typeof rpc?.runtimeVersion === 'function')
    return String((await rpc.runtimeVersion())?.chain_id || '').trim() === 'octra-mainnet';
  return false;
}
export function assertExactStringFields(obj, expectedKeys, label) {
  const keys = Object.keys(obj).sort();
  const exact = keys.length === expectedKeys.length && keys.every((k, i) => k === expectedKeys[i]);
  ensure(exact, `${label} payload keys mismatch (got ${keys.join(', ')})`, ProtocolError);
  for (const k of expectedKeys)
    ensure(typeof obj[k] === 'string' && obj[k].length > 0, `${label} missing non-empty "${k}"`, ProtocolError);
}
export function planKeySwitchMode(mig, isMainnet, reg, locked) {
  const { rule } = mig;
  const useWalletEntry = !locked && (mig.walletEntry || (!mig.keySwitchAdmitted && isMainnet));
  const useWalletRenewal = locked && (!mig.keySwitchAdmitted || isMainnet);
  if (!locked) {
    ensure(!reg.current, 'PVAC key is already registered and current');
    if (useWalletEntry) {
      ensure((rule & 2) !== 0, 'wallet_entry requires network key ownership proof policy', RpcError);
      ensure(
        !reg.registered,
        'PVAC key is already registered. wallet_entry is only valid for first-time registration',
        ProtocolError
      );
    }
  } else if (useWalletRenewal) {
    ensure((rule & 2) !== 0, 'wallet_renewal requires network key ownership proof policy', RpcError);
    ensure(reg.current, 'wallet_renewal requires a registered current PVAC key', ProtocolError);
  }
  const msg = useWalletEntry
    ? 'wallet_entry'
    : useWalletRenewal
      ? 'wallet_renewal'
      : 'encryption key switch | new_key:' + reg.local.key_hash_hex.slice(0, 16);
  const expectedKeys = useWalletEntry ? WALLET_ENTRY_KEYS : useWalletRenewal ? WALLET_RENEWAL_KEYS : null;
  return { useWalletEntry, useWalletRenewal, msg, expectedKeys };
}
function formatErrorText(v) {
  if (typeof v === 'string') return v.trim();
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    if (!Array.isArray(v) && !Object.keys(v).length) return '';
    try {
      return JSON.stringify(v);
    } catch (err) {
      return errorMessage(err);
    }
  }
  return String(v).trim();
}
export function assertTxOk(res, label) {
  if (res?.ok) return res;
  const state = res?.state || (res?.tx_hash ? 'unknown' : 'failed');
  const errData = formatErrorText(res?.error?.data);
  const baseMsg =
    formatErrorText(res?.tx_error) || formatErrorText(res?.error?.message) || formatErrorText(res?.status) || 'submission failed';
  const detail = errData && !baseMsg.includes(errData) ? `${baseMsg} (${errData})` : baseMsg;
  const uncertain = ['unknown', 'pending'].includes(state);
  const tail = res?.tx_hash ? ` (tx_hash: ${res.tx_hash}${uncertain ? ', verify before retrying' : ''})` : '';
  const err = new RpcError(`${label} ${uncertain ? state : 'failed'}: ${detail}${tail}`);
  if (res?.tx_hash) err.tx_hash = res.tx_hash;
  err.state = state;
  throw err;
}
