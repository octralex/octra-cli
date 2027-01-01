import { decodeAbiString, encodeErc20Call, formatDecimalUnits } from './chains.js';
import { explorerAddressUrl, explorerTxUrl } from './networks.js';
import { resolveSafeEndpoint } from './ssrf.js';
import { normalizeChain, fetchJson, jsonRpc, rpcEnvelope, hexQuantity } from './wallets-rpc.js';
import { RpcError, ProtocolError, ValidationError, isTransientNetworkError, errorCode, errorMessage } from './errors.js';
function checked(chain, address) {
  const ch = normalizeChain(chain);
  if (!ch.validateAddress(address)) throw new ValidationError('invalid ' + ch.id + ' address: ' + address);
  return ch;
}
async function octra(url, method, params, local, rpc) {
  const data = typeof rpc?.call === 'function' ? await rpc.call(method, params) : await rpcEnvelope(url, method, params, local);
  if (!data?.error && !Object.hasOwn(data || {}, 'result')) throw new ProtocolError('missing RPC result for ' + method);
  return data;
}
async function bitcoin(url, address, local, suffix = '') {
  const target = await resolveSafeEndpoint(url, { allowPrivate: Boolean(local), requireHttps: !local });
  const endpoint = target.url.replace(/\/+$/, '') + '/address/' + encodeURIComponent(address) + suffix;
  return fetchJson(endpoint, {}, 15000, { ...target, url: endpoint });
}
function integer(n) {
  if (!/^\d+$/.test(String(n)) || (typeof n === 'number' && !Number.isSafeInteger(n)))
    throw new ProtocolError('invalid RPC amount');
  return BigInt(n);
}
export async function fetchExternalBalance({ chain, address, rpcUrl = '', octraRpc = null, allowLocalRpc = false }) {
  const ch = checked(chain, address),
    url = rpcUrl || ch.default_rpc;
  const call = (method, options) => jsonRpc(url, method, [address, options], 15000, { allowLocalRpc });
  let raw, balance;
  if (ch.family === 'octra') {
    const { result, error } = await octra(url, 'octra_balance', [address], allowLocalRpc, octraRpc);
    if (error && error.code !== 100) throw new RpcError('octra_balance error: ' + JSON.stringify(error));
    raw = integer(error ? 0 : (result?.balance_raw ?? 0));
    balance = String(error ? 0 : (result?.balance ?? 0));
  } else if (ch.family === 'evm') raw = hexQuantity(await call('eth_getBalance', 'latest'), 'balance');
  else if (ch.family === 'solana') raw = integer((await call('getBalance', { commitment: 'confirmed' }))?.value);
  else {
    const data = await bitcoin(url, address, allowLocalRpc);
    const net = s => integer(s?.funded_txo_sum ?? 0) - integer(s?.spent_txo_sum ?? 0);
    raw = net(data.chain_stats) + net(data.mempool_stats);
  }
  balance ??= formatDecimalUnits(raw, ch.decimals);
  return { chain: ch.id, address, balance, balance_raw: String(raw), unit: ch.unit, rpc_url: url, funded: raw > 0n };
}
export async function fetchExternalTokens({ chain, address, rpcUrl = '', tokenAddresses = [] }) {
  const ch = checked(chain, address);
  const url = rpcUrl || ch.default_rpc;
  if (ch.family === 'solana') {
    const programs = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];
    const options = { encoding: 'jsonParsed', commitment: 'confirmed' };
    const settled = await Promise.all(
      programs.map(async programId => {
        try {
          const res = await jsonRpc(url, 'getTokenAccountsByOwner', [address, { programId }, options]);
          const rows = [];
          for (const item of res?.value || []) {
            const info = item?.account?.data?.parsed?.info;
            if (!info) continue;
            const ta = info.tokenAmount || {};
            const [amount, amount_raw] = [String(ta.uiAmountString ?? ta.uiAmount ?? '0'), String(ta.amount || '0')];
            const decimals = Number(ta.decimals || 0);
            rows.push({ mint: info.mint, account: item.pubkey, amount, amount_raw, decimals, program: programId });
          }
          return { ok: true, rows };
        } catch (err) {
          if (!(err instanceof RpcError) && !isTransientNetworkError(err)) throw err;
          return { ok: false, programId, err };
        }
      })
    );
    const tokens = settled.flatMap(r => (r.ok ? r.rows : []));
    const failed = settled.filter(r => !r.ok);
    const unavailable = failed.map(r => r.programId);
    if (unavailable.length === programs.length)
      throw new RpcError('solana token balances unavailable. check the RPC endpoint.', { cause: failed.at(-1)?.err });
    return { chain: ch.id, address, rpc_url: url, tokens, ...(unavailable.length ? { unavailable_programs: unavailable } : {}) };
  }
  if (ch.family === 'evm') {
    const list = Array.isArray(tokenAddresses) ? tokenAddresses.filter(Boolean) : [];
    for (const tokenAddr of list)
      if (!ch.validateAddress(tokenAddr)) throw new ValidationError(`invalid ERC-20 contract address: ${tokenAddr}`);
    const diagnostics = [];
    const fetchOne = async tokenAddr => {
      const call = (method, arg) => jsonRpc(url, 'eth_call', [{ to: tokenAddr, data: encodeErc20Call(method, arg) }, 'latest']);
      async function metadata(method, decode) {
        try {
          return decode(await call(method));
        } catch (err) {
          if (!(err instanceof RpcError || err instanceof ProtocolError || isTransientNetworkError(err))) throw err;
          diagnostics.push({ contract: tokenAddr, method, message: errorMessage(err).slice(0, 256) });
          return null;
        }
      }
      const dec = hex => {
        const n = hexQuantity(hex, 'decimals');
        if (n > 255n) throw new ProtocolError('invalid token decimals');
        return Number(n);
      };
      const sym = hex => {
        const val = decodeAbiString(hex);
        if (!val) throw new ProtocolError('invalid token symbol');
        return val;
      };
      const reqs = [call('balanceOf', address), metadata('decimals', dec), metadata('symbol', sym)];
      const [balHex, decimals, symbol] = await Promise.all(reqs);
      const raw = hexQuantity(balHex === '0x' ? '0x0' : balHex, 'token balance');
      const amount = decimals === null ? null : formatDecimalUnits(raw, decimals);
      return { contract: tokenAddr, symbol: symbol || 'ERC20', decimals, amount, amount_raw: String(raw) };
    };
    const tokens = [];
    for (let i = 0; i < list.length; i += 8) tokens.push(...(await Promise.all(list.slice(i, i + 8).map(fetchOne))));
    return { chain: ch.id, address, rpc_url: url, tokens, ...(diagnostics.length ? { diagnostics } : {}) };
  }
  throw new ValidationError(`token queries are supported for solana and evm chains (got ${ch.id})`);
}
const numeric = n => (n === null || n === undefined ? null : Number(n));
export async function fetchExternalTxHistory(options) {
  const { chain, address, rpcUrl, octraRpc, limit, etherscanApiKey, allowLocalRpc = false } = options;
  const ch = checked(chain, address),
    url = rpcUrl || ch.default_rpc;
  const maxItems = Math.max(1, Math.min(25, Number(limit) || 10));
  const base = { chain: ch.id, address, explorer_url: explorerAddressUrl(ch.id, address) };
  const history = (source, items, map, total) => {
    const rows = Array.isArray(items) ? items : [];
    return { ...base, source, total: Number(total ?? rows.length), transactions: rows.slice(0, maxItems).map(map) };
  };
  const link = hash => ({ hash: String(hash || ''), explorer_url: explorerTxUrl(ch.id, hash) });
  const matches = a => (ch.family === 'evm' ? a.toLowerCase() === address.toLowerCase() : a === address);
  function transfer(tx, amount) {
    const [from, to] = [String(tx.from || ''), String(tx.to || '')];
    const direction = matches(from) ? (matches(to) ? 'self' : 'out') : 'in';
    return { ...link(tx.hash), from, to, direction, amount, unit: ch.unit };
  }
  if (ch.family === 'octra') {
    const call = () => octra(url, 'octra_transactionsByAddress', [address, maxItems], allowLocalRpc, octraRpc);
    let data = await call();
    if (data.error?.code === -32012) data = await call();
    if (data.error)
      throw new RpcError('octra_transactionsByAddress error: ' + (data.error.message || JSON.stringify(data.error)));
    const { transactions, total } = data.result || {};
    const row = tx => {
      const [op, epoch, time] = [String(tx.op_type || 'standard'), numeric(tx.epoch), numeric(tx.timestamp)];
      return {
        ...transfer(tx, String(tx.amount ?? '0')),
        op,
        epoch,
        timestamp: time === null ? null : Math.floor(time),
        status: 'confirmed'
      };
    };
    return history('octra_rpc', transactions, row, total);
  }
  const call = (method, params) => jsonRpc(url, method, params, 15000, { allowLocalRpc });
  if (ch.family === 'solana') {
    const rows = await call('getSignaturesForAddress', [address, { limit: maxItems, commitment: 'confirmed' }]);
    return history('solana_rpc', rows, tx => {
      const status = tx.err ? 'failed' : String(tx.confirmationStatus || 'confirmed');
      const [slot, timestamp, memo] = [numeric(tx.slot), numeric(tx.blockTime), String(tx.memo || '')];
      return { ...link(tx.signature), direction: 'tx', slot, timestamp, status, memo };
    });
  }
  if (ch.family === 'btc') {
    const value = o => (o?.scriptpubkey_address === address ? integer(o.value || 0) : 0n);
    return history('esplora', await bitcoin(url, address, allowLocalRpc, '/txs'), tx => {
      let net = 0n;
      for (const out of tx.vout || []) net += value(out);
      for (const input of tx.vin || []) net -= value(input?.prevout);
      const direction = net > 0n ? 'in' : net < 0n ? 'out' : 'self',
        amount = formatDecimalUnits(net < 0n ? -net : net, ch.decimals);
      const [block, timestamp] = [numeric(tx.status?.block_height), numeric(tx.status?.block_time)];
      const status = tx.status?.confirmed ? 'confirmed' : 'pending';
      return { ...link(tx.txid), direction, amount, unit: ch.unit, block, timestamp, status };
    });
  }
  function evmRow(tx) {
    const value = /^0x/i.test(tx.value) ? hexQuantity(tx.value, 'transaction value') : integer(tx.value);
    const name = `${tx.functionName || tx.methodId || ''}`.split('(')[0].trim();
    const [method, block, timestamp] = [name === '0x' ? '' : name, numeric(tx.blockNumber), numeric(tx.timeStamp)];
    const status = String(tx.isError) === '1' || String(tx.txreceipt_status) === '0' ? 'failed' : 'confirmed';
    return { ...transfer(tx, formatDecimalUnits(value, ch.decimals)), method, block, timestamp, status };
  }
  const apiKey = String(etherscanApiKey || process.env.ETHERSCAN_API_KEY || '').trim();
  const encoded = encodeURIComponent(apiKey);
  const redact = s => (apiKey ? s.replaceAll(encoded, '[redacted]').replaceAll(apiKey, '[redacted]') : s);
  const diagnostics = [];
  function failure(source, err, hasMore) {
    const message = redact(errorMessage(err));
    if (!isTransientNetworkError(err) && !(hasMore && err instanceof RpcError)) {
      if (err instanceof ProtocolError) throw new ProtocolError(message);
      if (err instanceof ValidationError) throw new ValidationError(message);
      throw new RpcError(message);
    }
    diagnostics.push({ source, code: redact(errorCode(err, 'ERR_RPC')), message: message.slice(0, 256) });
  }
  const query = `module=account&action=txlist&address=${encodeURIComponent(address)}&page=1&offset=${maxItems}&sort=desc`;
  const sources = [];
  if (apiKey) sources.push(['etherscan_v2', `https://api.etherscan.io/v2/api?chainid=${ch.chain_id}&${query}&apikey=${encoded}`]);
  if (['evm', 'sepolia'].includes(ch.id)) {
    const net = ch.id === 'sepolia' ? 'testnet' : 'mainnet';
    sources.push(['routescan', `https://api.routescan.io/v2/network/${net}/evm/${ch.chain_id}/etherscan/api?${query}`]);
  }
  for (let i = 0; i < sources.length; i++) {
    const [source, endpoint] = sources[i];
    try {
      const { result, status, message } = (await fetchJson(endpoint, {}, 12000)) || {};
      if (Array.isArray(result)) return history(source, result, evmRow);
      if (status === '0' && /no transactions found/i.test(message || result)) return history(source, [], evmRow);
      throw new RpcError(String(result || message || 'unexpected response'));
    } catch (err) {
      failure(source, err, i + 1 < sources.length);
    }
  }
  let nonce;
  try {
    nonce = Number(hexQuantity(await call('eth_getTransactionCount', [address, 'latest']), 'transaction count'));
  } catch (err) {
    failure('rpc_nonce_only', err);
    const detail = diagnostics.map(d => d.source + ' (' + d.message + ')').join(', ');
    throw new RpcError('Transaction history unavailable: ' + detail, { details: diagnostics });
  }
  const note = apiKey
    ? 'Indexed history unavailable for ' + ch.id + '. Open the explorer link for full activity.'
    : 'Public RPC does not index ' + ch.id + ' tx lists. Set ETHERSCAN_API_KEY or open the explorer link.';
  const info = { ...base, total: 0, nonce, source: 'rpc_nonce_only', transactions: [], note };
  return diagnostics.length ? { ...info, diagnostics } : info;
}
