# octra-cli

Zero-dependency Octra CLI, JavaScript SDK, and private password-protected onchain agent workspace (`devnet` and `mainnet`).

Run `npx octra-cli` from any laptop to bootstrap a dedicated encrypted Octra Circle that persists shared agent memory (contexts), cross-agent handoffs with epoch leases, policy-gated secrets, and ETH/Solana/Octra wallet vaults across `claude`, `codex`, `kimi`, and `agy`, or install `octra-cli` as a zero-dependency ESM SDK.

## Live Devnet Deployment

- Network: `octra-devnet-9871-cluster` (`https://devnet.octrascan.io/rpc`)
- Circle ID: `octA5LAwzKmEFA4PBDUfe2AWuTsttudY3syYUGpn2FDLU23`
- Program: `octracloud-wasm/1.2` (`dist/agent-cloud.wasm`, `22,106` bytes `#![no_std]` Rust with 0 crates, `wasm-opt -Oz`, SHA-256 `9da5b97fc23c7481a2eba0278efa1c3f0a3193ec898f6ab9c05c45aa4c975618`)
- Public receipt: `deployment.devnet.json`

## Install & Autonomous Onboarding

```bash
npx octra-cli@latest
```

Or install globally (exposes `octra`, `octra-cli`, and `octracloud`):

```bash
npm install -g octra-cli
octra
```

Or use as a zero-dependency JavaScript SDK:

```js
import { Rpc, Signer, AgentCloudClient, generateWallet, NETWORKS } from 'octra-cli';

const rpc = new Rpc(NETWORKS.devnet.rpc_url);
const status = await rpc.call('octra_status', []);
```

On first run, `octra` walks through the full autonomous setup:

1. Explains the onchain workflow and exact privacy guarantees (what is encrypted vs. what remains observable onchain).
2. Lets you **Create a new private cloud** (`--devnet` or `--mainnet`) or **Join an existing Circle** with `Circle ID + password`.
3. Generates a fresh Ed25519 Octra wallet (or imports an existing wallet JSON), displays exact funding instructions (including official Octra mainnet bridging and client docs), and auto-polls onchain balance until funding confirms. Unused OCT stays 100% yours and can be withdrawn anytime via `octracloud withdraw`.
4. Deploys `octracloud-wasm/1.2`, initializes `E2E3` encryption, wraps workspace keys (`PW1:` + `W1:`), registers your `V2:` password-encrypted signing vault, and seeds starter memory slots (`memory/charter`, `memory/decisions`).
5. Scans `claude`, `codex`, `kimi`, and `agy`, runs native login flows if needed, wires secret-free MCP (`octracloud`, 21 tools including natural-language `cloud_intent`) and Kimi skill integrations, unlocks the local `0600` RAM session daemon, and opens the full-screen arrow-key terminal TUI with your generated primary `octra` wallet ready for transfers, Circle calls, handoffs, and cross-chain ops.

## Security & Privacy Guarantees

- **Strict onchain privacy:** The `wasm_v1` contract is allowlist-gated and rejects plaintext or stale-epoch writes (`err 133`/`134`) as well as unauthorized callers (`err 103`/`104`).
- **Hidden metadata:** Context slot names, secret names, titles, agent names, and stored external wallet addresses are HMAC-blinded (`slot_tag` / `sec_tag`) and wrapped inside `E2E3:<key_epoch>:` AES-256-GCM AAD ciphertexts.
- **Dedicated Secrets Vault & HKDF subkey:** Secret values and external wallet private keys are encrypted under a separate HKDF-derived subkey (`secret_key`) and never returned in list queries (`get_secrets`).
- **Daemon-enforced agent secret policies:**
  - `owner-only` (default, mandatory for `wallet` kind): CLI-only, strictly refused to MCP/agent calls.
  - `env-only`: injected into subprocess environment in RAM via `octracloud exec --secret <name> -- <cmd...>` without writing `.env` files or exposing plaintext to LLMs.
  - `agent-readable`: explicit opt-in for non-sensitive dev tokens.
- **Zero secrets in agent configs:** Connected `claude`, `codex`, `kimi`, and `agy` configs contain no passwords or private keys. Unlocked keys stay strictly in RAM behind `~/.octra-cloud/session.sock` (`0600`) with idle auto-lock TTL. Running `octracloud lock` immediately blocks agent access.
- **Roaming & revocation:** Unlock from any machine with `Circle ID + password` (`V2:` 600k-iter PBKDF2-SHA256 vault + `PW1:` epoch wraps). Rotate passwords with `octracloud passwd` and revoke members cryptographically with `octracloud rotate-key --revoke <oct...>`.
- **Observable onchain metadata:** Your Octra address, tx epochs, ciphertext sizes, and record counts remain visible on the public ledger. Chain history is immutable, so use a strong unique password and keep only small operating OCT balances in your cloud wallet.

## Everyday Terminal Commands

```bash
# Natural-language intents (primary Octra wallet, Circle calls, cross-chain transfers, handoffs, memory)
octra do "send 2 oct to oct..."
octra do "send 0.01 eth on base to 0x..."
octra do "call circle oct... get_meta"
octra do "handoff to codex: implement parser"
octra do "remember projects/app: deployed v0.3.3"
octra do "check balances"

# Open full-screen arrow-key terminal TUI (or run setup wizard on first launch; --repl for classic line REPL)
octra

# Check or connect claude, codex, kimi, and agy subscriptions
octracloud subs
octracloud connect all

# Unlock local 0600 RAM daemon so agents can use MCP tools seamlessly
octracloud unlock --ttl 1800
octracloud lock

# Shared memory contexts (CAS-protected, auto-chunked blobs for large docs)
octracloud ctx ls
octracloud ctx put projects/app --title "App Architecture" --pin --body "..."
octracloud ctx get projects/app

# Cross-agent handoffs with epoch leases and checkpoints
octracloud handoff ls --status open
octracloud handoff new --from claude --to codex --priority high --ctx projects/app --title "Implement parser"
octracloud handoff claim 1 --agent codex
octracloud handoff note 1 --agent codex --body "Tests passing"
octracloud handoff done 1 --agent codex --summary "Merged fix"

# Encrypted Secrets Vault & RAM env injection
octracloud secret set ops/api-key --policy owner-only
octracloud secret set env/dev --kind env --policy env-only --file .env.local
octracloud secret ls
octracloud exec --secret env/dev -- npm run dev

# Encrypted External Chain Wallets & Cross-Chain Calls (evm, base, arbitrum, sepolia, solana, solana-devnet, octra, btc)
octracloud wallet new ops/eth --chain base
octracloud wallet import ops/sol --chain solana
octracloud wallet add treasury/eth --chain evm --address 0x...
octracloud wallet ls
octracloud wallet balance ops/eth
octracloud wallet tokens ops/sol
octracloud wallet send ops/eth --to 0x... --amount 0.01
octracloud wallet sign ops/eth --message "Verify ownership"
octracloud wallet proposals
octracloud wallet approve 1
octracloud chain call --chain base --method eth_blockNumber --params '[]'

# Launch any connected agent with decrypted contexts and handoffs injected
octracloud run claude --handoff 2
octracloud run codex --handoff 2
octracloud run agy --ctx memory/charter
octracloud run kimi --handoff 2

# Operating wallet management & Circle maintenance
octracloud balance
octracloud withdraw <self_custody_oct_addr> --amount 10
octracloud upgrade
octracloud rollover
```

## Networks

- Devnet: `--devnet` (`https://devnet.octrascan.io/rpc`, chain `octra-devnet-9871-cluster`)
- Mainnet: `--mainnet` (`https://octra.network/rpc`, chain `octra-mainnet`)
- Custom RPC: `--rpc <url>`

- **Linked-circle rollover continuity:** `octracloud rollover` paginates the full member roster, migrates all members/vaults/wraps, active non-archived contexts, active secrets/wallets, and open/claimed handoffs with checkpoints onto the new child shard, verifies child membership parity and owner vault decryption before sealing the parent, and keeps completed/archived history sealed on the parent shard.

## Building & Testing

Release builds require Rust `wasm32-unknown-unknown` and Binaryen `wasm-opt` (`brew install binaryen` or `apt install binaryen`). Set `ALLOW_UNOPT=1` only for unoptimized local development builds.

```bash
./program/build.sh
npm test
```

## License

MIT
