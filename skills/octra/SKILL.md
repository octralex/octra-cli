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
node __CLOUD_CLI__ do "send 0.01 eth on base to 0x..." --propose --agent kimi
node __CLOUD_CLI__ do "call circle <oct...> <method> [json_params]" --propose --agent kimi
node __CLOUD_CLI__ do "check balances"
node __CLOUD_CLI__ do "handoff to codex: <task>" --agent kimi
```

Check workspace status and active Circle:

```bash
node __CLOUD_CLI__ status
```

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
node __CLOUD_CLI__ secret ls
node __CLOUD_CLI__ wallet ls
node __CLOUD_CLI__ wallet balance octra
node __CLOUD_CLI__ wallet balance <name>
node __CLOUD_CLI__ wallet history <name> [--limit 10]
node __CLOUD_CLI__ wallet tokens <name> [--tokens 0x...,0x...]
node __CLOUD_CLI__ chain call --chain <evm|base|arbitrum|sepolia|solana|solana-devnet|octra> --method <rpc_method> --params '[...]'
node __CLOUD_CLI__ model show
node __CLOUD_CLI__ compute <circle_id> <method> --graph-root <hex64> --model-root <hex64> --program-root <hex64> --executor-root <hex64> --params '[...]' --propose --agent kimi
```

Always identify yourself with `--agent kimi` (or `--from kimi`) so attribution stays clear across agent lanes.
