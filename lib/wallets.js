import { parseStoredSecretValue as parseKey } from './wallets-tx.js';
import { ValidationError, ProtocolError } from './errors.js';
import crypto from 'node:crypto';
import { deriveSnsDomainKey, ensNamehash, evmAddressFromPriv, isOnEd25519Curve, parsePrivHex32 } from './chains.js';
import { parseSolanaSecret, toEip55 } from './chains.js';
import { b58Encode, CIRCLE_RE, generateWallet, normalizeWallet } from './crypto.js';
import { explorerAddressUrl, explorerTxUrl } from './networks.js';
import { EXTERNAL_CHAINS, normalizeChain, jsonRpc, hexQuantity } from './wallets-rpc.js';
export { explorerAddressUrl, explorerTxUrl };
const normalized = value => `${value || ''}`.trim().toLowerCase();
export const isPrimaryWalletAlias = name =>
  ['octra', 'primary', 'default', 'octra-primary', 'octra-devnet'].includes(normalized(name));
const ENS_REGISTRY = '0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e';
const ENS_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.eth$/i;
const SNS_NAME_RE = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.sol$/i;
const matches = (pattern, raw) => {
  const s = String(raw || '').trim();
  return s.length <= 255 && pattern.test(s);
};
export const isEnsName = raw => matches(ENS_NAME_RE, raw);
export const isSnsName = raw => matches(SNS_NAME_RE, raw);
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
  if (raw.includes('.'))
    return 'unsupported domain name (use a raw address, .eth on EVM, .sol on solana, or a saved wallet name)';
  if (chainFamily === 'octra') {
    if (/^[a-zA-Z0-9_/-]{2,64}$/.test(raw)) return '';
    return 'enter a valid oct... address, saved wallet name, or member handle';
  }
  if (chainFamily === 'evm') return 'enter a valid 0x address, ENS (.eth) name, or saved EVM wallet name';
  if (chainFamily === 'solana') return 'enter a valid solana address, SNS (.sol) name, or saved solana wallet name';
  return 'enter a valid recipient address';
}
export async function resolveEnsName(name, { rpcUrl = '', allowLocalRpc = false } = {}) {
  const clean = normalized(name);
  const [node, url] = [ensNamehash(clean).slice(2), rpcUrl || EXTERNAL_CHAINS.evm.default_rpc];
  const call = (method, params) => jsonRpc(url, method, params, 15000, { allowLocalRpc });
  if (hexQuantity(await call('eth_chainId', []), 'chain ID') !== 1n)
    throw new ProtocolError('ENS requires Ethereum mainnet (chain 1)');
  async function lookup(to, selector, failure) {
    const word = await call('eth_call', [{ to, data: selector + node }, 'latest']);
    if (typeof word !== 'string' || !/^0x0{24}[0-9a-fA-F]{40}$/.test(word) || /^0x0+$/.test(word))
      throw new ProtocolError('ENS name "' + clean + '" ' + failure);
    return '0x' + word.slice(-40);
  }
  const resolver = await lookup(ENS_REGISTRY, '0x0178b8bf', 'has no resolver');
  try {
    const address = toEip55(await lookup(resolver, '0x3b3b57de', 'does not resolve to an EVM address'));
    return { address, resolved_from: 'ens', name: clean };
  } catch (err) {
    if (/OffchainLookup|0x556f1830/i.test(err.message))
      throw new ProtocolError('CCIP-read resolver is unsupported, enter the 0x address directly', { cause: err });
    throw err;
  }
}
export async function resolveSnsName(name, { rpcUrl = '', allowLocalRpc = false } = {}) {
  const [derived, url] = [deriveSnsDomainKey(name), rpcUrl || EXTERNAL_CHAINS.solana.default_rpc];
  const args = [derived.key, { encoding: 'base64', commitment: 'confirmed' }];
  const info = await jsonRpc(url, 'getAccountInfo', args, 15000, { allowLocalRpc });
  const val = info?.value;
  if (!val?.data?.[0]) throw new ProtocolError(`SNS domain "${derived.domain}" was not found on solana`);
  if (val.owner !== derived.program) throw new ProtocolError(`SNS account for "${derived.domain}" has unexpected program owner`);
  const raw = Buffer.from(val.data[0], 'base64');
  if (raw.length < 96) throw new ProtocolError(`SNS account data for "${derived.domain}" is truncated`);
  const parentActual = b58Encode(raw.subarray(0, 32));
  if (parentActual !== derived.parent) throw new ProtocolError(`SNS account parent mismatch for "${derived.domain}"`);
  const ownerBytes = raw.subarray(32, 64);
  const owner = b58Encode(ownerBytes);
  if (!owner || /^1{32}$/.test(owner)) throw new ProtocolError('SNS domain has no owner address');
  if (!isOnEd25519Curve(ownerBytes)) throw new ProtocolError('SNS domain is tokenized or owned by a program PDA');
  return { address: owner, resolved_from: 'sns', name: derived.domain, domain_key: derived.key };
}
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
function wallet(ch, address, secret, rpc_url = ch.default_rpc) {
  return { chain: ch.id, address, rpc_url, secret };
}
function evm(ch, priv32, rpc) {
  try {
    const secret = { format: 'evm-privkey-hex', private_key_hex: '0x' + priv32.toString('hex') };
    return wallet(ch, evmAddressFromPriv(priv32), secret, rpc);
  } finally {
    priv32.fill(0);
  }
}
const sol = (ch, address, key, rpc) =>
  wallet(ch, address, { format: 'solana-keypair-b64', keypair_b64: key.toString('base64') }, rpc);
const oct = (ch, { address, private_key, public_key }, rpc) =>
  wallet(ch, address, { format: 'octra-ed25519', private_key, public_key }, rpc);
export function generateExternalWallet(chainName) {
  const ch = normalizeChain(chainName);
  if (ch.family === 'octra') return oct(ch, generateWallet());
  if (ch.family === 'solana') {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' }),
      priv32 = pkcs8.subarray(-32);
    let keypair64;
    try {
      keypair64 = Buffer.concat([priv32, pub]);
      return sol(ch, b58Encode(pub), keypair64);
    } finally {
      pkcs8.fill(0);
      priv32.fill(0);
      keypair64?.fill(0);
    }
  }
  if (ch.family === 'evm') {
    for (;;) {
      const priv32 = crypto.randomBytes(32);
      const d = BigInt('0x' + priv32.toString('hex'));
      if (d >= 1n && d < SECP_N) return evm(ch, priv32);
      priv32.fill(0);
    }
  }
  throw new ValidationError(ch.id + ' is watch-only. import a watch address via "wallet add"');
}
export function importExternalWallet({ chain, secretInput, rpcUrl = '' }) {
  const ch = normalizeChain(chain),
    rpc = rpcUrl || ch.default_rpc;
  if (ch.family === 'evm') return evm(ch, parsePrivHex32(secretInput), rpc);
  if (ch.family === 'solana') {
    const parsed = parseSolanaSecret(secretInput);
    try {
      return sol(ch, parsed.address, parsed.keypair64, rpc);
    } finally {
      parsed.seed32.fill(0);
      parsed.keypair64.fill(0);
    }
  }
  if (ch.family === 'octra') {
    const raw = String(secretInput ?? '').trim();
    return oct(ch, normalizeWallet(raw.startsWith('{') ? parseKey(raw) : { private_key: raw }), rpc);
  }
  throw new ValidationError('private key import supports EVM, Solana and Octra networks');
}
export function deriveLegacyWalletAddress(chain, secretValue) {
  const raw = String(secretValue ?? '').trim();
  if (!raw) return '';
  const { family } = normalizeChain(chain);
  if (family === 'btc') return '';
  let secretInput = raw;
  if (raw.startsWith('{') && family !== 'octra') {
    const key = parseKey(raw);
    secretInput = (family === 'evm' ? key.private_key_hex : key.keypair_b64) || key.private_key || '';
  }
  return importExternalWallet({ chain, secretInput }).address;
}
export { EXTERNAL_CHAINS, normalizeChain, assertSafeOutboundRpcUrl, executeReadOnlyChainCall } from './wallets-rpc.js';
export * from './wallets-read.js';
export { prepareChainTxProposal, signAndBroadcastChainTx, signExternalMessage } from './wallets-tx.js';
