---
name: octra
description: Run natural-language Octra and cross-chain intents, manage encrypted shared memory and cross-agent handoffs, and inspect scoped secrets and wallet balances via octra.
---

# octra Skill

Use this skill whenever the user asks to send OCT or cross-chain transfers, call Octra Circles, query wallet balances, share encrypted project memory across `claude code`, `codex`, `kimi`, and `antigravity`, or coordinate cross-agent handoffs.

All reads and writes go through the locally unlocked `0600` session socket (`OCTRA_SOCK`) so passwords and private keys never appear in prompts or command arguments.

## Common Commands

Use `--propose` to queue transfers, Circle calls and signatures for owner approval. Report a request as pending until its status changes. Distinguish balance checks from transaction simulations.

```bash
node __CLOUD_CLI__ do "send 2 oct to <oct_addr|wallet|handle>" --propose --agent kimi
node __CLOUD_CLI__ do "encrypt 1 oct" --propose --agent kimi
node __CLOUD_CLI__ do "stealth 1 oct to <oct_addr|wallet|handle>" --propose --agent kimi
node __CLOUD_CLI__ do "claim stealth" --propose --agent kimi
node __CLOUD_CLI__ do "send 0.01 eth on base to 0x..." --propose --agent kimi
node __CLOUD_CLI__ do "call circle <oct...> <method> [json_params]" --propose --agent kimi
node __CLOUD_CLI__ do "check balances"
node __CLOUD_CLI__ do "handoff to codex: <task>" --agent kimi
```

Check workspace status and active Circle:

```bash
node __CLOUD_CLI__ status
```

## Encrypted Circle Backup (`/backup`)

Workspaces start in **local-only mode** (encrypted on this device only, 0 OCT) or run as an **encrypted Octra Circle** (end-to-end encrypted on this device with AES-256-GCM + 128 MiB scrypt before saving onchain for multi-device sync and teammates).

- Agents cannot run `octra backup` or deploy/spend OCT directly.
- When a local-only owner wants backup, sync, or teammates, recommend `/backup` in the TUI (or `octra backup` in the CLI; `/upgrade-to-circle` and `octra upgrade-to-circle` remain aliases) and guide them step by step.
- `/backup` reuses the exact same Octra wallet address, journals every transaction before broadcast in `graduation.json` so interrupted runs resume safely without duplicates, requires the exact calculated minimum OCT, and recommends funding 10 OCT for ongoing headroom.
- Calling `cloud_intent` with `"backup workspace"` returns live local vs Circle backup status and owner instructions without spending OCT.

List, read, and update shared encrypted memory contexts (CAS-safe):

```bash
node __CLOUD_CLI__ ctx ls
node __CLOUD_CLI__ ctx get <slot>
node __CLOUD_CLI__ ctx put <slot> --agent kimi --title "<title>" --body "<markdown>"
```

Inspect, claim, checkpoint, create, or complete cross-agent handoffs:

```bash
node __CLOUD_CLI__ handoff ls --status open
node __CLOUD_CLI__ handoff show <hid>
node __CLOUD_CLI__ handoff claim <hid> --agent kimi --note "starting work"
node __CLOUD_CLI__ handoff note <hid> --agent kimi --body "checkpoint update"
node __CLOUD_CLI__ handoff done <hid> --agent kimi --summary "completed summary"
node __CLOUD_CLI__ handoff new --from kimi --to claude --title "<title>" --summary "<summary>" --next "step 1|step 2" --ctx <slot>
```

Inspect encrypted secrets metadata, built-in `octra` and external chain wallets, and read-only cross-chain RPC calls (never reveals owner-only private keys):

```bash
node __CLOUD_CLI__ docs
node __CLOUD_CLI__ docs search "<query>"
node __CLOUD_CLI__ docs get <route|slug>
node __CLOUD_CLI__ docs ls
node __CLOUD_CLI__ docs sync
node __CLOUD_CLI__ secret ls
node __CLOUD_CLI__ wallet ls
node __CLOUD_CLI__ wallet balance octra
node __CLOUD_CLI__ wallet balance <name>
node __CLOUD_CLI__ wallet history <name> [--limit 10]
node __CLOUD_CLI__ wallet tokens <name> [--tokens 0x...,0x...]
node __CLOUD_CLI__ chain call --chain <evm|base|arbitrum|sepolia|solana|solana-devnet|octra|octra-devnet> --method <rpc_method> --params '[...]'
node __CLOUD_CLI__ model show
node __CLOUD_CLI__ compute <circle_id> <method> --graph-root <hex64> --model-root <hex64> --program-root <hex64> --executor-root <hex64> --validator-set-hash <hex64> --params '[...]' --propose --agent kimi
```

## Octra Protocol & Bridge Reference

- Official docs: `https://docs.octra.org/` | Bridge: `https://bridge.octra.org/` | Explorer: `https://octrascan.io` (mainnet), `https://devnet.octrascan.io` (devnet)
- Mainnet RPC: `https://octra.network/rpc` (`octra-mainnet`) | Devnet RPC: `https://devnet.octrascan.io/rpc` (`octra-devnet-9871-cluster`)
- Units: `1 OCT = 1,000,000 OU` (6 decimals). Addresses & Circle IDs are 47-char `oct...`.
- Octra <-> Ethereum bridge (mainnet only, chain ID 1):
  - Ethereum `wOCT` (ERC-20, 6 decimals): `0x4647e1fE715c9e23959022C2416C71867F5a6E80`
  - Ethereum bridge contract: `0xE7eD69b852fd2a1406080B26A37e8E04e7dA4caE` (`burnToOctra(string octraRecipient, uint256 amount)` for `wOCT -> OCT`)
  - Octra bridge vault (AML program): `oct5MrNfjiXFNRDLwsodn8Zm9hDKNGAYt3eQDCQ52bSpCHq`
  - `OCT -> wOCT` locks OCT in the mainnet vault, waits for relayer header/proof, then claims on Ethereum (`https://bridge.octra.org/`).
  - `wOCT -> OCT` burns `wOCT` on Ethereum mainnet and releases OCT on Octra mainnet (`https://docs.octra.org/oct-docs/bridging/`).
- Run `node __CLOUD_CLI__ docs` (or `docs search`, `docs get`, `docs ls`, `docs sync`) for the full offline protocol, privacy/PVAC, Circle, AML, and JSON-RPC reference.

Always identify yourself with `--agent kimi` (or `--from kimi`) so attribution stays clear across agent lanes.
