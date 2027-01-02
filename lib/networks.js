import { ValidationError } from './errors.js';
const DOCS = 'https://docs.octra.org';
const [OVERVIEW, CLIENT] = [`${DOCS}/oct-docs/role-of-oct/`, `${DOCS}/user-docs/installing-the-client/`];
const MAIN_DOCS = {
  overview: OVERVIEW,
  bridge: 'https://bridge.octra.org/',
  bridging: `${DOCS}/oct-docs/bridging/`,
  contracts: `${DOCS}/oct-docs/contract-addresses/`,
  client: CLIENT,
  wallet: `${DOCS}/user-docs/generating-a-wallet/`,
  send: `${DOCS}/user-docs/sending-transactions/`
};
const net = (id, label, chain_id, rpc_url, explorer_url, recommended_fund_oct, docs) => {
  const base = { id, label, chain_id, rpc_url, explorer_url };
  return { ...base, min_fund_oct: '2', recommended_fund_oct, docs };
};
const [DEV_NET, MAIN_NET] = ['https://devnet.octrascan.io', 'https://octrascan.io'];
const DEV_DOCS = { overview: OVERVIEW, client: CLIENT };
export const NETWORKS = {
  devnet: net('devnet', 'octra devnet (test OCT)', 'octra-devnet-9871-cluster', DEV_NET + '/rpc', DEV_NET, '10', DEV_DOCS),
  mainnet: net('mainnet', 'octra mainnet (real OCT)', 'octra-mainnet', 'https://octra.network/rpc', MAIN_NET, '10', MAIN_DOCS)
};
export function resolveNetwork({ network = '', rpcUrl = '' } = {}) {
  const requested = `${network || ''}`.trim().toLowerCase();
  const selected = Object.hasOwn(NETWORKS, requested) ? NETWORKS[requested] : null;
  if (requested && !selected && (requested !== 'custom' || !rpcUrl))
    throw new ValidationError(`unknown network "${network}" (expected devnet or mainnet)`);
  if (!rpcUrl) return { ...(selected || NETWORKS.mainnet), custom_rpc: false };
  if (!URL.canParse(rpcUrl)) throw new ValidationError('invalid RPC URL');
  if (selected) return { ...selected, rpc_url: rpcUrl, custom_rpc: rpcUrl !== selected.rpc_url };
  const { origin } = new URL(rpcUrl);
  const match = Object.values(NETWORKS).find(known => new URL(known.rpc_url).origin === origin);
  if (!match) return { ...net('custom', `custom octra RPC (${rpcUrl})`, '', rpcUrl, '', '10', MAIN_DOCS), custom_rpc: true };
  return { ...match, rpc_url: rpcUrl, custom_rpc: rpcUrl !== match.rpc_url };
}
export function parseOctRaw(val, isRaw = false) {
  const text = String(val ?? '').trim();
  if (isRaw) {
    if (!/^\d+$/.test(text)) throw new ValidationError(`invalid raw integer amount: ${text}`);
    return text;
  }
  if (!/^\d+(\.\d{1,6})?$/.test(text)) throw new ValidationError(`invalid OCT amount (up to 6 decimal places): ${text}`);
  const [whole, frac = ''] = text.split('.');
  return (BigInt(whole) * 1000000n + BigInt(frac.padEnd(6, '0'))).toString();
}
export function formatOctRaw(raw) {
  const v = BigInt(raw || '0');
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const frac = (abs % 1000000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${abs / 1000000n}${frac ? '.' + frac : ''}`;
}
const CHAIN_ALIASES = Object.fromEntries(
  'eth evm|ethereum evm|mainnet evm|arb arbitrum|sol solana|sol-devnet solana-devnet|bitcoin btc'
    .split('|')
    .map(e => e.split(' '))
);
const octrascan = ({ explorer_url: b }) => [`${b}/address.html?addr=`, `${b}/tx.html?hash=`, ''];
const explorer = (b, suffix = '') => [`${b}/address/`, `${b}/tx/`, suffix];
const EXPLORER_HOSTS =
  'evm etherscan.io|base basescan.org|arbitrum arbiscan.io|sepolia sepolia.etherscan.io|solana explorer.solana.com|btc mempool.space';
const EXPLORERS = {
  octra: octrascan(NETWORKS.mainnet),
  'octra-devnet': octrascan(NETWORKS.devnet),
  ...Object.fromEntries(
    EXPLORER_HOSTS.split('|')
      .map(e => e.split(' '))
      .map(([k, h]) => [k, explorer('https://' + h)])
  ),
  'solana-devnet': explorer('https://explorer.solana.com', '?cluster=devnet')
};
export function canonicalChainId(chain) {
  const key = `${chain || ''}`.trim().toLowerCase();
  const id = Object.hasOwn(CHAIN_ALIASES, key) ? CHAIN_ALIASES[key] : key;
  if (Object.hasOwn(EXPLORERS, id)) return id;
  throw new ValidationError(`unsupported chain "${chain}" (supported: ${Object.keys(EXPLORERS).join(', ')})`);
}
const explorerUrl = (idx, chain, val) => {
  const entry = EXPLORERS[canonicalChainId(chain)];
  return `${entry[idx]}${encodeURIComponent(String(val || ''))}${entry[2]}`;
};
export const explorerAddressUrl = (chain, address) => explorerUrl(0, chain, address);
export const explorerTxUrl = (chain, hash) => explorerUrl(1, chain, hash);
