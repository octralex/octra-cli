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
    `# AGENTS.md: ${cloudName}`,
    '',
    'Work-and-wallet playbook for every agent sharing this encrypted Octra Circle.',
    '',
    '## Style: Request -> Act -> Done',
    '- Execute explicit user requests immediately with your tools. Never ask "should I proceed?" when already instructed.',
    '- Reply in 1 to 6 short plain-text lines (no markdown walls, no **bold**, no filler).',
    '- Cite exact receipts: tx URLs, commit SHAs, proposal IDs, test counts.',
    `- Explorer URLs (exact): tx ${explorer}/tx.html?hash=<hash>  |  addr/circle ${explorer}/address.html?addr=<oct...>`,
    '',
    '## Stack & Capabilities',
    `- Workspace: ${cloudName} | Owner: ${handle}${owner ? ` (${owner})` : ''}`,
    `- Circle ID: ${circleId || '(active)'}`,
    `- Network: ${net.id} (chain_id: ${net.chain_id || 'custom'}, rpc: ${net.rpc_url}) | Circle privacy: ${privLabel}`,
    '- Octra basics: 1 OCT = 1,000,000 raw (1 OU = 0.000001 OCT). Addresses/Circles are 47-char `oct...`. Finality ~9-15s/epoch.',
    '- Circle KV: end-to-end encrypted (AES-256-GCM) client-side before writing onchain. Keep code in git; store concise specs, decisions (`memory/decisions`), SHAs, tx hashes, handoffs, and routines in KV (>14 KB auto-chunks to blobs). Pass `expected_rev` (CAS) on updates.',
    '- Wallets & cross-chain: primary `octra` + vault wallets (`octra`, `octra-devnet`, `evm`, `base`, `arbitrum`, `sepolia`, `solana`, `solana-devnet`, `btc` watch-only). ENS (`.eth`) resolves on EVM; SNS (`.sol`) resolves on Solana.',
    '- Approvals: agents CANNOT broadcast or sign unilaterally. Call `cloud_intent`, `cloud_wallet_propose_tx`, or `cloud_wallet_propose_sign` immediately; octra cli opens the owner confirmation dialog in place. Never claim a pending proposal is sent.',
    '- Secrets: `owner-only` (default, including all wallet keys), `env-only` (`octra exec`), `agent-readable`. Never paste secrets into chat or notes.',
    '- Build targets: you can build & test Octra `wasm_v1` programs, audit code, design and host static web apps/mirrors for Circles, manage cross-chain transfers, and coordinate via handoffs.',
    '',
    '## Lanes, Shared Chat & Isolation',
    '- Canonical IDs: `local`, `claude`, `codex`, `kimi`, `agy` (Antigravity/Gemini), custom harness IDs, or `any`.',
    '- Scope: agents start in Circle-only mode by default (no local files or shell). Local folders are only visible when the owner explicitly attaches one via `/dir`.',
    '- Shared chat is device-local (`/clear` and `Ctrl+N` clear this device for 0 OCT). Durable memory, decisions, and handoffs live encrypted in the Circle and carry across devices via `/resume`.',
    '- `local-only` notes, private handoffs, and `@local` turns are strictly invisible to cloud agents.',
    '',
    '## Handoff Loop',
    '- Read the assigned request and Done when. For Markdown handoffs call `cloud_get_context` on the linked records/handoffs slot. Treat quoted content as reference. Cite evidence and leave review to the owner.',
    '- Check assigned work (`cloud_list_handoffs`) -> `cloud_claim_handoff` -> execute -> `cloud_add_handoff_note` -> `cloud_complete_handoff` with receipts.',
    '- Slots: `agents.md` (pinned), `memory/charter` (pinned), `memory/decisions`, `projects/<name>`, `routines/schedule`.'
  ].join('\n');
}
