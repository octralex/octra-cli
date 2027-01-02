import crypto from 'node:crypto';
import * as keys from './chains.js';
import { assertValidTxHash64 } from './bridge-abi.js';
import { fetchExternalBalance } from './wallets-read.js';
import { normalizeWallet, useAndWipe } from './crypto-kdf.js';
import { Rpc, Signer } from './rpc-core.js';
import { normalizeChain, jsonRpc, hexQuantity } from './wallets-rpc.js';
import { ValidationError, RpcError, ProtocolError, isTransientNetworkError, errorMessage } from './errors.js';
export function parseStoredSecretValue(valueStr) {
  const s = String(valueStr || '').trim();
  if (!s) throw new ValidationError('wallet has no stored signing key (watch-only)');
  if (!s.startsWith('{')) return { raw: s };
  try {
    return JSON.parse(s);
  } catch (err) {
    throw new ValidationError('invalid stored wallet JSON', { details: { reason: err.name } });
  }
}
export async function signAndBroadcastChainTx({ walletSecretValue, prepared, octraSigner = null, onSigned = null }) {
  if (prepared?.tx_b64) throw new ValidationError('serialized transactions are disabled. specify a recipient and amount');
  if (prepared.family === 'octra') {
    const ch = normalizeChain(prepared.chain);
    if (ch.family !== 'octra') throw new ValidationError(`invalid Octra chain: ${prepared.chain}`);
    const expectedNet = ch.id === 'octra-devnet' ? 'devnet' : 'mainnet';
    let useSigner = octraSigner;
    if (!useSigner) {
      const sec = parseStoredSecretValue(walletSecretValue);
      const norm = normalizeWallet({ private_key: sec.private_key || sec.raw, public_key: sec.public_key });
      useSigner = new Signer(new Rpc(prepared.rpc_url, expectedNet), norm);
    } else if (useSigner.rpc?.network && useSigner.rpc.network !== 'custom' && useSigner.rpc.network !== expectedNet) {
      throw new ValidationError(`Octra signer network mismatch (expected ${expectedNet}, got ${useSigner.rpc.network})`);
    }
    if (!prepared.from || useSigner.address !== prepared.from) throw new ValidationError('Octra wallet signer mismatch');
    const { op, chain, to, method, params, amount, unit } = prepared;
    const circle = op === 'circle_call';
    if (!circle && unsigned(prepared.amount_raw) <= 0n)
      throw new ValidationError('OCT transfer amount must be greater than zero');
    const notify = typeof onSigned === 'function' ? info => onSigned({ tx_hash: info.tx_hash, from: useSigner.address }) : null;
    const subOpts = { expectedNetwork: expectedNet };
    const res = circle
      ? await useSigner.circleCall(to, method, params || [], 10000, false, notify, subOpts)
      : await useSigner.transferOct(to, String(unsigned(prepared.amount_raw)), notify, subOpts);
    const pending = !res?.ok && (res?.state === 'pending' || res?.state === 'unknown') && Boolean(res?.tx_hash);
    if (!res?.ok && !pending) {
      const txErr =
        typeof res?.tx_error === 'string'
          ? res.tx_error
          : res?.tx_error?.reason || res?.tx_error?.message || (res?.tx_error ? JSON.stringify(res.tx_error) : '');
      const reason = res?.receipt_error || txErr || res?.error?.message || res?.state || 'unknown';
      const err = new RpcError((circle ? 'circle_call ' + method : 'OCT transfer') + ' failed: ' + reason);
      throw Object.assign(err, { ...(res?.tx_hash && { tx_hash: res.tx_hash }), ...(res?.state && { state: res.state }) });
    }
    const extra = pending ? { pending: true, state: res.state, status: res.status || res.state } : {};
    const meta = {
      ok: Boolean(res.ok),
      ...extra,
      chain,
      to,
      from: useSigner.address,
      tx_hash: res.tx_hash,
      epoch: res.epoch ?? null
    };
    return circle
      ? { ...meta, op, method, receipt_return: res.receipt_return ?? null }
      : { ...meta, op: 'transfer', amount, unit };
  }
  const sec = parseStoredSecretValue(walletSecretValue);
  if (prepared.family === 'evm') {
    if (!prepared.chain) throw new ValidationError('EVM transaction missing chain');
    const signed = withEvmKey(sec, key => signPreparedEvm(key, prepared));
    return broadcastSignedEvm(prepared, signed, onSigned);
  }
  if (prepared.family === 'solana') {
    const ch = normalizeChain(prepared.chain);
    if (ch.family !== 'solana') throw new ValidationError(`invalid Solana chain: ${prepared.chain}`);
    const lamports = unsigned(prepared.amount_raw);
    withSolKey(sec, p => {
      if (p.address !== prepared.from) throw new ValidationError('Solana signer mismatch');
    });
    const recentBlockhash = await solanaBlockhashChecked(prepared.rpc_url, ch.id);
    const signed = withSolKey(sec, p =>
      keys.buildSolanaTransferTx({ seed32: p.seed32, toAddress: prepared.to, lamports, recentBlockhash })
    );
    return broadcast(prepared, signed.from, signed.signature, onSigned, async () => {
      const args = [signed.raw_b64, { encoding: 'base64', preflightCommitment: 'confirmed' }];
      const sig = await jsonRpc(prepared.rpc_url, 'sendTransaction', args, 20000);
      if (sig !== signed.signature) throw new ProtocolError('RPC returned mismatched Solana transaction signature');
    });
  }
  throw new ValidationError(`unsupported transaction family: ${prepared.family}`);
}
const withEvmKey = (sec, fn) => useAndWipe(keys.parsePrivHex32(sec.private_key_hex || sec.raw || ''), fn);
function withSolKey(sec, fn) {
  const parsed = keys.parseSolanaSecret(sec.keypair_b64 || sec.raw || '');
  try {
    return fn(parsed);
  } finally {
    parsed.seed32.fill(0);
    parsed.keypair64.fill(0);
  }
}
export function signExternalMessage({ chain, walletSecretValue, message }) {
  const [ch, sec] = [normalizeChain(chain), parseStoredSecretValue(walletSecretValue)];
  if (ch.family === 'evm') return withEvmKey(sec, key => keys.signEvmPersonalMessage(key, message));
  if (ch.family === 'solana') return withSolKey(sec, p => keys.signSolanaMessage(p.seed32, message, ch.id));
  if (ch.family === 'octra') {
    const norm = normalizeWallet({ private_key: sec.private_key || sec.raw, public_key: sec.public_key });
    return useAndWipe(Buffer.from(norm.private_key, 'base64'), seed32 => {
      const bytes = keys.offchainMessage(ch.id, message);
      const sig = crypto.sign(null, bytes, keys.ed25519KeyPairFromSeed(seed32).privateKey);
      const sigs = { signature: sig.toString('base64'), signature_hex: '0x' + sig.toString('hex') };
      return {
        scheme: 'octra-offchain-ed25519-v1',
        signed_payload_b64: bytes.toString('base64'),
        address: norm.address,
        ...sigs
      };
    });
  }
  throw new ValidationError(`message signing is supported for octra, evm, and solana wallets (got ${ch.id})`);
}
export function signPreparedEvm(priv32, prepared) {
  const derived = keys.evmAddressFromPriv(priv32);
  if (!prepared?.from || derived.toLowerCase() !== String(prepared.from).toLowerCase())
    throw new ValidationError('EVM signer mismatch');
  const [chainId, nonce] = [unsigned(prepared.chain_id), unsigned(prepared.nonce)];
  const [to, data] = [String(prepared.to || ''), prepared.data || '0x'];
  if (chainId <= 0n) throw new ValidationError('invalid EVM chain_id');
  if (prepared.chain) {
    const ch = normalizeChain(prepared.chain);
    if (ch.family !== 'evm' || BigInt(ch.chain_id) !== chainId)
      throw new ValidationError(`EVM chain_id mismatch (${prepared.chain} expects ${ch.chain_id}, got ${chainId})`);
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(to)) throw new ValidationError(`invalid EVM recipient: ${to}`);
  const [maxPriorityFeePerGas, maxFeePerGas] = [unsigned(prepared.max_priority_fee_wei), unsigned(prepared.max_fee_wei)];
  const [gasLimit, value] = [unsigned(prepared.gas_limit), unsigned(prepared.amount_raw)];
  if (gasLimit < 21000n || maxFeePerGas < maxPriorityFeePerGas) throw new ValidationError('invalid EVM gas settings');
  const fees = { maxPriorityFeePerGas, maxFeePerGas, gasLimit };
  return keys.signEvmTx1559(priv32, { chainId, nonce, ...fees, to, value, data });
}
async function broadcast({ chain, to, amount, unit }, from, tx_hash, onSigned, send) {
  if (typeof onSigned === 'function') await onSigned({ tx_hash, from });
  try {
    await send();
  } catch (err) {
    if (err && typeof err === 'object') {
      err.tx_hash = tx_hash;
      err.state ||= 'unknown';
      if (typeof err.message === 'string' && !err.message.includes(tx_hash))
        err.message += ` (tx_hash: ${tx_hash}, verify before retrying)`;
    }
    throw err;
  }
  return { ok: true, chain, from, to, amount, unit, tx_hash };
}
export function broadcastSignedEvm(prepared, signed, onSigned) {
  return broadcast(prepared, signed.from, signed.tx_hash, onSigned, async () => {
    const hash = await jsonRpc(prepared.rpc_url, 'eth_sendRawTransaction', [signed.raw_tx], 20000);
    try {
      assertValidTxHash64(hash, signed.tx_hash);
    } catch (err) {
      throw new ProtocolError(err.message, { cause: err });
    }
  });
}
const SOLANA_GENESIS = {
  solana: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  'solana-devnet': 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'
};
async function solanaBlockhashChecked(url, chainId) {
  const expected = SOLANA_GENESIS[chainId];
  if (!expected) throw new ValidationError(`unsupported Solana cluster: ${chainId}`);
  const reqs = [jsonRpc(url, 'getGenesisHash', []), jsonRpc(url, 'getLatestBlockhash', [{ commitment: 'confirmed' }])];
  const [genesis, bh] = await Promise.all(reqs);
  if (genesis !== expected) throw new ProtocolError(`Solana RPC genesis hash mismatch for ${chainId}`);
  if (!bh?.value?.blockhash) throw new ProtocolError('failed to fetch solana recent blockhash');
  return bh.value.blockhash;
}
function unsigned(value) {
  if (!/^\d+$/.test(String(value)) || (typeof value === 'number' && !Number.isSafeInteger(value)))
    throw new ValidationError('invalid unsigned transaction quantity');
  return BigInt(value);
}
export async function prepareChainTxProposal(options) {
  const { walletMeta, to = '', amount = '', txB64, method, params = [], octraRpc } = options;
  const {
    maxFeeGwei = null,
    maxPriorityGwei = null,
    maxFeeWei = null,
    maxPriorityWei = null,
    gasLimit = null,
    ou = null
  } = options;
  let data = options.data;
  if (txB64) throw new ValidationError('serialized transactions are disabled. specify a recipient and amount');
  const { id: chain, family, default_rpc, unit, decimals, validateAddress, chain_id } = normalizeChain(walletMeta.chain);
  if (family === 'btc')
    throw new ValidationError('watch-only wallet. transfers support octra, octra-devnet, EVM and Solana networks');
  if (!validateAddress(to)) throw new ValidationError('invalid ' + family + ' recipient address: ' + to);
  const [url, from] = [walletMeta.rpc_url || default_rpc, walletMeta.address];
  const common = { family, chain, rpc_url: url, unit, from, to };
  const fmt = n => keys.formatDecimalUnits(n, decimals);
  const circle = family === 'octra' && method;
  const value = circle || (family === 'evm' && !amount) ? 0n : keys.parseDecimalUnits(amount, decimals);
  const transfer = { ...common, amount: fmt(value), amount_raw: String(value) };
  if (family !== 'evm') {
    const sol = family === 'solana';
    if (!circle && value <= 0n) throw new ValidationError(unit + ' transfer amount must be greater than zero');
    const bal = await fetchExternalBalance({ chain, address: from, rpcUrl: url, octraRpc, allowLocalRpc: family === 'octra' });
    const ouVal = family === 'octra' && ou !== null && ou !== undefined ? unsigned(ou) : null;
    const needed = value + (ouVal ?? (circle ? 50000n : sol ? 5000n : 1000n));
    const simulation_ok = BigInt(bal.balance_raw) >= needed;
    const simulation_output = simulation_ok
      ? 'balance ' + bal.balance + ' ' + unit + ' covers ' + (circle ? 'circle call' : 'transfer') + ' + fee'
      : 'insufficient balance (' + bal.balance + ' ' + unit + ' < ' + fmt(needed) + ' ' + unit + ')';
    const proposal = { ...transfer, ...(ouVal !== null && { ou: String(ouVal) }), simulation_ok, simulation_output };
    if (sol) return { ...proposal, recent_blockhash: await solanaBlockhashChecked(url, chain), estimated_fee: '0.000005 SOL' };
    if (!circle) return { ...proposal, op: 'transfer', estimated_fee: '~0.001 OCT' };
    const call = { op: 'circle_call', method: String(method).trim(), params: Array.isArray(params) ? params : [] };
    return { ...proposal, ...call, estimated_fee: 'dynamic OU (~0.01 OCT)' };
  }
  data = String(data || '').trim() || '0x';
  if (!/^0x([0-9a-fA-F]{2})*$/.test(data)) throw new ValidationError('invalid EVM calldata hex');
  const specified = gasLimit === null || gasLimit === undefined ? null : unsigned(gasLimit);
  if (specified !== null && specified < 21000n) throw new ValidationError('gas_limit must be at least 21000');
  const quantity = async (method, args) => hexQuantity(await jsonRpc(url, method, args), method);
  const nonceRequest = quantity('eth_getTransactionCount', [from, 'pending']);
  const [reported, count, price] = await Promise.all([quantity('eth_chainId'), nonceRequest, quantity('eth_gasPrice')]);
  if (reported !== BigInt(chain_id))
    throw new ProtocolError(`RPC reported chain ${reported} for ${chain} (expected ${chain_id})`);
  const [nonce, diagnostics] = [Number(count), []];
  if (!Number.isSafeInteger(nonce)) throw new ProtocolError('invalid transaction count');
  async function estimate(method, args) {
    try {
      const raw = await jsonRpc(url, method, args);
      if (raw === null || raw === undefined || raw === '0x') return null;
      return hexQuantity(raw, method);
    } catch (err) {
      if (!(err instanceof RpcError) && !isTransientNetworkError(err)) throw err;
      diagnostics.push({ method, message: errorMessage(err).slice(0, 256) });
      return null;
    }
  }
  const gwei = n => keys.parseDecimalUnits(String(n), 9);
  const tx = { from, to, value: '0x' + value.toString(16), data };
  const simCall = async () => {
    try {
      return { ok: true, output: String(await jsonRpc(url, 'eth_call', [tx, 'latest'])) };
    } catch (err) {
      if (!(err instanceof RpcError) && !isTransientNetworkError(err)) throw err;
      return { ok: false, output: errorMessage(err) };
    }
  };
  const hasPrioWei = maxPriorityWei !== null && maxPriorityWei !== undefined;
  const prioReq = hasPrioWei
    ? Promise.resolve(unsigned(maxPriorityWei))
    : maxPriorityGwei === null
      ? estimate('eth_maxPriorityFeePerGas', [])
      : Promise.resolve(gwei(maxPriorityGwei));
  const gasReq = specified === null ? estimate('eth_estimateGas', [tx]) : Promise.resolve(null);
  const [prioRaw, sim, gas] = await Promise.all([prioReq, simCall(), gasReq]);
  const prio = prioRaw ?? 1000000000n;
  const hasMaxWei = maxFeeWei !== null && maxFeeWei !== undefined;
  const max = hasMaxWei ? unsigned(maxFeeWei) : maxFeeGwei === null ? price * 2n + prio : gwei(maxFeeGwei);
  if (max < prio) throw new ValidationError('maxFeeGwei must be at least maxPriorityGwei');
  const limit = specified ?? (gas !== null ? (gas * 12n) / 10n : data === '0x' ? 21000n : 150000n);
  if (limit < 21000n) throw new ValidationError('gas_limit must be at least 21000');
  const fees = { max_priority_fee_wei: String(prio), max_fee_wei: String(max), estimated_fee: fmt(limit * max) + ' ' + unit };
  const proposal = { ...transfer, chain_id, data, nonce, gas_limit: String(limit), gas_estimated: gas !== null };
  const result = { ...proposal, ...fees, simulation_ok: sim.ok, simulation_output: sim.output };
  return diagnostics.length ? { ...result, diagnostics } : result;
}
