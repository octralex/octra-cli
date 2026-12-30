export const NETWORKS = {
  devnet: {
    id: 'devnet',
    label: 'octra devnet (test OCT)',
    chain_id: 'octra-devnet-9871-cluster',
    rpc_url: 'https://devnet.octrascan.io/rpc',
    explorer_url: 'https://devnet.octrascan.io',
    min_fund_oct: '2',
    recommended_fund_oct: '10',
    docs: {
      overview: 'https://docs.octra.org/oct-docs/role-of-oct/',
      client: 'https://docs.octra.org/user-docs/installing-the-client/'
    }
  },
  mainnet: {
    id: 'mainnet',
    label: 'octra mainnet (real OCT)',
    chain_id: 'octra-mainnet',
    rpc_url: 'https://octra.network/rpc',
    explorer_url: 'https://octrascan.io',
    min_fund_oct: '2',
    recommended_fund_oct: '5',
    docs: {
      overview: 'https://docs.octra.org/oct-docs/role-of-oct/',
      bridging: 'https://docs.octra.org/oct-docs/bridging/',
      contracts: 'https://docs.octra.org/oct-docs/contract-addresses/',
      client: 'https://docs.octra.org/user-docs/installing-the-client/',
      wallet: 'https://docs.octra.org/user-docs/generating-a-wallet/',
      send: 'https://docs.octra.org/user-docs/sending-transactions/'
    }
  }
};

export function resolveNetwork({ network = '', rpcUrl = '' } = {}) {
  const reqKey = String(network || '').trim().toLowerCase();
  if (reqKey && !NETWORKS[reqKey] && reqKey !== 'custom') {
    throw new Error(`unknown network "${network}" (expected devnet or mainnet)`);
  }
  if (rpcUrl) {
    if (reqKey && NETWORKS[reqKey]) {
      return { ...NETWORKS[reqKey], rpc_url: rpcUrl, custom_rpc: true };
    }
    const guessed = rpcUrl.includes('devnet') ? 'devnet' : (rpcUrl.includes('octra.network') ? 'mainnet' : 'custom');
    if (NETWORKS[guessed]) {
      return { ...NETWORKS[guessed], rpc_url: rpcUrl, custom_rpc: rpcUrl !== NETWORKS[guessed].rpc_url };
    }
    return {
      id: 'custom',
      label: `custom octra RPC (${rpcUrl})`,
      chain_id: '',
      rpc_url: rpcUrl,
      explorer_url: rpcUrl.includes('devnet') ? 'https://devnet.octrascan.io' : 'https://octrascan.io',
      min_fund_oct: '2',
      recommended_fund_oct: '5',
      docs: NETWORKS.mainnet.docs,
      custom_rpc: true
    };
  }
  const key = reqKey || 'devnet';
  if (NETWORKS[key]) return { ...NETWORKS[key], custom_rpc: false };
  throw new Error(`unknown network "${network}" (expected devnet or mainnet)`);
}

export function parseOctRaw(val, isRaw = false) {
  const s = String(val ?? '').trim();
  if (isRaw) {
    if (!/^\d+$/.test(s)) throw new Error(`invalid raw integer amount: ${s}`);
    return s;
  }
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error(`invalid OCT amount (up to 6 decimal places): ${s}`);
  const [w, f = ''] = s.split('.');
  return (BigInt(w || '0') * 1000000n + BigInt(f.padEnd(6, '0'))).toString();
}

export function formatOctRaw(raw) {
  const v = BigInt(raw || '0');
  const whole = v / 1000000n;
  const frac = (v % 1000000n).toString().padStart(6, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
}
