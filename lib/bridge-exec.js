import { BRIDGE_SELECTORS, encodeBurnToOctra, validateBridgeStatus, validatePreparedWoctBridge } from './bridge-abi.js';
import { BridgeError } from './errors.js';
import { signPreparedEvm, broadcastSignedEvm } from './wallets-tx.js';
import { formatDecimalUnits } from './chains.js';
import { CIRCLE_RE } from './crypto.js';
import { formatOctRaw, parseOctRaw } from './networks.js';
import { OCTRA_BRIDGE_CONTRACTS } from './octra-docs.js';
import { assertSafeOutboundRpcUrl, executeReadOnlyChainCall, fetchExternalBalance, fetchExternalTokens } from './wallets.js';
import { prepareChainTxProposal } from './wallets.js';
function bridgeRaw(value, decimal = false) {
  try {
    const raw = decimal ? parseOctRaw(value, false) : String(value);
    if (!/^\d+$/.test(raw)) throw new BridgeError('invalid bridge quantity');
    return BigInt(raw);
  } catch (cause) {
    throw new BridgeError('invalid bridge amount', { cause });
  }
}
const bridge_contract = OCTRA_BRIDGE_CONTRACTS.ethereum_bridge_address,
  woct_contract = OCTRA_BRIDGE_CONTRACTS.woct_address;
const EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
function decodeUint256Hex(hex) {
  const s = String(hex || '').trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(s)) throw new BridgeError('unexpected uint256 response from ethereum bridge');
  return BigInt(s);
}
export async function fetchMainnetBridgeStatus({ rpcUrl = '' } = {}) {
  const call = (method, params = []) => executeReadOnlyChainCall({ chain: 'evm', rpcUrl, method, params });
  const chainCall = await call('eth_chainId');
  const chainId = Number(decodeUint256Hex(chainCall.result));
  if (chainId !== OCTRA_BRIDGE_CONTRACTS.ethereum_chain_id) throw new BridgeError('expected mainnet chain 1, got ' + chainId);
  const readStatus = async data => {
    const { result } = await call('eth_call', [{ to: bridge_contract, data }, 'latest']);
    return decodeUint256Hex(result);
  };
  const names = ['paused', 'burnCapPerTx', 'burnCapDaily', 'burnedToday'];
  const [pausedFlag, capPerTx, capDaily, burnedToday] = await Promise.all(names.map(n => readStatus(BRIDGE_SELECTORS[n])));
  const [paused, dailyRemaining] = [pausedFlag !== 0n, capDaily > burnedToday ? capDaily - burnedToday : 0n];
  const status = { chain_id: chainId, bridge_contract, woct_contract, paused };
  const limits = { cap_per_tx: capPerTx, cap_daily: capDaily, burned_today: burnedToday, daily_remaining: dailyRemaining };
  for (const [key, n] of Object.entries(limits)) {
    status[key + '_raw'] = String(n);
    status[key + '_woct'] = formatOctRaw(n);
  }
  return status;
}
export async function fetchEthereumFundingSnapshot({ address, rpcUrl = '' } = {}) {
  const addr = String(address || '').trim();
  if (!EVM_ADDR_RE.test(addr)) throw new BridgeError('expected 0x followed by 40 hex characters');
  const [ethBal, tokRes, bridge] = await Promise.all([
    fetchExternalBalance({ chain: 'evm', address: addr, rpcUrl }),
    fetchExternalTokens({ chain: 'evm', address: addr, rpcUrl, tokenAddresses: [OCTRA_BRIDGE_CONTRACTS.woct_address] }),
    fetchMainnetBridgeStatus({ rpcUrl })
  ]);
  const woctTok = (tokRes.tokens || []).find(
    x => String(x.contract || '').toLowerCase() === OCTRA_BRIDGE_CONTRACTS.woct_address.toLowerCase()
  );
  const woctRaw = bridgeRaw(woctTok?.amount_raw || '0');
  const eth = { eth_balance: ethBal.balance, eth_raw: ethBal.balance_raw };
  return { address: addr, ...eth, woct_balance: formatOctRaw(woctRaw), woct_raw: String(woctRaw), bridge };
}
export async function prepareWoctBridgeTx({ evmAddress, octraRecipient, amountWoct, rpcUrl = '' } = {}) {
  const [addr, recipient] = [String(evmAddress || '').trim(), String(octraRecipient || '').trim()];
  if (!EVM_ADDR_RE.test(addr)) throw new BridgeError('invalid ethereum sender address');
  if (!CIRCLE_RE.test(recipient)) throw new BridgeError('invalid octra recipient address');
  const amountRaw = bridgeRaw(amountWoct, true);
  if (amountRaw <= 0n) throw new BridgeError('bridge amount must be greater than zero');
  const snapshot = await fetchEthereumFundingSnapshot({ address: addr, rpcUrl });
  validateBridgeStatus(snapshot.bridge, { amountRaw, woctBalanceRaw: snapshot.woct_raw, ethBalanceRaw: snapshot.eth_raw });
  const [data, walletMeta] = [encodeBurnToOctra(recipient, amountRaw), { chain: 'evm', address: addr, rpc_url: rpcUrl }];
  const prepared = await prepareChainTxProposal({ walletMeta, to: bridge_contract, amount: '0', data });
  if (prepared.gas_estimated !== true)
    throw new BridgeError('gas estimation failed for burnToOctra, refusing fallback gas limit');
  const expected = { expectedRecipient: recipient, expectedWoctRaw: String(amountRaw) };
  const { feeWei } = validatePreparedWoctBridge(prepared, expected);
  const fee = formatDecimalUnits(feeWei, 18);
  if (feeWei > bridgeRaw(snapshot.eth_raw)) throw new BridgeError(`insufficient ETH for estimated gas (max fee ~${fee} ETH)`);
  const burn = { octra_recipient: recipient, woct_amount: formatOctRaw(amountRaw), woct_raw: String(amountRaw) };
  return { ok: true, snapshot, ...burn, bridge_contract, woct_contract, prepared };
}
export async function signAndBroadcastWoctBridge({ priv32, prepared, expectedRecipient, expectedWoctRaw, onSigned } = {}) {
  if (!Buffer.isBuffer(priv32) || priv32.length !== 32) throw new BridgeError('valid 32-byte ethereum signing key required');
  if (!CIRCLE_RE.test(String(expectedRecipient).trim())) throw new BridgeError('expected octra recipient is required');
  if (!/^[1-9]\d*$/.test(String(expectedWoctRaw))) throw new BridgeError('expected wOCT raw amount is required before signing');
  prepared = { ...prepared };
  validatePreparedWoctBridge(prepared, { expectedRecipient, expectedWoctRaw });
  try {
    await assertSafeOutboundRpcUrl(prepared.rpc_url);
  } catch (err) {
    throw Object.assign(err, { before_sign: true });
  }
  const keyCopy = Buffer.from(priv32);
  const wipe = () => keyCopy.fill(0);
  process.once('exit', wipe);
  let signed;
  try {
    signed = signPreparedEvm(keyCopy, prepared);
  } catch (err) {
    throw Object.assign(err, { before_sign: true });
  } finally {
    wipe();
    process.off('exit', wipe);
  }
  return broadcastSignedEvm(prepared, signed, onSigned);
}
