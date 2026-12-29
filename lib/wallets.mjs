import crypto from 'node:crypto';
import {
  buildSolanaTransferTx,
  decodeAbiString,
  ed25519KeyPairFromSeed,
  encodeErc20Call,
  evmAddressFromPriv,
  formatDecimalUnits,
  parseDecimalUnits,
  parsePrivHex32,
  parseSolanaSecret,
  signEvmPersonalMessage,
  signEvmTx1559,
  signSolanaMessage,
  signSolanaWireTx
} from './chains.mjs';
import { b58Encode, CIRCLE_RE, generateWallet, normalizeWallet } from './crypto.mjs';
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
  'circle_view', 'octra_balance', 'octra_status', 'octra_transaction', 'octra_circle_info', 'octra_circleInfo'
]);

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

async function jsonRpc(url, method, params = [], timeoutMs = 15000) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status} on ${method}`);
  const data = await res.json();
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
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'octra_balance', params: [address] }),
        signal: AbortSignal.timeout(15000)
      });
      data = await res.json();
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
    const res = await fetch(`${base}/address/${encodeURIComponent(address)}`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`btc balance HTTP ${res.status}`);
    const data = await res.json();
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
    if (unavailable.length === programs.length) throw new Error('Solana token balances unavailable. Check the RPC endpoint.');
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
  const result = await jsonRpc(url, m, Array.isArray(params) ? params : [params]);
  return { chain: ch.id, rpc_url: url, method: m, result };
}

function parseStoredSecretValue(valueStr) {
  const s = String(valueStr || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { return { raw: s }; }
}

export async function prepareChainTxProposal({ walletMeta, to = '', amount = '', data = '0x', txB64 = '', method = '', params = [], maxFeeGwei = null, maxPriorityGwei = null, gasLimit = null, octraRpc = null }) {
  const ch = normalizeChain(walletMeta.chain);
  const url = walletMeta.rpc_url || ch.default_rpc;

  if (ch.family === 'octra') {
    if (!ch.validateAddress(to)) throw new Error(`invalid Octra address or Circle ID: ${to}`);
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
      throw new Error('RPC reported chain ' + chainId + ' for ' + ch.id + ' (expected ' + ch.chain_id + '). Check the wallet network.');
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
    if (txB64) {
      let simOk = true;
      let simOutput = '';
      try {
        const sim = await jsonRpc(url, 'simulateTransaction', [txB64, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true }]);
        if (sim?.value?.err) {
          simOk = false;
          simOutput = JSON.stringify(sim.value.err);
        } else {
          simOutput = `units=${sim?.value?.unitsConsumed ?? '?'}`;
        }
      } catch (err) {
        simOk = false;
        simOutput = err.message || String(err);
      }
      return {
        family: 'solana',
        chain: ch.id,
        rpc_url: url,
        from: walletMeta.address,
        to: '(serialized Solana tx)',
        amount: '',
        amount_raw: '0',
        unit: ch.unit,
        tx_b64: String(txB64).trim(),
        estimated_fee: '~0.000005 SOL',
        simulation_ok: simOk,
        simulation_output: simOutput
      };
    }

    if (!ch.validateAddress(to)) throw new Error(`invalid Solana recipient address: ${to}`);
    const lamports = parseDecimalUnits(amount, ch.decimals);
    if (lamports <= 0n) throw new Error('Solana transfer amount must be greater than zero');
    const bhRes = await jsonRpc(url, 'getLatestBlockhash', [{ commitment: 'confirmed' }]);
    const recentBlockhash = bhRes?.value?.blockhash;
    if (!recentBlockhash) throw new Error('failed to fetch Solana recent blockhash');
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
  if (prepared.family === 'octra') {
    let useSigner = octraSigner;
    if (!useSigner) {
      const sec = parseStoredSecretValue(walletSecretValue);
      if (!sec) throw new Error('wallet has no stored signing key (watch-only)');
      const norm = normalizeWallet({ private_key: sec.private_key || sec.raw, public_key: sec.public_key });
      useSigner = new Signer(new Rpc(prepared.rpc_url), norm);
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
      let signed;
      if (prepared.tx_b64) {
        signed = signSolanaWireTx({ seed32: parsed.seed32, txB64: prepared.tx_b64 });
      } else {
        const bhRes = await jsonRpc(prepared.rpc_url, 'getLatestBlockhash', [{ commitment: 'confirmed' }]);
        const recentBlockhash = bhRes?.value?.blockhash || prepared.recent_blockhash;
        signed = buildSolanaTransferTx({
          seed32: parsed.seed32,
          toAddress: prepared.to,
          lamports: BigInt(prepared.amount_raw),
          recentBlockhash
        });
      }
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
      return signSolanaMessage(parsed.seed32, message);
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
      const sig = crypto.sign(null, Buffer.from(String(message), 'utf8'), privateKey);
      return {
        scheme: 'octra-ed25519',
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
