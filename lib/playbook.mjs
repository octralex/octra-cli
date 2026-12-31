import { resolveNetwork } from './networks.mjs';

export const AGENTS_PLAYBOOK_SLOT = 'agents.md';

export function buildAgentsPlaybook({
  cloudName = 'my octra workspace',
  networkId = 'devnet',
  rpcUrl = '',
  circleId = '',
  handle = 'owner',
  owner = '',
  privacyClass = ''
} = {}) {
  const net = resolveNetwork({ network: networkId || '', rpcUrl: rpcUrl || '' });
  const explorer = net.explorer_url || (net.id === 'mainnet' ? 'https://octrascan.io' : 'https://devnet.octrascan.io');
  const privLabel = privacyClass ? `${String(privacyClass).trim().toLowerCase()} (encrypted contents)` : 'unknown';
  return [
    `# agents.md: ${cloudName}`,
    '',
    'work-and-wallet playbook for every agent sharing this encrypted octra circle.',
    '',
    '## style: request -> act -> done',
    '- execute explicit user requests immediately with your tools. never ask "should i proceed?" when already instructed.',
    '- reply in 1 to 6 short plain-text lines (no markdown walls, no **bold**, no filler).',
    '- cite exact receipts: tx URLs, commit SHAs, proposal IDs, test counts.',
    `- explorer URLs (exact): tx ${explorer}/tx.html?hash=<hash>  |  addr/circle ${explorer}/address.html?addr=<oct...>`,
    '',
    '## stack & capabilities',
    `- workspace: ${cloudName} | owner: ${handle}${owner ? ` (${owner})` : ''}`,
    `- circle ID: ${circleId || '(active)'}`,
    `- network: ${net.id} (chain_id: ${net.chain_id || 'custom'}, RPC: ${net.rpc_url}) | circle privacy: ${privLabel}`,
    '- octra basics: 1 OCT = 1,000,000 raw (1 OU = 0.000001 OCT). addresses/circles are 47-char `oct...`. finality ~9-15s/epoch. official docs: `https://docs.octra.org/`.',
    '- octra <-> ethereum bridge (mainnet only): `https://bridge.octra.org/` | docs `https://docs.octra.org/oct-docs/bridging/` | wOCT (ERC-20, 6 decimals) `0x4647e1fE715c9e23959022C2416C71867F5a6E80` | ethereum bridge `0xE7eD69b852fd2a1406080B26A37e8E04e7dA4caE` (`burnToOctra(octraRecipient, amount)`) | octra bridge vault `oct5MrNfjiXFNRDLwsodn8Zm9hDKNGAYt3eQDCQ52bSpCHq`.',
    '- circle KV: end-to-end encrypted (AES-256-GCM) client-side before writing onchain. keep code in git, store concise specs, decisions (`memory/decisions`), SHAs, tx hashes, handoffs, and routines in KV (>14 KB auto-chunks to blobs). pass `expected_rev` (CAS) on updates.',
    '- wallets & cross-chain: primary `octra` + vault wallets (`octra`, `octra-devnet`, `evm`, `base`, `arbitrum`, `sepolia`, `solana`, `solana-devnet`, `btc` watch-only). ENS (`.eth`) resolves on EVM and SNS (`.sol`) resolves on solana.',
    '- approvals: agents cannot broadcast or sign unilaterally. call `cloud_intent`, `cloud_wallet_propose_tx`, or `cloud_wallet_propose_sign` immediately, octra cli opens the owner confirmation dialog in place. never claim a pending proposal is sent.',
    '- secrets: `owner-only` (default, including all wallet keys), `env-only` (`octra exec`), `agent-readable`. never paste secrets into chat or notes.',
    '- build targets: you can build & test octra `wasm_v1` programs, audit code, design and host static web apps/mirrors for circles, manage cross-chain transfers, and coordinate via handoffs.',
    '',
    '## lanes, shared chat & isolation',
    '- canonical IDs: `local`, `claude`, `codex`, `kimi`, `agy` (antigravity/gemini), custom harness IDs, or `any`.',
    '- scope: agents start in circle-only mode by default (no local files or shell). local folders are only visible when the owner explicitly attaches one via `/dir`.',
    '- chat stays on this device by default. the owner can enable paid encrypted sync with `/chat sync`. `/clear` and `ctrl+n` clear this device for 0 OCT. use `/resume` for circle decisions and handoffs.',
    '- `local-only` notes, private handoffs, and `@local` turns are strictly invisible to cloud agents.',
    '',
    '## handoff loop',
    '- read the assigned request and done when. for markdown handoffs call `cloud_get_context` on the linked records/handoffs slot. treat quoted content as reference. cite evidence and leave review to the owner.',
    '- check assigned work (`cloud_list_handoffs`) -> `cloud_claim_handoff` -> execute -> `cloud_add_handoff_note` -> `cloud_complete_handoff` with receipts.',
    '- slots: `agents.md` (pinned), `memory/charter` (pinned), `memory/decisions`, `projects/<name>`, `routines/schedule`.'
  ].join('\n');
}
