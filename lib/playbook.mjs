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
  const privLabel = privacyClass ? String(privacyClass).trim().toLowerCase() : 'unknown';
  return [
    `# AGENTS.md: ${cloudName}`,
    '',
    'Shared operational playbook for all agents (`claude code`, `codex`, `kimi`, `antigravity` / `gemini`) working inside this encrypted Octra Circle.',
    '',
    '## 1. Workspace & Network',
    `- Workspace: ${cloudName} (owner handle: ${handle}${owner ? `, address: ${owner}` : ''})`,
    `- Circle ID: ${circleId || '(active circle)'}`,
    `- Network: ${net.id} (chain_id: ${net.chain_id || 'custom'}, rpc: ${net.rpc_url})`,
    `- Circle privacy: ${privLabel} (all notes, handoffs, and vault records are E2E3 AES-256-GCM encrypted client-side with HMAC-blinded names; scoped circles are hidden and owner-only via signed octra_circleViewAuth)`,
    '- Verified Octrascan explorer links (use these exact URLs, never guess):',
    `  - Transaction: ${explorer}/tx.html?hash=<tx_hash>`,
    `  - Address or Circle: ${explorer}/address.html?addr=<oct...>`,
    '  - Mainnet explorer: https://octrascan.io  |  Devnet explorer: https://devnet.octrascan.io',
    '',
    '## 2. Octra & Circle Fundamentals',
    '- Units: 1 OCT = 1,000,000 raw units (1 OU = 0.000001 OCT). Addresses and Circle IDs start with `oct` and are 47 characters long.',
    '- Finality: Circle writes are onchain wasm_v1 transactions confirmed on epoch boundaries (~9 to 15s) with execution receipts.',
    '- KV hygiene: keep code, diffs, and bulk files in git; store concise structured state, commit SHAs, tx hashes, and handoffs in Circle KV. Large notes (>14 KB) auto-chunk into SHA-256 verified blobs.',
    '- Resource Compute: metered offchain-verifiable compute graphs (`octra_circleComputeSubmit` / `octra_circleComputeStatus`, verified locally against validator quorum certificates; currently live on devnet) are proposed via `cloud_circle_propose_compute` or `octra compute`.',
    '',
    '## 3. Agent Lanes & Addressing',
    '- Always use canonical lane IDs in `agent`, `from_agent`, and `to_agent`:',
    '  - `local` (configured model endpoint, which receives prompts and attached context. Choose an on-device runtime for local inference.)',
    '  - `claude` (Claude Code)',
    '  - `codex` (Codex)',
    '  - `kimi` (Kimi)',
    '  - `agy` (Antigravity / Gemini: always route "gemini" or "antigravity" handoffs to `agy`)',
    '  - `any` (unassigned handoff any lane may claim)',
    '- Notes tagged `local-only` and private handoffs are hidden from cloud agents and visible only to the owner and `@local`.',
    '',
    '## 4. Shared Memory Layout & Operating Discipline',
    '- `agents.md` (pinned): this shared playbook. Keep it accurate as the workspace evolves.',
    '- `memory/charter` (pinned): high-level project rules and goals.',
    '- `memory/decisions`: chronological decision log (record durable choices, not chat chatter).',
    '- `projects/<name>`: active project state, specs, and verified status.',
    '- Concurrency: pass `expected_rev` (CAS) when updating an existing slot so parallel agents never overwrite each other.',
    '- Verify before claiming: re-read fresh onchain/file state before reporting, cite concrete receipts (tx hashes, commit SHAs, test counts), and keep implementation separate from independent review and owner sign-off.',
    '',
    '## 5. Handoff Format & Lifecycle',
    '- States: `open` -> `claimed` (default 300-epoch lease) -> progress checkpoints (`cloud_add_handoff_note`) -> `done`, `release`, or `cancelled`.',
    '- Creating a handoff: keep it self-contained with canonical `from_agent` and `to_agent`, short imperative `title`, concrete `summary`, ordered `next_steps`, clear acceptance criteria, linked `ctx_slot`, and `refs` (file paths, commit SHAs, tx hashes).',
    '- Executing a handoff: claim it, verify the starting state, perform the requested work, record concise checkpoints, and complete it with verified results and refs.',
    '',
    '## 6. Wallets, Secrets & In-Chat Approvals',
    '- The built-in primary Octra wallet is named `octra`. Additional wallets in the Secrets Vault support `octra`, `octra-devnet`, `evm`, `base`, `arbitrum`, `sepolia`, `solana`, `solana-devnet`, and `btc` (watch-only).',
    '- Secret policies: `owner-only` (default, including all wallet private keys; never accessible to agents), `env-only` (`octra exec`), and `agent-readable`. Never put secrets, passwords, or private keys into chat prompts, contexts, or handoffs.',
    '- Approvals happen right in the terminal: agents cannot execute transfers, external Circle calls, signatures, or compute quotes unilaterally. Call `cloud_intent`, `cloud_wallet_propose_tx`, `cloud_wallet_propose_sign`, or `cloud_circle_propose_compute` right away. As soon as your turn completes, octra cli opens the owner confirmation dialog in place.',
    '- Never claim a queued proposal has already been sent, and always distinguish balance checks from RPC simulations.',
    '',
    '## 7. Terminal Chat Style & Execution',
    '- Execute explicit user instructions directly with your tools instead of asking "should I proceed?" when the user already told you what to do.',
    '- Replies render in a plain-text terminal chat feed (no Markdown renderer). Keep replies crisp and scannable: short lines, simple `-` bullets, bare clickable URLs, and avoid raw `**bold**` or heavy fenced blocks.',
    `- Whenever a write returns a \`tx_hash\`, include the exact explorer URL \`${explorer}/tx.html?hash=<tx_hash>\`.`
  ].join('\n');
}
