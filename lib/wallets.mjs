import crypto from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';
import {
  buildSolanaTransferTx,
  decodeAbiString,
  deriveSnsDomainKey,
  ed25519KeyPairFromSeed,
  encodeErc20Call,
  ensNamehash,
  evmAddressFromPriv,
  formatDecimalUnits,
  isOnEd25519Curve,
  parseDecimalUnits,
  parsePrivHex32,
  parseSolanaSecret,
  signEvmPersonalMessage,
  signEvmTx1559,
  signSolanaMessage,
  offchainMessage,
  toEip55
} from './chains.mjs';
import { b58Decode, b58Encode, CIRCLE_RE, generateWallet, normalizeWallet } from './crypto.mjs';
import { NETWORKS, parseOctRaw } from './networks.mjs';
import { Rpc, Signer } from './rpc.mjs';

export function isPrimaryWalletAlias(name) {
  return ['octra', 'primary', 'default', 'octra-primary', 'octra-devnet'].includes(String(name || '').trim().toLowerCase());
}

export const EXTERNAL_CHAINS = {
  octra: {
    id: 'octra',
    family: 'octra',
    unit: 'OCT',
    decimals: 6,
    default_rpc: NETWORKS.mainnet.rpc_url,
    validateAddress: (a) => CIRCLE_RE.test(a)
  },
  'octra-devnet': {
    id: 'octra-devnet',
    family: 'octra',
    unit: 'OCT',
    decimals: 6,
    default_rpc: NETWORKS.devnet.rpc_url,
    validateAddress: (a) => CIRCLE_RE.test(a)
  },
  evm: {
    id: 'evm',
    family: 'evm',
    chain_id: 1,
    unit: 'ETH',
    decimals: 18,
    default_rpc: 'https://ethereum-rpc.publicnode.com',
    validateAddress: (a) => /^0x[0-9a-fA-F]{40}$/.test(a)
  },
  base: {
    id: 'base',
    family: 'evm',
    chain_id: 8453,
    unit: 'ETH',
    decimals: 18,
    default_rpc: 'https://base-rpc.publicnode.com',
    validateAddress: (a) => /^0x[0-9a-fA-F]{40}$/.test(a)
  },
  arbitrum: {
    id: 'arbitrum',
    family: 'evm',
    chain_id: 42161,
    unit: 'ETH',
    decimals: 18,
    default_rpc: 'https://arbitrum-one-rpc.publicnode.com',
    validateAddress: (a) => /^0x[0-9a-fA-F]{40}$/.test(a)
  },
  sepolia: {
    id: 'sepolia',
    family: 'evm',
    chain_id: 11155111,
    unit: 'ETH',
    decimals: 18,
    default_rpc: 'https://ethereum-sepolia-rpc.publicnode.com',
    validateAddress: (a) => /^0x[0-9a-fA-F]{40}$/.test(a)
  },
  solana: {
    id: 'solana',
    family: 'solana',
    unit: 'SOL',
    decimals: 9,
    default_rpc: 'https://api.mainnet-beta.solana.com',
    validateAddress: (a) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)
  },
  'solana-devnet': {
    id: 'solana-devnet',
    family: 'solana',
    unit: 'SOL',
    decimals: 9,
    default_rpc: 'https://api.devnet.solana.com',
    validateAddress: (a) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)
  },
  btc: {
    id: 'btc',
    family: 'btc',
    unit: 'BTC',
    decimals: 8,
    default_rpc: 'https://mempool.space/api',
    validateAddress: (a) => /^(bc1[a-z0-9]{25,90}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(a)
  }
};

const READONLY_EVM_METHODS = new Set([
  'eth_call', 'eth_getBalance', 'eth_getTransactionCount', 'eth_getTransactionReceipt',
  'eth_getTransactionByHash', 'eth_blockNumber', 'eth_chainId', 'eth_gasPrice',
  'eth_maxPriorityFeePerGas', 'eth_estimateGas', 'eth_getCode', 'eth_getLogs', 'eth_feeHistory'
]);

const READONLY_SOLANA_METHODS = new Set([
  'getBalance', 'getAccountInfo', 'getTokenAccountsByOwner', 'getTokenAccountBalance',
  'getLatestBlockhash', 'getSignaturesForAddress', 'getTransaction', 'simulateTransaction',
  'getSlot', 'getVersion', 'getHealth'
]);

const READONLY_OCTRA_METHODS = new Set([
  'circle_view', 'octra_circleView', 'circle_info', 'octra_circle_info', 'octra_circleInfo', 'circle_asset',
  'node_status', 'node_version', 'octra_runtimeVersion', 'epoch_current', 'epoch_get',
  'octra_balance', 'octra_account', 'octra_nonce', 'octra_publicKey', 'octra_validateAddress', 'octra_supply',
  'octra_status', 'octra_recommendedFee', 'octra_transaction', 'octra_transactionsByAddress',
  'octra_contractAbi', 'octra_programAbi', 'vm_contract', 'octra_programInfo',
  'octra_contractStorage', 'octra_programStorage', 'contract_call', 'octra_programCall',
  'contract_receipt', 'octra_programReceipt', 'octra_listContracts', 'octra_listPrograms',
  'octra_tokensByAddress', 'octra_tokenTransfersByAddress',
  'octra_pvacStatus', 'octra_pvacPubkey', 'octra_viewPubkey', 'octra_stealthOutputs', 'octra_stealthOutputsPage'
]);

const ENS_REGISTRY = '0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e';
const ENS_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.eth$/i;
const SNS_NAME_RE = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.sol$/i;

export function isEnsName(raw) {
  const s = String(raw || '').trim();
  return s.length <= 255 && ENS_NAME_RE.test(s);
}

export function isSnsName(raw) {
  const s = String(raw || '').trim();
  return s.length <= 255 && SNS_NAME_RE.test(s);
}

export function explorerAddressUrl(chain, address) {
  const ch = normalizeChain(chain);
  const a = encodeURIComponent(String(address || ''));
  if (ch.id === 'octra') return `${NETWORKS.mainnet.explorer_url}/address.html?addr=${a}`;
  if (ch.id === 'octra-devnet') return `${NETWORKS.devnet.explorer_url}/address.html?addr=${a}`;
  if (ch.id === 'evm') return `https://etherscan.io/address/${a}`;
  if (ch.id === 'base') return `https://basescan.org/address/${a}`;
  if (ch.id === 'arbitrum') return `https://arbiscan.io/address/${a}`;
  if (ch.id === 'sepolia') return `https://sepolia.etherscan.io/address/${a}`;
  if (ch.id === 'solana') return `https://explorer.solana.com/address/${a}`;
  if (ch.id === 'solana-devnet') return `https://explorer.solana.com/address/${a}?cluster=devnet`;
  if (ch.id === 'btc') return `https://mempool.space/address/${a}`;
  return '';
}

export function explorerTxUrl(chain, hash) {
  const ch = normalizeChain(chain);
  const h = encodeURIComponent(String(hash || ''));
  if (ch.id === 'octra') return `${NETWORKS.mainnet.explorer_url}/tx.html?hash=${h}`;
  if (ch.id === 'octra-devnet') return `${NETWORKS.devnet.explorer_url}/tx.html?hash=${h}`;
  if (ch.id === 'evm') return `https://etherscan.io/tx/${h}`;
  if (ch.id === 'base') return `https://basescan.org/tx/${h}`;
  if (ch.id === 'arbitrum') return `https://arbiscan.io/tx/${h}`;
  if (ch.id === 'sepolia') return `https://sepolia.etherscan.io/tx/${h}`;
  if (ch.id === 'solana') return `https://explorer.solana.com/tx/${h}`;
  if (ch.id === 'solana-devnet') return `https://explorer.solana.com/tx/${h}?cluster=devnet`;
  if (ch.id === 'btc') return `https://mempool.space/tx/${h}`;
  return '';
}

export function validateRecipientSyntax(rawTarget, chainFamily, { knownWallets = [] } = {}) {
  const raw = String(rawTarget || '').trim();
  if (!raw) return 'recipient address required';
  const low = raw.toLowerCase();
  if (knownWallets.some(w => String(w?.name || '').toLowerCase() === low)) return '';
  if (chainFamily === 'octra' && (CIRCLE_RE.test(raw) || isPrimaryWalletAlias(raw))) return '';
  if (chainFamily === 'evm' && /^0x[0-9a-fA-F]{40}$/.test(raw)) return '';
  if (chainFamily === 'solana' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(raw)) return '';
  if (low.endsWith('.eth')) {
    if (chainFamily !== 'evm') return 'ENS (.eth) names are only supported for EVM wallets';
    return isEnsName(raw) ? '' : 'invalid ENS name (use lowercase ASCII labels like name.eth)';
  }
  if (low.endsWith('.sol')) {
    if (chainFamily !== 'solana') return 'SNS (.sol) names are only supported for solana wallets';
    return isSnsName(raw) ? '' : 'invalid .sol domain (use lowercase labels like name.sol)';
  }
  if (raw.includes('.')) {
    return 'unsupported domain name (use a raw address, .eth on EVM, .sol on solana, or a saved wallet name)';
  }
  if (chainFamily === 'octra') {
    if (/^[a-zA-Z0-9_/-]{2,64}$/.test(raw)) return '';
    return 'enter a valid oct... address, saved wallet name, or member handle';
  }
  if (chainFamily === 'evm') return 'enter a valid 0x address, ENS (.eth) name, or saved EVM wallet name';
  if (chainFamily === 'solana') return 'enter a valid solana address, SNS (.sol) name, or saved solana wallet name';
  return 'enter a valid recipient address';
}

export async function resolveEnsName(name, { rpcUrl = '' } = {}) {
  const clean = String(name || '').trim().toLowerCase();
  const node = ensNamehash(clean).slice(2);
  const url = rpcUrl || EXTERNAL_CHAINS.evm.default_rpc;
  const resHex = await jsonRpc(url, 'eth_call', [{ to: ENS_REGISTRY, data: '0x0178b8bf' + node }, 'latest']);
  if (!resHex || resHex.length < 42) throw new Error(`ENS name "${clean}" has no resolver`);
  const resolver = '0x' + resHex.slice(-40);
  if (/^0x0+$/.test(resolver)) throw new Error(`ENS name "${clean}" has no resolver`);
  let addrHex;
  try {
    addrHex = await jsonRpc(url, 'eth_call', [{ to: resolver, data: '0x3b3b57de' + node }, 'latest']);
  } catch (err) {
    const msg = String(err?.message || err);
    if (/OffchainLookup|0x556f1830/i.test(msg)) {
      throw new Error(`ENS name "${clean}" uses an offchain CCIP-read resolver that is not supported here; enter the 0x address directly`);
    }
    throw err;
  }
  if (!addrHex || addrHex.length < 42) throw new Error(`ENS name "${clean}" does not resolve to an EVM address`);
  const rawAddr = '0x' + addrHex.slice(-40);
  if (/^0x0+$/.test(rawAddr)) throw new Error(`ENS name "${clean}" does not resolve to an EVM address`);
  return { address: toEip55(rawAddr), resolved_from: 'ens', name: clean };
}

export async function resolveSnsName(name, { rpcUrl = '' } = {}) {
  const derived = deriveSnsDomainKey(name);
  const url = rpcUrl || EXTERNAL_CHAINS.solana.default_rpc;
  const info = await jsonRpc(url, 'getAccountInfo', [derived.key, { encoding: 'base64', commitment: 'confirmed' }]);
  const val = info?.value;
  if (!val?.data?.[0]) throw new Error(`SNS domain "${derived.domain}" was not found on solana`);
  if (val.owner !== derived.program) throw new Error(`SNS account for "${derived.domain}" has unexpected program owner`);
  const raw = Buffer.from(val.data[0], 'base64');
  if (raw.length < 96) throw new Error(`SNS account data for "${derived.domain}" is truncated`);
  const parentActual = b58Encode(raw.subarray(0, 32));
  if (parentActual !== derived.parent) throw new Error(`SNS account parent mismatch for "${derived.domain}"`);
  const ownerBytes = raw.subarray(32, 64);
  const owner = b58Encode(ownerBytes);
  if (!owner || owner === '11111111111111111111111111111111') {
    throw new Error(`SNS domain "${derived.domain}" has no owner address`);
  }
  if (!isOnEd25519Curve(ownerBytes)) {
    throw new Error(`SNS domain "${derived.domain}" is tokenized or owned by a program PDA; enter the recipient solana address directly`);
  }
  return { address: owner, resolved_from: 'sns', name: derived.domain, domain_key: derived.key };
}

export function normalizeChain(chain) {
  const k = String(chain || '').trim().toLowerCase();
  if (EXTERNAL_CHAINS[k]) return EXTERNAL_CHAINS[k];
  if (k === 'eth' || k === 'ethereum' || k === 'mainnet') return EXTERNAL_CHAINS.evm;
  if (k === 'arb') return EXTERNAL_CHAINS.arbitrum;
  if (k === 'sol') return EXTERNAL_CHAINS.solana;
  if (k === 'sol-devnet') return EXTERNAL_CHAINS['solana-devnet'];
  if (k === 'bitcoin') return EXTERNAL_CHAINS.btc;
  throw new Error(`unsupported chain "${chain}" (supported: ${Object.keys(EXTERNAL_CHAINS).join(', ')})`);
}

export function generateExternalWallet(chainName) {
  const ch = normalizeChain(chainName);
  if (ch.family === 'octra') {
    const w = generateWallet();
    return {
      chain: ch.id,
      address: w.address,
      rpc_url: ch.default_rpc,
      secret: { format: 'octra-ed25519', private_key: w.private_key, public_key: w.public_key }
    };
  }
  if (ch.family === 'solana') {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const spki = publicKey.export({ format: 'der', type: 'spki' });
    const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' });
    const pub32 = spki.subarray(spki.length - 32);
    const priv32 = pkcs8.subarray(pkcs8.length - 32);
    const keypair64 = Buffer.concat([priv32, pub32]);
    return {
      chain: ch.id,
      address: b58Encode(pub32),
      rpc_url: ch.default_rpc,
      secret: { format: 'solana-keypair-b64', keypair_b64: keypair64.toString('base64') }
    };
  }
  if (ch.family === 'evm') {
    const priv32 = crypto.randomBytes(32);
    return {
      chain: ch.id,
      address: evmAddressFromPriv(priv32),
      rpc_url: ch.default_rpc,
      secret: { format: 'evm-privkey-hex', private_key_hex: '0x' + priv32.toString('hex') }
    };
  }
  throw new Error(`local key generation supports octra, solana, and evm/base/arbitrum/sepolia; for ${ch.id} import a watch address via "wallet add"`);
}

export function importExternalWallet({ chain, secretInput, rpcUrl = '' }) {
  const ch = normalizeChain(chain);
  if (ch.family === 'evm') {
    const priv32 = parsePrivHex32(secretInput);
    const address = evmAddressFromPriv(priv32);
    return {
      chain: ch.id,
      address,
      rpc_url: rpcUrl || ch.default_rpc,
      secret: { format: 'evm-privkey-hex', private_key_hex: '0x' + priv32.toString('hex') }
    };
  }
  if (ch.family === 'solana') {
    const parsed = parseSolanaSecret(secretInput);
    return {
      chain: ch.id,
      address: parsed.address,
      rpc_url: rpcUrl || ch.default_rpc,
      secret: { format: 'solana-keypair-b64', keypair_b64: parsed.keypair64.toString('base64') }
    };
  }
  if (ch.family === 'octra') {
    const rawStr = String(secretInput ?? '').trim();
    const obj = rawStr.startsWith('{') ? JSON.parse(rawStr) : { private_key: rawStr };
    const norm = normalizeWallet(obj);
    return {
      chain: ch.id,
      address: norm.address,
      rpc_url: rpcUrl || ch.default_rpc,
      secret: { format: 'octra-ed25519', private_key: norm.private_key, public_key: norm.public_key }
    };
  }
  throw new Error(`private key import is supported for evm, base, arbitrum, sepolia, solana, solana-devnet, octra, octra-devnet`);
}

const NATIVE_FETCH = globalThis.fetch;
const MAX_RPC_RESPONSE_BYTES = 4 * 1024 * 1024;
const BLOCKED_RPC_HOSTS = new Set([
  'localhost', 'localhost.localdomain', 'metadata.google.internal', 'metadata.goog', 'metadata'
]);

function isPrivateOrReservedIpv4(parts) {
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Words(addr) {
  let s = addr;
  const lastColon = s.lastIndexOf(':');
  if (lastColon !== -1 && s.slice(lastColon + 1).includes('.')) {
    const v4 = s.slice(lastColon + 1).split('.').map(Number);
    if (v4.length !== 4 || v4.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    s = s.slice(0, lastColon + 1) + hi + ':' + lo;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (fill < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...new Array(fill).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const words = groups.map(g => parseInt(g, 16));
  if (words.some(w => Number.isNaN(w) || w < 0 || w > 0xffff)) return null;
  return words;
}

function isPrivateOrReservedIp(ip) {
  let clean = String(ip || '').trim().toLowerCase();
  if (clean.startsWith('[') && clean.endsWith(']')) clean = clean.slice(1, -1);
  if (clean.includes('%')) clean = clean.slice(0, clean.indexOf('%'));
  const fam = net.isIP(clean);
  if (fam === 4) {
    return isPrivateOrReservedIpv4(clean.split('.').map(Number));
  }
  if (fam === 6) {
    const w = parseIpv6Words(clean);
    if (!w) return true;
    const allZero = w.every(x => x === 0);
    if (allZero) return true;
    const firstFiveZero = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0;
    if (firstFiveZero && w[5] === 0 && w[6] === 0 && w[7] === 1) return true;
    if (firstFiveZero && (w[5] === 0xffff || w[5] === 0)) {
      return isPrivateOrReservedIpv4([(w[6] >> 8) & 0xff, w[6] & 0xff, (w[7] >> 8) & 0xff, w[7] & 0xff]);
    }
    if (w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 1) return true;
    if (w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) {
      return isPrivateOrReservedIpv4([(w[6] >> 8) & 0xff, w[6] & 0xff, (w[7] >> 8) & 0xff, w[7] & 0xff]);
    }
    if (w[0] === 0x2002) {
      return isPrivateOrReservedIpv4([(w[1] >> 8) & 0xff, w[1] & 0xff, (w[2] >> 8) & 0xff, w[2] & 0xff]);
    }
    if ((w[0] & 0xfe00) === 0xfc00) return true;
    if ((w[0] & 0xffc0) === 0xfe80) return true;
    if ((w[0] & 0xffc0) === 0xfec0) return true;
    if ((w[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return false;
}

export async function assertSafeOutboundRpcUrl(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl || '').trim()); } catch { throw new Error('invalid RPC URL'); }
  if (u.protocol !== 'https:') throw new Error('outbound chain RPC URL must use https://');
  if (u.username || u.password) throw new Error('outbound chain RPC URL must not contain embedded credentials');
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || BLOCKED_RPC_HOSTS.has(host) || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) {
    throw new Error(`blocked outbound RPC host: ${host || 'empty'}`);
  }
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) throw new Error(`blocked private or loopback RPC IP: ${host}`);
    return u.toString();
  }
  if (globalThis.fetch !== NATIVE_FETCH && host.endsWith('.invalid')) {
    return u.toString();
  }
  let resolved;
  try {
    resolved = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error(`unable to resolve outbound RPC host: ${host}`);
  }
  if (!Array.isArray(resolved) || !resolved.length) {
    throw new Error(`unable to resolve outbound RPC host: ${host}`);
  }
  for (const entry of resolved) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new Error(`blocked outbound RPC host resolving to private or loopback IP: ${host}`);
    }
  }
  return u.toString();
}

async function readBoundedJson(res, maxBytes = MAX_RPC_RESPONSE_BYTES) {
  const cl = Number(res.headers?.get?.('content-length') || 0);
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new Error(`RPC response exceeds ${maxBytes} byte cap`);
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`RPC response exceeds ${maxBytes} byte cap`);
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
  }
  if (typeof res.text === 'function') {
    const txt = await res.text();
    if (Buffer.byteLength(txt, 'utf8') > maxBytes) {
      throw new Error(`RPC response exceeds ${maxBytes} byte cap`);
    }
    return JSON.parse(txt);
  }
  const obj = await res.json();
  if (Buffer.byteLength(JSON.stringify(obj), 'utf8') > maxBytes) {
    throw new Error(`RPC response exceeds ${maxBytes} byte cap`);
  }
  return obj;
}

async function jsonRpc(url, method, params = [], timeoutMs = 15000) {
  const res = await fetch(url, { redirect: 'error',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status} on ${method}`);
  const data = await readBoundedJson(res);
  if (data.error) throw new Error(`${method} error: ${data.error.message || JSON.stringify(data.error)}`);
  return data.result;
}

export async function fetchExternalBalance({ chain, address, rpcUrl = '', octraRpc = null }) {
  const ch = normalizeChain(chain);
  if (!ch.validateAddress(address)) {
    throw new Error(`invalid ${ch.id} address: ${address}`);
  }
  const url = rpcUrl || ch.default_rpc;

  if (ch.family === 'octra') {
    let data;
    if (octraRpc && typeof octraRpc.call === 'function') {
      data = await octraRpc.call('octra_balance', [address]);
    } else {
      const res = await fetch(url, { redirect: 'error',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'octra_balance', params: [address] }),
        signal: AbortSignal.timeout(15000)
      });
      data = await readBoundedJson(res);
    }
    if (data.error) {
      if (data.error.code === 100) return { chain: ch.id, address, balance: '0', balance_raw: '0', unit: ch.unit, rpc_url: url, funded: false };
      throw new Error(`octra_balance error: ${JSON.stringify(data.error)}`);
    }
    return {
      chain: ch.id,
      address,
      balance: String(data.result?.balance ?? '0'),
      balance_raw: String(data.result?.balance_raw ?? '0'),
      unit: ch.unit,
      rpc_url: url,
      funded: BigInt(data.result?.balance_raw || '0') > 0n
    };
  }

  if (ch.family === 'evm') {
    const hexBal = await jsonRpc(url, 'eth_getBalance', [address, 'latest']);
    const wei = BigInt(hexBal || '0x0');
    return {
      chain: ch.id,
      address,
      balance: formatDecimalUnits(wei, ch.decimals),
      balance_raw: wei.toString(),
      unit: ch.unit,
      rpc_url: url,
      funded: wei > 0n
    };
  }

  if (ch.family === 'solana') {
    const result = await jsonRpc(url, 'getBalance', [address, { commitment: 'confirmed' }]);
    const lamports = BigInt(result?.value ?? 0);
    return {
      chain: ch.id,
      address,
      balance: formatDecimalUnits(lamports, ch.decimals),
      balance_raw: lamports.toString(),
      unit: ch.unit,
      rpc_url: url,
      funded: lamports > 0n
    };
  }

  if (ch.family === 'btc') {
    const base = url.replace(/\/+$/, '');
    const res = await fetch(`${base}/address/${encodeURIComponent(address)}`, { redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`btc balance HTTP ${res.status}`);
    const data = await readBoundedJson(res);
    const cs = data.chain_stats || {};
    const ms = data.mempool_stats || {};
    const sats = BigInt((cs.funded_txo_sum || 0) - (cs.spent_txo_sum || 0) + (ms.funded_txo_sum || 0) - (ms.spent_txo_sum || 0));
    return {
      chain: ch.id,
      address,
      balance: formatDecimalUnits(sats, ch.decimals),
      balance_raw: sats.toString(),
      unit: ch.unit,
      rpc_url: url,
      funded: sats > 0n
    };
  }

  throw new Error(`balance lookup not implemented for ${ch.id}`);
}

export async function fetchExternalTokens({ chain, address, rpcUrl = '', tokenAddresses = [] }) {
  const ch = normalizeChain(chain);
  if (!ch.validateAddress(address)) throw new Error(`invalid ${ch.id} address: ${address}`);
  const url = rpcUrl || ch.default_rpc;

  if (ch.family === 'solana') {
    const programs = [
      'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
      'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
    ];
    const tokens = [];
    const unavailable = [];
    for (const programId of programs) {
      try {
        const res = await jsonRpc(url, 'getTokenAccountsByOwner', [
          address,
          { programId },
          { encoding: 'jsonParsed', commitment: 'confirmed' }
        ]);
        for (const item of (res?.value || [])) {
          const info = item?.account?.data?.parsed?.info;
          if (!info) continue;
          const ta = info.tokenAmount || {};
          tokens.push({
            mint: info.mint,
            account: item.pubkey,
            amount: String(ta.uiAmountString ?? ta.uiAmount ?? '0'),
            amount_raw: String(ta.amount || '0'),
            decimals: Number(ta.decimals || 0),
            program: programId
          });
        }
      } catch { unavailable.push(programId); }
    }
    if (unavailable.length === programs.length) throw new Error('solana token balances unavailable. check the RPC endpoint.');
    return { chain: ch.id, address, rpc_url: url, tokens, ...(unavailable.length ? { unavailable_programs: unavailable } : {}) };
  }

  if (ch.family === 'evm') {
    const list = Array.isArray(tokenAddresses) ? tokenAddresses.filter(Boolean) : [];
    const tokens = [];
    for (const tokenAddr of list) {
      if (!ch.validateAddress(tokenAddr)) throw new Error(`invalid ERC-20 contract address: ${tokenAddr}`);
      const balHex = await jsonRpc(url, 'eth_call', [{ to: tokenAddr, data: encodeErc20Call('balanceOf', address) }, 'latest']);
      const raw = BigInt(balHex && balHex !== '0x' ? balHex : '0x0');
      let decimals = null;
      let symbol = '';
      try {
        const decHex = await jsonRpc(url, 'eth_call', [{ to: tokenAddr, data: encodeErc20Call('decimals') }, 'latest']);
        if (decHex && decHex !== '0x') {
          const d = BigInt(decHex);
          if (d >= 0n && d <= 255n) decimals = Number(d);
        }
      } catch {}
      try {
        const symHex = await jsonRpc(url, 'eth_call', [{ to: tokenAddr, data: encodeErc20Call('symbol') }, 'latest']);
        symbol = decodeAbiString(symHex);
      } catch {}
      tokens.push({
        contract: tokenAddr,
        symbol: symbol || 'ERC20',
        decimals,
        amount: decimals === null ? null : formatDecimalUnits(raw, decimals),
        amount_raw: raw.toString()
      });
    }
    return { chain: ch.id, address, rpc_url: url, tokens };
  }

  throw new Error(`token queries are supported for solana and evm chains (got ${ch.id})`);
}

export async function fetchExternalTxHistory({ chain, address, rpcUrl = '', octraRpc = null, limit = 10, etherscanApiKey = '' }) {
  const ch = normalizeChain(chain);
  if (!ch.validateAddress(address)) throw new Error(`invalid ${ch.id} address: ${address}`);
  const url = rpcUrl || ch.default_rpc;
  const maxItems = Math.max(1, Math.min(25, Number(limit) || 10));
  const explorerUrl = explorerAddressUrl(ch.id, address);

  if (ch.family === 'octra') {
    const callOnce = async () => {
      if (octraRpc && typeof octraRpc.call === 'function') {
        return octraRpc.call('octra_transactionsByAddress', [address, maxItems]);
      }
      const res = await fetch(url, { redirect: 'error',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'octra_transactionsByAddress', params: [address, maxItems] }),
        signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) throw new Error(`octra tx history HTTP ${res.status}`);
      return readBoundedJson(res);
    };
    let data = await callOnce();
    if (data?.error?.code === -32012) data = await callOnce();
    if (data?.error) throw new Error(`octra_transactionsByAddress error: ${data.error.message || JSON.stringify(data.error)}`);
    const result = data?.result || {};
    const rows = Array.isArray(result.transactions) ? result.transactions : [];
    return {
      chain: ch.id,
      address,
      total: Number(result.total ?? rows.length),
      source: 'octra_rpc',
      explorer_url: explorerUrl,
      transactions: rows.slice(0, maxItems).map(tx => {
        const from = String(tx.from || '');
        const to = String(tx.to || '');
        const direction = from === address ? (to === address ? 'self' : 'out') : 'in';
        return {
          hash: String(tx.hash || ''),
          direction,
          from,
          to,
          amount: String(tx.amount ?? '0'),
          unit: ch.unit,
          op: String(tx.op_type || 'standard'),
          epoch: tx.epoch != null ? Number(tx.epoch) : null,
          timestamp: tx.timestamp != null ? Math.floor(Number(tx.timestamp)) : null,
          status: 'confirmed',
          explorer_url: explorerTxUrl(ch.id, tx.hash)
        };
      })
    };
  }

  if (ch.family === 'solana') {
    const rows = await jsonRpc(url, 'getSignaturesForAddress', [address, { limit: maxItems, commitment: 'confirmed' }]);
    const list = Array.isArray(rows) ? rows : [];
    return {
      chain: ch.id,
      address,
      total: list.length,
      source: 'solana_rpc',
      explorer_url: explorerUrl,
      transactions: list.slice(0, maxItems).map(tx => ({
        hash: String(tx.signature || ''),
        direction: 'tx',
        slot: tx.slot != null ? Number(tx.slot) : null,
        timestamp: tx.blockTime != null ? Number(tx.blockTime) : null,
        status: tx.err ? 'failed' : String(tx.confirmationStatus || 'confirmed'),
        memo: tx.memo ? String(tx.memo) : '',
        explorer_url: explorerTxUrl(ch.id, tx.signature)
      }))
    };
  }

  if (ch.family === 'btc') {
    const base = url.replace(/\/+$/, '');
    const res = await fetch(`${base}/address/${encodeURIComponent(address)}/txs`, { redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`btc tx history HTTP ${res.status}`);
    const list = await readBoundedJson(res);
    const rows = Array.isArray(list) ? list : [];
    return {
      chain: ch.id,
      address,
      total: rows.length,
      source: 'esplora',
      explorer_url: explorerUrl,
      transactions: rows.slice(0, maxItems).map(tx => {
        let received = 0n;
        let spent = 0n;
        for (const out of (tx.vout || [])) {
          if (out?.scriptpubkey_address === address) received += BigInt(out.value || 0);
        }
        for (const inp of (tx.vin || [])) {
          if (inp?.prevout?.scriptpubkey_address === address) spent += BigInt(inp.prevout.value || 0);
        }
        const net = received - spent;
        const direction = net > 0n ? 'in' : net < 0n ? 'out' : 'self';
        const absVal = net < 0n ? -net : net;
        return {
          hash: String(tx.txid || ''),
          direction,
          amount: formatDecimalUnits(absVal, ch.decimals),
          unit: ch.unit,
          block: tx.status?.block_height != null ? Number(tx.status.block_height) : null,
          timestamp: tx.status?.block_time != null ? Number(tx.status.block_time) : null,
          status: tx.status?.confirmed ? 'confirmed' : 'pending',
          explorer_url: explorerTxUrl(ch.id, tx.txid)
        };
      })
    };
  }

  if (ch.family === 'evm') {
    const apiKey = String(etherscanApiKey || process.env.ETHERSCAN_API_KEY || '').trim();
    const mapEvmRows = (items, source) => ({
      chain: ch.id,
      address,
      total: items.length,
      source,
      explorer_url: explorerUrl,
      transactions: items.slice(0, maxItems).map(tx => {
        const from = String(tx.from || '');
        const to = String(tx.to || '');
        const low = address.toLowerCase();
        const direction = from.toLowerCase() === low ? (to.toLowerCase() === low ? 'self' : 'out') : 'in';
        let amt = '0';
        try { amt = formatDecimalUnits(BigInt(tx.value || '0'), ch.decimals); } catch {}
        const fn = String(tx.functionName || tx.methodId || '').split('(')[0].trim();
        return {
          hash: String(tx.hash || ''),
          direction,
          from,
          to,
          amount: amt,
          unit: ch.unit,
          method: fn && fn !== '0x' ? fn : '',
          block: tx.blockNumber != null ? Number(tx.blockNumber) : null,
          timestamp: tx.timeStamp != null ? Number(tx.timeStamp) : null,
          status: String(tx.isError) === '1' || String(tx.txreceipt_status) === '0' ? 'failed' : 'confirmed',
          explorer_url: explorerTxUrl(ch.id, tx.hash)
        };
      })
    });

    const queryEtherscanLike = async (endpoint, source) => {
      const res = await fetch(endpoint, { redirect: 'error', signal: AbortSignal.timeout(12000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await readBoundedJson(res);
      if (Array.isArray(data?.result)) return mapEvmRows(data.result, source);
      if (data?.status === '0' && /no transactions found/i.test(String(data?.message || data?.result || ''))) {
        return mapEvmRows([], source);
      }
      throw new Error(String(data?.result || data?.message || 'unexpected response'));
    };

    if (apiKey) {
      const ep = `https://api.etherscan.io/v2/api?chainid=${ch.chain_id}&module=account&action=txlist&address=${encodeURIComponent(address)}&page=1&offset=${maxItems}&sort=desc&apikey=${encodeURIComponent(apiKey)}`;
      try { return await queryEtherscanLike(ep, 'etherscan_v2'); } catch {}
    }

    if (ch.id === 'evm' || ch.id === 'sepolia') {
      const net = ch.id === 'sepolia' ? 'testnet' : 'mainnet';
      const ep = `https://api.routescan.io/v2/network/${net}/evm/${ch.chain_id}/etherscan/api?module=account&action=txlist&address=${encodeURIComponent(address)}&page=1&offset=${maxItems}&sort=desc`;
      try { return await queryEtherscanLike(ep, 'routescan'); } catch {}
    }

    let nonce = null;
    try {
      const hexNonce = await jsonRpc(url, 'eth_getTransactionCount', [address, 'latest']);
      nonce = Number(BigInt(hexNonce || '0x0'));
    } catch {}
    return {
      chain: ch.id,
      address,
      total: 0,
      nonce,
      source: 'rpc_nonce_only',
      explorer_url: explorerUrl,
      note: apiKey
        ? `Indexed history unavailable for ${ch.id}; open the explorer link to inspect full activity.`
        : `Public RPC does not index ${ch.id} tx lists. Set ETHERSCAN_API_KEY (or store secret "etherscan_api_key") for full history, or open the explorer link.`,
      transactions: []
    };
  }

  throw new Error(`transaction history not implemented for ${ch.id}`);
}

export async function executeReadOnlyChainCall({ chain, rpcUrl = '', method, params = [] }) {
  const ch = normalizeChain(chain);
  const url = rpcUrl || ch.default_rpc;
  const m = String(method || '').trim();
  if (!m) throw new Error('RPC method required');

  const allow = ch.family === 'evm'
    ? READONLY_EVM_METHODS
    : (ch.family === 'solana' ? READONLY_SOLANA_METHODS : (ch.family === 'octra' ? READONLY_OCTRA_METHODS : null));

  if (!allow || !allow.has(m)) {
    throw new Error(`method "${m}" is not in the read-only allowlist for ${ch.id} (use wallet proposal tools for writes)`);
  }
  await assertSafeOutboundRpcUrl(url);
  const result = await jsonRpc(url, m, Array.isArray(params) ? params : [params]);
  return { chain: ch.id, rpc_url: url, method: m, result };
}

function parseStoredSecretValue(valueStr) {
  const s = String(valueStr || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { return { raw: s }; }
}

export async function prepareChainTxProposal({ walletMeta, to = '', amount = '', data = '0x', txB64 = '', method = '', params = [], maxFeeGwei = null, maxPriorityGwei = null, gasLimit = null, octraRpc = null }) {
  if (txB64) throw new Error('serialized transactions are disabled. specify a recipient and amount');
  const ch = normalizeChain(walletMeta.chain);
  const url = walletMeta.rpc_url || ch.default_rpc;

  if (ch.family === 'octra') {
    if (!ch.validateAddress(to)) throw new Error(`invalid octra address or circle ID: ${to}`);
    const bal = await fetchExternalBalance({ chain: ch.id, address: walletMeta.address, rpcUrl: url, octraRpc });
    const balRaw = BigInt(bal.balance_raw || '0');

    if (method) {
      const mName = String(method).trim();
      const callParams = Array.isArray(params) ? params : [];
      const simOk = balRaw >= 50000n;
      return {
        family: 'octra',
        op: 'circle_call',
        chain: ch.id,
        rpc_url: url,
        from: walletMeta.address,
        to,
        method: mName,
        params: callParams,
        amount: '0',
        amount_raw: '0',
        unit: ch.unit,
        estimated_fee: 'dynamic OU (~0.01 OCT)',
        simulation_ok: simOk,
        simulation_output: simOk
          ? `balance ${bal.balance} OCT ready for ${mName}(${callParams.length} args)`
          : `low balance (${bal.balance} OCT)`
      };
    }

    const rawAmt = parseOctRaw(amount, false);
    const amtBig = BigInt(rawAmt);
    if (amtBig <= 0n) throw new Error('OCT transfer amount must be greater than zero');
    const simOk = balRaw >= amtBig + 1000n;
    return {
      family: 'octra',
      op: 'transfer',
      chain: ch.id,
      rpc_url: url,
      from: walletMeta.address,
      to,
      amount: formatDecimalUnits(amtBig, ch.decimals),
      amount_raw: rawAmt,
      unit: ch.unit,
      estimated_fee: '~0.001 OCT',
      simulation_ok: simOk,
      simulation_output: simOk
        ? `balance ${bal.balance} OCT covers ${formatDecimalUnits(amtBig, ch.decimals)} OCT + fee`
        : `insufficient balance (${bal.balance} OCT < ${formatDecimalUnits(amtBig + 1000n, ch.decimals)} OCT)`
    };
  }

  if (ch.family === 'evm') {
    if (!ch.validateAddress(to)) throw new Error(`invalid EVM recipient/contract address: ${to}`);
    const valueWei = amount ? parseDecimalUnits(amount, ch.decimals) : 0n;
    const callData = data && String(data).trim() ? String(data).trim() : '0x';
    if (!/^0x([0-9a-fA-F]{2})*$/.test(callData)) throw new Error('invalid EVM calldata hex');

    const [chainIdHex, nonceHex, gasPriceHex] = await Promise.all([
      jsonRpc(url, 'eth_chainId', []),
      jsonRpc(url, 'eth_getTransactionCount', [walletMeta.address, 'pending']),
      jsonRpc(url, 'eth_gasPrice', [])
    ]);
    const chainId = Number(BigInt(chainIdHex));
    if (chainId !== ch.chain_id) {
      throw new Error('RPC reported chain ' + chainId + ' for ' + ch.id + ' (expected ' + ch.chain_id + '). check the wallet network.');
    }
    const nonce = Number(BigInt(nonceHex));
    const baseGasPrice = BigInt(gasPriceHex || '0x3b9aca00');
    let prioFee = maxPriorityGwei !== null ? parseDecimalUnits(String(maxPriorityGwei), 9) : 1000000000n;
    try {
      if (maxPriorityGwei === null) {
        const pHex = await jsonRpc(url, 'eth_maxPriorityFeePerGas', []);
        if (pHex) prioFee = BigInt(pHex);
      }
    } catch {}
    const maxFee = maxFeeGwei !== null ? parseDecimalUnits(String(maxFeeGwei), 9) : (baseGasPrice * 2n + prioFee);

    let simOk = true;
    let simResult = '';
    try {
      simResult = String(await jsonRpc(url, 'eth_call', [{
        from: walletMeta.address,
        to,
        value: '0x' + valueWei.toString(16),
        data: callData
      }, 'latest']));
    } catch (err) {
      simOk = false;
      simResult = err.message || String(err);
    }

    let estGas = gasLimit ? BigInt(gasLimit) : 21000n;
    if (!gasLimit) {
      try {
        const gHex = await jsonRpc(url, 'eth_estimateGas', [{
          from: walletMeta.address,
          to,
          value: '0x' + valueWei.toString(16),
          data: callData
        }]);
        estGas = (BigInt(gHex) * 12n) / 10n;
      } catch {
        estGas = callData === '0x' ? 21000n : 150000n;
      }
    }

    const estFeeWei = estGas * maxFee;
    return {
      family: 'evm',
      chain: ch.id,
      chain_id: chainId,
      rpc_url: url,
      from: walletMeta.address,
      to,
      amount: formatDecimalUnits(valueWei, ch.decimals),
      amount_raw: valueWei.toString(),
      unit: ch.unit,
      data: callData,
      nonce,
      gas_limit: estGas.toString(),
      max_priority_fee_wei: prioFee.toString(),
      max_fee_wei: maxFee.toString(),
      estimated_fee: `${formatDecimalUnits(estFeeWei, ch.decimals)} ${ch.unit}`,
      simulation_ok: simOk,
      simulation_output: simResult
    };
  }

  if (ch.family === 'solana') {
    if (!ch.validateAddress(to)) throw new Error(`invalid solana recipient address: ${to}`);
    const lamports = parseDecimalUnits(amount, ch.decimals);
    if (lamports <= 0n) throw new Error('solana transfer amount must be greater than zero');
    const bhRes = await jsonRpc(url, 'getLatestBlockhash', [{ commitment: 'confirmed' }]);
    const recentBlockhash = bhRes?.value?.blockhash;
    if (!recentBlockhash) throw new Error('failed to fetch solana recent blockhash');
    const bal = await fetchExternalBalance({ chain: ch.id, address: walletMeta.address, rpcUrl: url });
    const simOk = BigInt(bal.balance_raw) >= lamports + 5000n;
    const simOutput = simOk
      ? `balance ${bal.balance} SOL covers transfer + fee`
      : `insufficient balance (${bal.balance} SOL < ${formatDecimalUnits(lamports + 5000n, ch.decimals)} SOL)`;
    return {
      family: 'solana',
      chain: ch.id,
      rpc_url: url,
      from: walletMeta.address,
      to,
      amount: formatDecimalUnits(lamports, ch.decimals),
      amount_raw: lamports.toString(),
      unit: ch.unit,
      recent_blockhash: recentBlockhash,
      estimated_fee: '0.000005 SOL',
      simulation_ok: simOk,
      simulation_output: simOutput
    };
  }

  throw new Error(`cross-chain tx proposals support evm/base/arbitrum/sepolia and solana/solana-devnet (got ${ch.id})`);
}

export async function signAndBroadcastChainTx({ walletSecretValue, prepared, octraSigner = null }) {
  if (prepared?.tx_b64) throw new Error('serialized transactions are disabled. specify a recipient and amount');
  if (prepared.family === 'octra') {
    let useSigner = octraSigner;
    if (!useSigner) {
      const sec = parseStoredSecretValue(walletSecretValue);
      if (!sec) throw new Error('wallet has no stored signing key (watch-only)');
      const norm = normalizeWallet({ private_key: sec.private_key || sec.raw, public_key: sec.public_key });
      useSigner = new Signer(new Rpc(prepared.rpc_url, prepared.chain === 'octra-devnet' ? 'devnet' : 'mainnet'), norm);
    }
    if (prepared.from && useSigner.address !== prepared.from) {
      throw new Error(`wallet signer mismatch: expected ${prepared.from}, got ${useSigner.address}`);
    }
    if (prepared.op === 'circle_call') {
      const res = await useSigner.circleCall(prepared.to, prepared.method, prepared.params || []);
      if (!res?.ok) throw new Error(`circle_call ${prepared.method} failed: ${res?.receipt_error || res?.tx_error || res?.state || 'unknown'}`);
      return {
        ok: true,
        chain: prepared.chain,
        op: 'circle_call',
        from: useSigner.address,
        to: prepared.to,
        method: prepared.method,
        tx_hash: res.tx_hash,
        epoch: res.epoch,
        receipt_return: res.receipt_return ?? null
      };
    }
    const res = await useSigner.transferOct(prepared.to, prepared.amount_raw);
    if (!res?.ok) throw new Error(`OCT transfer failed: ${res?.receipt_error || res?.tx_error || res?.state || 'unknown'}`);
    return {
      ok: true,
      chain: prepared.chain,
      op: 'transfer',
      from: useSigner.address,
      to: prepared.to,
      amount: prepared.amount,
      unit: prepared.unit,
      tx_hash: res.tx_hash,
      epoch: res.epoch
    };
  }

  const sec = parseStoredSecretValue(walletSecretValue);
  if (!sec) throw new Error('wallet has no stored signing key (watch-only)');

  if (prepared.family === 'evm') {
    const priv32 = parsePrivHex32(sec.private_key_hex || sec.raw || '');
    try {
      const derived = evmAddressFromPriv(priv32);
      if (prepared.from && derived.toLowerCase() !== String(prepared.from).toLowerCase()) {
        throw new Error(`EVM signer mismatch: expected ${prepared.from}, got ${derived}`);
      }
      const signed = signEvmTx1559(priv32, {
        chainId: prepared.chain_id,
        nonce: prepared.nonce,
        maxPriorityFeePerGas: BigInt(prepared.max_priority_fee_wei),
        maxFeePerGas: BigInt(prepared.max_fee_wei),
        gasLimit: BigInt(prepared.gas_limit),
        to: prepared.to,
        value: BigInt(prepared.amount_raw),
        data: prepared.data || '0x'
      });
      const txHash = await jsonRpc(prepared.rpc_url, 'eth_sendRawTransaction', [signed.raw_tx], 20000);
      return {
        ok: true,
        chain: prepared.chain,
        from: signed.from,
        to: prepared.to,
        amount: prepared.amount,
        unit: prepared.unit,
        tx_hash: String(txHash || signed.tx_hash)
      };
    } finally {
      priv32.fill(0);
    }
  }

  if (prepared.family === 'solana') {
    const parsed = parseSolanaSecret(sec.keypair_b64 || sec.raw || '');
    try {
      if (prepared.from && parsed.address !== prepared.from) {
        throw new Error(`Solana signer mismatch: expected ${prepared.from}, got ${parsed.address}`);
      }
      const bhRes = await jsonRpc(prepared.rpc_url, 'getLatestBlockhash', [{ commitment: 'confirmed' }]);
      const recentBlockhash = bhRes?.value?.blockhash || prepared.recent_blockhash;
      const signed = buildSolanaTransferTx({
        seed32: parsed.seed32, toAddress: prepared.to, lamports: BigInt(prepared.amount_raw), recentBlockhash
      });
      const sig = await jsonRpc(prepared.rpc_url, 'sendTransaction', [signed.raw_b64, { encoding: 'base64', preflightCommitment: 'confirmed' }], 20000);
      return {
        ok: true,
        chain: prepared.chain,
        from: signed.from,
        to: prepared.to,
        amount: prepared.amount,
        unit: prepared.unit,
        tx_hash: String(sig || signed.signature)
      };
    } finally {
      parsed.seed32.fill(0);
      parsed.keypair64.fill(0);
    }
  }

  throw new Error(`unsupported transaction family: ${prepared.family}`);
}

export function signExternalMessage({ chain, walletSecretValue, message }) {
  const ch = normalizeChain(chain);
  const sec = parseStoredSecretValue(walletSecretValue);
  if (!sec) throw new Error('wallet has no stored signing key (watch-only)');

  if (ch.family === 'evm') {
    const priv32 = parsePrivHex32(sec.private_key_hex || sec.raw || '');
    try {
      return signEvmPersonalMessage(priv32, message);
    } finally {
      priv32.fill(0);
    }
  }
  if (ch.family === 'solana') {
    const parsed = parseSolanaSecret(sec.keypair_b64 || sec.raw || '');
    try {
      return signSolanaMessage(parsed.seed32, message, ch.id);
    } finally {
      parsed.seed32.fill(0);
      parsed.keypair64.fill(0);
    }
  }
  if (ch.family === 'octra') {
    const norm = normalizeWallet({ private_key: sec.private_key || sec.raw, public_key: sec.public_key });
    const seed32 = Buffer.from(norm.private_key, 'base64');
    try {
      const { privateKey } = ed25519KeyPairFromSeed(seed32);
      const bytes = offchainMessage(ch.id, message);
      const sig = crypto.sign(null, bytes, privateKey);
      return {
        scheme: 'octra-offchain-ed25519-v1',
        signed_payload_b64: bytes.toString('base64'),
        address: norm.address,
        signature: sig.toString('base64'),
        signature_hex: '0x' + sig.toString('hex')
      };
    } finally {
      seed32.fill(0);
    }
  }
  throw new Error(`message signing is supported for octra, evm, and solana wallets (got ${ch.id})`);
}
