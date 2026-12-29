import crypto from 'node:crypto';
import { b58Encode, CIRCLE_RE, generateWallet } from './crypto.mjs';
import { NETWORKS } from './networks.mjs';

export const EXTERNAL_CHAINS = {
  octra: {
    id: 'octra',
    unit: 'OCT',
    decimals: 6,
    default_rpc: NETWORKS.mainnet.rpc_url,
    validateAddress: (a) => CIRCLE_RE.test(a)
  },
  'octra-devnet': {
    id: 'octra-devnet',
    unit: 'OCT',
    decimals: 6,
    default_rpc: NETWORKS.devnet.rpc_url,
    validateAddress: (a) => CIRCLE_RE.test(a)
  },
  evm: {
    id: 'evm',
    unit: 'ETH',
    decimals: 18,
    default_rpc: 'https://ethereum-rpc.publicnode.com',
    validateAddress: (a) => /^0x[0-9a-fA-F]{40}$/.test(a)
  },
  base: {
    id: 'base',
    unit: 'ETH',
    decimals: 18,
    default_rpc: 'https://base-rpc.publicnode.com',
    validateAddress: (a) => /^0x[0-9a-fA-F]{40}$/.test(a)
  },
  arbitrum: {
    id: 'arbitrum',
    unit: 'ETH',
    decimals: 18,
    default_rpc: 'https://arbitrum-one-rpc.publicnode.com',
    validateAddress: (a) => /^0x[0-9a-fA-F]{40}$/.test(a)
  },
  solana: {
    id: 'solana',
    unit: 'SOL',
    decimals: 9,
    default_rpc: 'https://api.mainnet-beta.solana.com',
    validateAddress: (a) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)
  },
  btc: {
    id: 'btc',
    unit: 'BTC',
    decimals: 8,
    default_rpc: 'https://mempool.space/api',
    validateAddress: (a) => /^(bc1[a-z0-9]{25,90}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(a)
  }
};

export function normalizeChain(chain) {
  const k = String(chain || '').trim().toLowerCase();
  if (EXTERNAL_CHAINS[k]) return EXTERNAL_CHAINS[k];
  if (k === 'eth' || k === 'ethereum') return EXTERNAL_CHAINS.evm;
  if (k === 'sol') return EXTERNAL_CHAINS.solana;
  if (k === 'bitcoin') return EXTERNAL_CHAINS.btc;
  throw new Error(`unsupported chain "${chain}" (supported: ${Object.keys(EXTERNAL_CHAINS).join(', ')})`);
}

export function generateExternalWallet(chainName) {
  const ch = normalizeChain(chainName);
  if (ch.id === 'octra' || ch.id === 'octra-devnet') {
    const w = generateWallet();
    return {
      chain: ch.id,
      address: w.address,
      rpc_url: ch.default_rpc,
      secret: { format: 'octra-ed25519', private_key: w.private_key, public_key: w.public_key }
    };
  }
  if (ch.id === 'solana') {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const spki = publicKey.export({ format: 'der', type: 'spki' });
    const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' });
    const pub32 = spki.subarray(spki.length - 32);
    const priv32 = pkcs8.subarray(pkcs8.length - 32);
    const keypair64 = Buffer.concat([priv32, pub32]);
    return {
      chain: 'solana',
      address: b58Encode(pub32),
      rpc_url: ch.default_rpc,
      secret: { format: 'solana-keypair-b64', keypair_b64: keypair64.toString('base64') }
    };
  }
  throw new Error(`automatic local key generation supports octra, octra-devnet, and solana; for ${ch.id} import an existing address and key via "octracloud wallet add"`);
}

function formatUnits(bigVal, decimals) {
  const neg = bigVal < 0n;
  const v = neg ? -bigVal : bigVal;
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const frac = (v % base).toString().padStart(decimals, '0').slice(0, 6).replace(/0+$/, '');
  return (neg ? '-' : '') + (frac ? `${whole}.${frac}` : whole.toString());
}

export async function fetchExternalBalance({ chain, address, rpcUrl = '' }) {
  const ch = normalizeChain(chain);
  if (!ch.validateAddress(address)) {
    throw new Error(`invalid ${ch.id} address: ${address}`);
  }
  const url = rpcUrl || ch.default_rpc;

  if (ch.id === 'octra' || ch.id === 'octra-devnet') {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'octra_balance', params: [address] }),
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json();
    if (data.error) {
      if (data.error.code === 100) return { chain: ch.id, address, balance: '0', unit: ch.unit, rpc_url: url, funded: false };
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

  if (ch.id === 'evm' || ch.id === 'base' || ch.id === 'arbitrum') {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [address, 'latest'] }),
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json();
    if (data.error) throw new Error(`eth_getBalance error: ${JSON.stringify(data.error)}`);
    const wei = BigInt(data.result || '0x0');
    return {
      chain: ch.id,
      address,
      balance: formatUnits(wei, ch.decimals),
      balance_raw: wei.toString(),
      unit: ch.unit,
      rpc_url: url,
      funded: wei > 0n
    };
  }

  if (ch.id === 'solana') {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getBalance', params: [address] }),
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json();
    if (data.error) throw new Error(`solana getBalance error: ${JSON.stringify(data.error)}`);
    const lamports = BigInt(data.result?.value ?? 0);
    return {
      chain: ch.id,
      address,
      balance: formatUnits(lamports, ch.decimals),
      balance_raw: lamports.toString(),
      unit: ch.unit,
      rpc_url: url,
      funded: lamports > 0n
    };
  }

  if (ch.id === 'btc') {
    const base = url.replace(/\/+$/, '');
    const res = await fetch(`${base}/address/${encodeURIComponent(address)}`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`btc balance HTTP ${res.status}`);
    const data = await res.json();
    const cs = data.chain_stats || {};
    const ms = data.mempool_stats || {};
    const sats = BigInt((cs.funded_txo_sum || 0) - (cs.spent_txo_sum || 0) + (ms.funded_txo_sum || 0) - (ms.spent_txo_sum || 0));
    return {
      chain: ch.id,
      address,
      balance: formatUnits(sats, ch.decimals),
      balance_raw: sats.toString(),
      unit: ch.unit,
      rpc_url: url,
      funded: sats > 0n
    };
  }

  throw new Error(`balance lookup not implemented for ${ch.id}`);
}
