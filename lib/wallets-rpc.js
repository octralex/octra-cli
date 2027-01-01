import { b58Decode, CIRCLE_RE } from './crypto-kdf.js';
import { canonicalChainId, NETWORKS } from './networks.js';
import { MAX_OCTRA_RPC_BYTES, pinnedFetch, readBoundedJson as readBoundedSsrfJson, resolveSafeEndpoint } from './ssrf.js';
import { OctraError, errorMessage, RpcError, ValidationError, ProtocolError } from './errors.js';
export const readBoundedJson = (res, maxBytes = 4 * 1024 * 1024) => readBoundedSsrfJson(res, maxBytes, 'RPC response');
function chain(id, family, unit, decimals, default_rpc, validate, chain_id) {
  const validateAddress = typeof validate === 'function' ? validate : a => validate.test(a);
  return { id, family, unit, decimals, default_rpc, validateAddress, ...(chain_id ? { chain_id } : {}) };
}
const isSolAddress = a => {
  if (typeof a !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) return false;
  try {
    return b58Decode(a).length === 32;
  } catch (err) {
    if (err instanceof ValidationError) return false;
    throw err;
  }
};
const evm = (id, num, host) => chain(id, 'evm', 'ETH', 18, 'https://' + host + '.publicnode.com', /^0x[0-9a-f]{40}$/i, num);
const sol = (id, network) => chain(id, 'solana', 'SOL', 9, 'https://api.' + network + '.solana.com', isSolAddress);
export const EXTERNAL_CHAINS = {
  octra: chain('octra', 'octra', 'OCT', 6, NETWORKS.mainnet.rpc_url, CIRCLE_RE),
  'octra-devnet': chain('octra-devnet', 'octra', 'OCT', 6, NETWORKS.devnet.rpc_url, CIRCLE_RE),
  evm: evm('evm', 1, 'ethereum-rpc'),
  base: evm('base', 8453, 'base-rpc'),
  arbitrum: evm('arbitrum', 42161, 'arbitrum-one-rpc'),
  sepolia: evm('sepolia', 11155111, 'ethereum-sepolia-rpc'),
  solana: sol('solana', 'mainnet-beta'),
  'solana-devnet': sol('solana-devnet', 'devnet'),
  btc: chain('btc', 'btc', 'BTC', 8, 'https://mempool.space/api', /^(bc1[a-z0-9]{25,90}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/)
};
const methods = list => new Set(list.split(/\s+/));
const readonly = {
  evm: methods(
    'eth_call eth_getBalance eth_getTransactionCount eth_getTransactionReceipt eth_getTransactionByHash eth_blockNumber eth_chainId eth_gasPrice eth_maxPriorityFeePerGas eth_estimateGas eth_getCode eth_getLogs eth_feeHistory'
  ),
  solana: methods(
    'getBalance getAccountInfo getTokenAccountsByOwner getTokenAccountBalance getLatestBlockhash getSignaturesForAddress getTransaction simulateTransaction getSlot getVersion getHealth'
  ),
  octra: methods(
    'circle_view octra_circleView circle_info octra_circle_info octra_circleInfo circle_asset node_status node_version octra_runtimeVersion epoch_current epoch_get octra_balance octra_account octra_nonce octra_publicKey octra_validateAddress octra_supply octra_status octra_recommendedFee octra_transaction octra_transactionsByAddress octra_contractAbi octra_programAbi vm_contract octra_programInfo octra_contractStorage octra_programStorage contract_call octra_programCall contract_receipt octra_programReceipt octra_listContracts octra_listPrograms octra_tokensByAddress octra_tokenTransfersByAddress octra_pvacStatus octra_pvacPubkey octra_viewPubkey octra_stealthOutputs octra_stealthOutputsPage'
  )
};
export function normalizeChain(name) {
  try {
    return EXTERNAL_CHAINS[canonicalChainId(name)];
  } catch (err) {
    throw new ValidationError(errorMessage(err), { cause: err });
  }
}
export function hexQuantity(value, label) {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(value)) throw new ProtocolError('invalid hex ' + label);
  return BigInt(value);
}
export const resolveSafeOutboundRpc = rawUrl => resolveSafeEndpoint(rawUrl, { allowPrivate: false, requireHttps: true });
export const assertSafeOutboundRpcUrl = async rawUrl => (await resolveSafeOutboundRpc(rawUrl)).url;
export async function fetchJson(url, options = {}, timeout = 15000, pinned = null) {
  try {
    const cfg = { allowPrivate: false, requireHttps: !pinned, maxBytes: MAX_OCTRA_RPC_BYTES, label: 'RPC response', pinned };
    const res = await pinnedFetch(url, { ...options, signal: AbortSignal.timeout(timeout) }, cfg);
    if (!res.ok) {
      let cancelErr;
      await res.body?.cancel?.().catch(err => (cancelErr = err));
      throw new RpcError('RPC HTTP ' + res.status, cancelErr ? { cause: cancelErr } : undefined);
    }
    return await readBoundedJson(res);
  } catch (cause) {
    if (cause instanceof OctraError) throw cause;
    throw new RpcError(errorMessage(cause), { cause });
  }
}
export async function rpcEnvelope(url, method, params, allowLocalRpc, timeout) {
  const target = await resolveSafeEndpoint(url, { allowPrivate: Boolean(allowLocalRpc), requireHttps: !allowLocalRpc });
  const headers = { 'Content-Type': 'application/json' },
    body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  return fetchJson(target.url, { method: 'POST', headers, body }, timeout, target);
}
export async function jsonRpc(url, method, params = [], timeout = 15000, { allowLocalRpc = false } = {}) {
  const data = await rpcEnvelope(url, method, params, allowLocalRpc, timeout);
  if (data?.error) throw new RpcError(`${method} error: ${data.error.message || JSON.stringify(data.error)}`);
  if (!data || !Object.hasOwn(data, 'result')) throw new ProtocolError('missing RPC result for ' + method);
  return data.result;
}
export async function executeReadOnlyChainCall({ chain, rpcUrl = '', method, params = [] }) {
  const ch = normalizeChain(chain);
  const [url, m] = [rpcUrl || ch.default_rpc, String(method || '').trim()];
  if (!m) throw new ValidationError('RPC method required');
  const allow = readonly[ch.family];
  if (!allow || !allow.has(m)) throw new ValidationError(`method "${m}" is not in the read-only allowlist for ${ch.id}`);
  const result = await jsonRpc(url, m, Array.isArray(params) ? params : [params]);
  return { chain: ch.id, rpc_url: url, method: m, result };
}
