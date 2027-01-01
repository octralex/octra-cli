import { evmAddressFromPriv, keccak256, parsePrivHex32 } from './chains.js';
import { CIRCLE_RE, ensure } from './crypto-kdf.js';
import { BridgeError } from './errors.js';
import { formatOctRaw } from './networks.js';
import { OCTRA_BRIDGE_CONTRACTS } from './octra-docs.js';
const [UINT256_MAX, RECIPIENT_BYTES] = [(1n << 256n) - 1n, 47];
const CALLDATA_BODY_HEX = 320;
const sel = sig => '0x' + keccak256(Buffer.from(sig, 'utf8')).subarray(0, 4).toString('hex');
const word = n => BigInt(n).toString(16).padStart(64, '0');
const check = (ok, message) => ensure(ok, message, BridgeError);
const SIGS =
  'paused paused()|burnCapPerTx burnCapPerTx()|burnCapDaily burnCapDaily()|burnedToday burnedToday()|burnToOctra burnToOctra(string,uint256)';
export const BRIDGE_SELECTORS = Object.freeze(
  Object.fromEntries(
    SIGS.split('|')
      .map(e => e.split(' '))
      .map(([k, s]) => [k, sel(s)])
  )
);
export const BRIDGE_MIN_GAS = 21000n;
export const BRIDGE_MAX_GAS = 1000000n;
export const BRIDGE_MAX_FEE_WEI = 500000000000000000n;
function toRaw(value, label) {
  const digits = String(value ?? '').trim();
  check(/^\d+$/.test(digits), `invalid ${label} in ethereum bridge data`);
  return BigInt(digits);
}
export function encodeBurnToOctra(octraRecipient, amountRaw) {
  const recipient = String(octraRecipient || '').trim();
  check(CIRCLE_RE.test(recipient), 'valid 47-character oct... recipient address required for bridge');
  const digits = String(amountRaw ?? '').trim();
  const amount = /^\d+$/.test(digits) ? BigInt(digits) : 0n;
  const positive = amount > 0n && amount <= UINT256_MAX;
  check(positive, 'bridge wOCT amount must be a positive integer in raw 6-decimal units');
  const text = Buffer.from(recipient, 'utf8').toString('hex').padEnd(128, '0');
  return BRIDGE_SELECTORS.burnToOctra + word(64) + word(amount) + word(RECIPIENT_BYTES) + text;
}
export function decodeBurnToOctra(dataHex) {
  const data = `${dataHex || ''}`.trim().toLowerCase();
  check(data.startsWith(BRIDGE_SELECTORS.burnToOctra), 'calldata does not invoke burnToOctra(string,uint256)');
  const body = data.slice(BRIDGE_SELECTORS.burnToOctra.length);
  check(body.length === CALLDATA_BODY_HEX && /^[0-9a-f]+$/.test(body), 'malformed burnToOctra calldata');
  const [offset, amount, length] = [0, 64, 128].map(at => BigInt('0x' + body.slice(at, at + 64)));
  check(offset === 64n, 'unexpected burnToOctra string offset');
  check(amount > 0n, 'burnToOctra amount must be greater than zero');
  check(length === BigInt(RECIPIENT_BYTES), 'unexpected burnToOctra recipient length');
  const text = body.slice(192);
  check(/^0*$/.test(text.slice(RECIPIENT_BYTES * 2)), 'non-zero padding in burnToOctra calldata');
  const octraRecipient = Buffer.from(text.slice(0, RECIPIENT_BYTES * 2), 'hex').toString('utf8');
  check(CIRCLE_RE.test(octraRecipient), 'decoded burnToOctra recipient is not a valid oct... address');
  return { octraRecipient, amountRaw: amount.toString(), amountWoct: formatOctRaw(amount) };
}
export function parseEvmPrivateKeyForOnboarding(secretInput) {
  const priv32 = parsePrivHex32(secretInput);
  try {
    return { priv32, address: evmAddressFromPriv(priv32) };
  } catch (err) {
    priv32.fill(0);
    throw err;
  }
}
export function validateBridgeStatus(status, { amountRaw, woctBalanceRaw = null, ethBalanceRaw = null } = {}) {
  const onMainnet = Number(status?.chain_id) === OCTRA_BRIDGE_CONTRACTS.ethereum_chain_id;
  check(onMainnet, 'bridge status must come from ethereum mainnet (chain 1)');
  check(status.paused === false, 'the ethereum mainnet octra bridge is currently paused');
  const amount = toRaw(amountRaw, 'bridge amount');
  check(amount > 0n, 'bridge amount must be greater than zero');
  const capPerTx = toRaw(status.cap_per_tx_raw, 'per-transaction cap');
  const dailyRemaining = toRaw(status.daily_remaining_raw, 'daily cap');
  const over = (cap, raw) => `amount ${formatOctRaw(amount)} wOCT exceeds ${cap} bridge cap (${formatOctRaw(raw)} wOCT)`;
  check(amount <= capPerTx, over('per-transaction', capPerTx));
  check(amount <= dailyRemaining, over('remaining daily', dailyRemaining));
  const woct = woctBalanceRaw === null ? amount : toRaw(woctBalanceRaw, 'wOCT balance');
  const short = `${formatOctRaw(woct)} wOCT available, need ${formatOctRaw(amount)} wOCT`;
  check(woct >= amount, `insufficient wOCT on ethereum (${short})`);
  const funded = ethBalanceRaw === null || toRaw(ethBalanceRaw, 'ETH balance') > 0n;
  check(funded, 'no ETH available on ethereum mainnet for gas');
  return { amountRaw: amount, capPerTx, dailyRemaining };
}
function validateBridgeGas(prepared) {
  const [gasLimit, maxFeeWei] = [toRaw(prepared.gas_limit, 'gas limit'), toRaw(prepared.max_fee_wei, 'max fee')];
  const priorityFeeWei = toRaw(prepared.max_priority_fee_wei, 'priority fee');
  const inRange = gasLimit >= BRIDGE_MIN_GAS && gasLimit <= BRIDGE_MAX_GAS;
  check(inRange, 'ethereum gas limit is outside the safe bridge range (21,000 to 1,000,000)');
  check(maxFeeWei > 0n && maxFeeWei >= priorityFeeWei, 'invalid ethereum gas fee quote from RPC');
  const feeWei = gasLimit * maxFeeWei;
  check(feeWei <= BRIDGE_MAX_FEE_WEI, 'ethereum gas fee exceeds the 0.5 ETH local safety cap');
  return { gasLimit, maxFeeWei, priorityFeeWei, feeWei };
}
export function validatePreparedWoctBridge(prepared, { expectedRecipient, expectedWoctRaw } = {}) {
  const { ethereum_chain_id: chainId, ethereum_bridge_address: bridge } = OCTRA_BRIDGE_CONTRACTS;
  const { family, chain, chain_id: preparedChainId, from, to, nonce, rpc_url: rpcUrl } = prepared || {};
  const onMainnet = family === 'evm' && chain === 'evm' && Number(preparedChainId) === chainId;
  check(onMainnet, 'prepared bridge transaction did not target ethereum mainnet');
  const toBridge = String(to || '').toLowerCase() === bridge.toLowerCase();
  check(toBridge, 'bridge contract address mismatch, refusing to sign');
  check(/^0x[0-9a-fA-F]{40}$/.test(from), 'prepared bridge transaction has no valid sender address');
  check(Number.isSafeInteger(nonce) && nonce >= 0, 'prepared bridge transaction has no valid nonce');
  check(typeof rpcUrl === 'string' && rpcUrl.trim(), 'prepared bridge transaction has no ethereum RPC URL');
  check(String(prepared.amount_raw ?? '') === '0', 'burnToOctra must send 0 ETH value, refusing to sign');
  check(prepared.simulation_ok === true, 'bridge simulation did not pass, refusing to sign');
  check(prepared.gas_estimated === true, 'bridge gas estimation did not succeed, refusing to sign');
  const [gas, decoded] = [validateBridgeGas(prepared), decodeBurnToOctra(prepared.data)];
  const sameRecipient = decoded.octraRecipient === String(expectedRecipient || '').trim();
  check(sameRecipient, 'decoded bridge recipient mismatch, refusing to sign');
  const sameAmount = decoded.amountRaw === String(expectedWoctRaw ?? '');
  check(sameAmount, 'decoded bridge amount mismatch, refusing to sign');
  return { ...decoded, ...gas };
}
export function assertValidTxHash64(txHash, expectedHash = '') {
  const hash = typeof txHash === 'string' ? txHash.trim().toLowerCase() : '';
  check(/^0x[0-9a-f]{64}$/.test(hash), 'RPC returned empty or invalid ethereum transaction hash');
  const expected = `${expectedHash || ''}`.trim().toLowerCase();
  check(!expected || hash === expected, `RPC returned mismatched ethereum transaction hash (${hash} vs ${expected})`);
  return hash;
}
