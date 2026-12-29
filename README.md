# octra-agent-cloud

Minimalist, zero-dependency, private password-protected onchain agent cloud for sharing encrypted contexts and cross-agent handoffs across `claude`, `codex`, `kimi`, and `agy` from the terminal.

All state lives inside a single Octra `wasm_v1` Circle (`agent-cloud-wasm/1.0`, `19.4 KB` `#![no_std]` Rust with zero crates). Every context slot, handoff, progress checkpoint, completion receipt, profile, and cloud title is encrypted client-side before touching the chain (`E2E3:<epoch>:` AES-256-GCM with AAD), and slot names are HMAC-blinded (`slot_tag`) so no project names, file paths, or agent identifiers appear onchain.

## Live Devnet Deployment

- Network: `octra-devnet-9871-cluster` (`https://devnet.octrascan.io/rpc`)
- Circle ID: `octA5LAwzKmEFA4PBDUfe2AWuTsttudY3syYUGpn2FDLU23`
- Program: `agent-cloud-wasm/1.0` (`dist/agent-cloud.wasm`, `19,432` bytes, SHA-256 `086f045c7d93421d1b72e245ea8c6f96177b8eb297994c745269c0e3b8cb487e`)
- Full public deployment receipt: `deployment.devnet.json`

## Architecture

```
program/    #![no_std] Rust wasm_v1 contract (0 crates, 19.4 KB optimized)
dist/       Compiled and wasm-opt -Oz optimized agent-cloud.wasm
lib/
  crypto.mjs   Ed25519 wallets, V2 password vaults, PW1 & W1 ECDH wraps, E2E3 AEAD, HMAC slot tags
  rpc.mjs      Zero-dep Octra JSON-RPC client, historical + OCE1 signing, dynamic OU scaling
  client.mjs   High-level encrypted Context CRUD (CAS + chunked blobs), Handoffs, leases, rotation, rollover
  session.mjs  Local 0600 UNIX socket unlock daemon (keys stay in RAM only, idle auto-lock TTL)
  mcp.mjs      Zero-dep JSON-RPC 2.0 MCP stdio server (10 cloud_* tools)
  agents.mjs   Subscription detection, login, MCP/skill wiring, and context-injected launchers for claude/codex/kimi/agy
  tui.mjs      Zero-dep interactive terminal dashboard, masked password prompt, and REPL
cli/
  cloud.mjs    Main executable (octra-cloud)
skills/
  octra-cloud/SKILL.md   Kimi CLI skill for encrypted cloud operations
scripts/
  test-wasm.mjs               WASM contract unit tests (node:test)
  test-core.mjs               Crypto, session socket, MCP, and agent connector tests
  deploy-and-verify-devnet.mjs  Live devnet deployment & E2E verification harness
```

## Security Model

1. **Password-protected roaming unlock (`V2:` + `PW1:`):** Your owner Ed25519 keypair is encrypted onchain in a `V2:` vault (`PBKDF2-SHA256` 600,000 iterations + AES-256-GCM). Workspace keys (`enc_key_epoch || slot_key`) are wrapped per epoch in `PW1:` entries. Entering `circle_id + password` from any terminal recovers signing and full history decryption without copying wallet files.
2. **Strict onchain privacy enforcement:** The WASM contract is allowlist-gated and rejects any plaintext or stale-epoch payload (`err 133`/`134`) as well as unauthorized callers (`err 103`/`104`).
3. **Per-member ECDH P-256 envelopes & revocation:** Team members or dedicated agent wallets can hold personal `W1:` ECDH P-256 envelopes without sharing the master password. `rotate-key --revoke <addr>` atomically revokes a wallet and increments `key_epoch`, locking revoked wallets out of both future writes and decryption.
4. **Zero secrets in agent configs:** Connected MCP configs (`claude`, `codex`, `agy`) and Kimi skills contain no passwords or private keys. Running `octra-cloud unlock` keeps decrypted keys in RAM behind a `0600` local UNIX socket (`~/.octra-cloud/session.sock`) with idle auto-lock. Running `octra-cloud lock` immediately revokes agent access.
5. **Concurrency safety:** Context writes support compare-and-swap (`expected_rev`, rejecting conflicts with `err 145`), and handoffs enforce epoch-based claim leases (`err 152` blocks active lease theft until expiry or release).

## Quick Start

### 1. Connect your 4 agent subscriptions

Check installed CLIs and login status:

```bash
octra-cloud subs
```

Authenticate (if not already signed in) and wire `claude`, `codex`, `kimi`, and `agy`:

```bash
octra-cloud connect all
```

To force a subscription login flow for a specific CLI (e.g. `claude auth login`, `codex login`, `kimi login`, `agy login`):

```bash
octra-cloud connect claude --login
```

### 2. Unlock or open the interactive terminal cloud

Open the password-gated interactive terminal shell:

```bash
octra-cloud
```

Or unlock the background `0600` RAM session daemon (default 30 min idle TTL) so CLI commands and MCP tools inside `claude`, `codex`, `kimi`, and `agy` can read and write encrypted state:

```bash
octra-cloud unlock --ttl 1800
```

Lock immediately when done:

```bash
octra-cloud lock
```

### 3. Share contexts and handoffs across agents

```bash
# Push a shared encrypted context slot (CAS-protected)
octra-cloud ctx put project/plan --title "Sprint Plan" --pin --body "Focus on devnet sync"

# List and read decrypted contexts
octra-cloud ctx ls
octra-cloud ctx get project/plan

# Create a handoff from Claude to Codex linked to that context
octra-cloud handoff new --from claude --to codex --priority high \
  --ctx project/plan --title "Implement parser bounds check" \
  --summary "Add strict length checks and unit tests" \
  --next "Inspect decoder|Add fuzz test|Update context slot"

# Launch any connected agent with decrypted context + active handoff injected
octra-cloud run codex --handoff 2
octra-cloud run claude --handoff 2 --claim
octra-cloud run agy --ctx workspace/overview
octra-cloud run kimi --handoff 2
```

### 4. Roaming from another terminal or deploying your own Circle

Join an existing private cloud on a new machine using only Circle ID + password:

```bash
octra-cloud join --circle octA5LAwzKmEFA4PBDUfe2AWuTsttudY3syYUGpn2FDLU23
```

Deploy a brand-new private devnet cloud with a funded wallet:

```bash
octra-cloud wallet-new --out ~/.octra-cloud/my.wallet.json
octra-cloud deploy --wallet ~/.octra-cloud/my.wallet.json --name "My Private Agent Cloud" --handle owner
```

Rotate password or revoke a member:

```bash
octra-cloud passwd
octra-cloud rotate-key --revoke <oct_member_addr>
```

## Building & Testing

```bash
./program/build.sh
node --test scripts/test-wasm.mjs scripts/test-core.mjs
```

## License

MIT
