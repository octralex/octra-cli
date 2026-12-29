# octra-cli

Zero-dependency Octra CLI, JavaScript SDK, built-in wallet and intent engine, and encrypted onchain agent workspace (`devnet` and `mainnet`).

Run `npx octra-cli@latest` from any laptop to generate (or import) an Ed25519 Octra wallet, deploy a private E2E3-encrypted Octra Circle for shared memory, cross-agent handoffs, policy-gated secrets, and promptable ETH/Base/Arbitrum/Solana/Octra wallets, and connect `claude code`, `codex`, `kimi`, and `antigravity` via 21 secret-free MCP tools.

## Install & Autonomous Onboarding

```bash
npx octra-cli@latest
```

Or install globally (exposes `octra` and `octra-cli`):

```bash
npm install -g octra-cli
octra
```

Or use as a zero-dependency JavaScript SDK:

```js
import { Rpc, Signer, AgentCloudClient, generateWallet, parseIntent, NETWORKS } from 'octra-cli';

const rpc = new Rpc(NETWORKS.devnet.rpc_url);
const status = await rpc.call('octra_status', []);
```

On first run, `octra` walks through the full autonomous setup:

1. Explains the built-in wallet, natural-language intent engine, onchain Circle workspace, and exact E2E3 privacy guarantees.
2. Lets you **Create a new Octra workspace** (`--devnet` or `--mainnet`) or **Join an existing Circle** with `Circle ID + password`.
3. Generates a fresh Ed25519 Octra wallet (or imports an existing wallet JSON), shows exact funding instructions, and auto-polls onchain balance until funding confirms. This becomes your built-in primary `octra` wallet; funds stay 100% yours and withdrawable anytime via `octra withdraw`.
4. Deploys the `#![no_std]` Rust `wasm_v1` Circle (`dist/agent-cloud.wasm`), initializes `E2E3` encryption, wraps workspace keys (`PW1:` + `W1:`), registers your `V2:` password-encrypted signing vault, and seeds starter memory slots (`memory/charter`, `memory/decisions`).
5. Scans `claude code`, `codex`, `kimi`, and `antigravity`, wires 21 secret-free MCP tools (`octra`, including `cloud_intent`) and Kimi skill integrations, unlocks the local `0600` RAM session daemon, and opens the prompt-first terminal TUI.

## Security & Privacy Guarantees

- **Strict onchain privacy:** The `wasm_v1` contract is allowlist-gated and rejects plaintext or stale-epoch writes (`err 133`/`134`) as well as unauthorized callers (`err 103`/`104`).
- **Hidden metadata:** Context slot names, secret names, titles, agent names, and stored external wallet addresses are HMAC-blinded (`slot_tag` / `sec_tag`) and wrapped inside `E2E3:<key_epoch>:` AES-256-GCM AAD ciphertexts.
- **Dedicated Secrets Vault & HKDF subkey:** Secret values and external wallet private keys are encrypted under a separate HKDF-derived subkey (`secret_key`) and never returned in list queries.
- **Approval-gated intents & signing:** Every OCT transfer, Circle write (`circle_call`), EVM transfer/contract call, Solana transfer, or message signature proposed by an agent is dry-run simulated first and queued for explicit owner approval in the TUI (or `octra wallet approve <id>`).
- **Daemon-enforced agent secret policies:**
  - `owner-only` (default, mandatory for `wallet` kind): owner-only, strictly refused to MCP/agent calls.
  - `env-only`: injected into subprocess environment in RAM via `octra exec --secret <name> -- <cmd...>` without writing `.env` files or exposing plaintext to LLMs.
  - `agent-readable`: explicit opt-in for non-sensitive dev tokens.
- **Zero secrets in agent configs:** Connected `claude`, `codex`, `kimi`, and `agy` configs contain no passwords or private keys. Unlocked keys stay strictly in RAM behind `~/.octra/session.sock` (`0600`) with idle auto-lock TTL. Running `octra lock` immediately blocks agent access.
- **Roaming & revocation:** Unlock from any machine with `Circle ID + password` (`V2:` 600k-iter PBKDF2-SHA256 vault + `PW1:` epoch wraps). Rotate passwords with `octra passwd` and revoke members cryptographically with `octra rotate-key --revoke <oct...>`.
- **Observable onchain metadata:** Your Octra address, tx epochs, ciphertext sizes, and record counts remain visible on the public ledger. Use a strong unique password and keep only small operating OCT balances in this wallet.

## Everyday Terminal Commands

```bash
# Open full-screen arrow-key terminal TUI (or run first-time onboarding; --repl for classic line REPL)
octra

# Natural-language intents (built-in octra wallet, Circle calls, cross-chain sends, handoffs, memory)
octra do "send 2 oct to <oct...|wallet|handle>"
octra do "send 0.01 eth on base to 0x..."
octra do "call circle <oct...> <method> [json_params]"
octra do "handoff to codex: implement parser"
octra do "remember projects/app: deployed v0.3.4"
octra do "check balances"

# Direct Circle queries & calls
octra circle info <circle_id>
octra circle view <circle_id> get_meta
octra circle call <circle_id> <method> --params '[...]'

# Check or connect claude code, codex, kimi, and antigravity subscriptions
octra subs
octra connect all

# Unlock or lock local 0600 RAM daemon for MCP/agent tools
octra unlock --ttl 1800
octra lock

# Shared memory contexts (CAS-protected, auto-chunked blobs for large docs)
octra ctx ls
octra ctx put projects/app --title "App Architecture" --pin --body "..."
octra ctx get projects/app

# Cross-agent handoffs with epoch leases and checkpoints
octra handoff ls --status open
octra handoff new --from claude --to codex --priority high --ctx projects/app --title "Implement parser"
octra handoff claim 1 --agent codex
octra handoff note 1 --agent codex --body "Tests passing"
octra handoff done 1 --agent codex --summary "Merged fix"

# Encrypted Secrets Vault & RAM env injection
octra secret set ops/api-key --policy owner-only
octra secret set env/dev --kind env --policy env-only --file .env.local
octra secret ls
octra exec --secret env/dev -- npm run dev

# Built-in Octra wallet + Multi-chain Wallets (evm, base, arbitrum, sepolia, solana, solana-devnet, octra, btc)
octra wallet ls
octra wallet balance octra
octra wallet new ops/eth --chain base
octra wallet import ops/sol --chain solana
octra wallet add treasury/eth --chain evm --address 0x...
octra wallet tokens ops/sol
octra wallet send ops/eth --to 0x... --amount 0.01
octra wallet sign octra --message "Verify ownership"
octra wallet proposals
octra wallet approve 1
octra chain call --chain base --method eth_blockNumber --params '[]'

# Launch any connected agent with decrypted contexts, handoffs, and 21 MCP tools
octra run claude --handoff 2
octra run codex --handoff 2
octra run antigravity --ctx memory/charter
octra run kimi --handoff 2

# Operating wallet & Circle maintenance
octra balance
octra withdraw <self_custody_oct_addr> --amount 10
octra upgrade
octra rollover
```

## Networks

- Devnet: `--devnet` (`https://devnet.octrascan.io/rpc`, chain `octra-devnet-9871-cluster`)
- Mainnet: `--mainnet` (`https://octra.network/rpc`, chain `octra-mainnet`)
- Custom RPC: `--rpc <url>`

- **Linked-circle rollover continuity:** `octra rollover` paginates the full member roster, migrates all members/vaults/wraps, active non-archived contexts, active secrets/wallets, and open/claimed handoffs with checkpoints onto the new child shard, verifies child membership parity and owner vault decryption before sealing the parent, and keeps completed/archived history sealed on the parent shard.

## Building & Testing

Release builds require Rust `wasm32-unknown-unknown` and Binaryen `wasm-opt` (`brew install binaryen` or `apt install binaryen`). Set `ALLOW_UNOPT=1` only for unoptimized local development builds.

```bash
./program/build.sh
npm test
```

## License

MIT
