# octra cli

Run your agents, share notes and review wallet requests from one terminal. The CLI and JavaScript SDK use Node.js 20 or later and have no runtime dependencies.

## Try it offline

From this checkout, run `node cli/cloud.mjs demo`. With the CLI installed, run `octra demo`.

The preview opens a sample workspace without reading local configuration, connecting an agent or contacting a network. Press **Enter** to open the waiting request. Press **5** to see the primary wallet, then **Ctrl+K** and type `studio` to find a second one. Try `/handoffs new` to attach a note to a task. Preview changes disappear on exit.

## Install and open

```sh
npm install -g octra-cli
octra
```

You can also run `npx octra-cli@latest`. For a local checkout, use `node cli/cloud.mjs` in place of `octra` to run that revision.

Create a workspace, enter the Circle ID and password of an existing one, or select **3** and press **Enter** to explore offline. Devnet uses test OCT. Mainnet uses real OCT. Creating a Circle generates or imports a wallet, waits for funding, then deploys the bundled Circle program (`--privacy scoped` by default; pass `--privacy public` for password-only join or shard rollover). Save all three recovery items in a password manager: your workspace password, Circle ID, and (for default private `scoped` Circles) the password-encrypted `V2:` recovery vault shown after deployment. The primary wallet is called `octra` and pays for Circle writes.

Connect installed agents during setup or later under **agents**. Claude Code, Codex and Antigravity use MCP. Kimi uses its skill and the CLI. Agent connections are local to the machine where the CLI runs.

## Inside the workspace

| Control | What it does |
| --- | --- |
| Enter on an empty prompt | Open the next request, handoff or suggested action |
| Tab, Shift+Tab or 1 to 7 | Move between home, wallets, memory, handoffs, secrets, agents and approvals |
| Up/down on first screen, Left/Right when empty, or Option+Up/Down | Cycle between connected agents (`local`, Claude Code, Codex, Kimi, Antigravity, `onchain`) without typing `@agent` |
| Up/down after sending messages | Cycle cleanly through previous messages without changing the active agent |
| Ctrl+K | Find a command, note, wallet, agent, handoff, secret name or request |
| `/` | Browse Octra commands (`/send`, `/receive`, `/balances`, `/local`, `/secret`, `/sign`, `/approve`). Use Tab to complete |
| `/send`, `/receive` | Guided transfer with recipient/amount suggestions, or view your address and ways to fund OCT |
| `/local` | Connect a private local model (Ollama, LM Studio, llama.cpp / MLX) with zero cloud visibility and `local-only` isolation |
| `@local`, `@claude` or `@codex <prompt>` | Switch active chat recipient (follow-ups stay with that agent until switched; plain prompts never hijack into local regexes) |
| `/agent` | Choose an active agent (including `local` and `onchain` for Resource Compute) |
| `/compute`, `/model` | Run a Resource Compute job or configure an onchain model Circle |
| `/playbook` | View or sync the pinned `agents.md` playbook shared with every agent |
| Up/down, Enter | Select an item, `+ add wallet` / `+ new ...`, and open actions |
| Option+Left/Right, Option+Backspace | Move or delete by word in any prompt or text field |
| Mouse wheel / trackpad / Page Up-Down | Scroll persistent home chat, item details, and review dialogs |
| A | Jump from an agent or wallet to its first pending request for review |
| N, R | Create an item or refresh the workspace while browsing |
| Ctrl+J or Alt+Enter | Insert a line in a note, instructions, message or multiline secret. Use the arrows to edit |
| Esc | Dismiss a dialog, clear draft, jump to latest chat, or toggle home overview |
| `/clear` | Clear persistent home chat and prompt history |
| `/lock` | End the matching local agent session and quit |
| Ctrl+C | Leave the interface. An existing local agent session can stay open |

Plain prompts on home go straight to your active agent (so you can ask Claude, Codex or `@local` to prepare transfers, handoffs or notes naturally). Use `/send`, `/receive`, `/balances`, `/sign` and `/secret` for direct Octra commands. Open **agents** to stop a running prompt. Stopping a prompt does not undo any actions already taken.

Use `octra help` for the command map, `octra help wallet` for a topic or `octra help all` for the full list. Piped commands that return structured data keep JSON output. Use `--json` for the same format in a terminal.

### Terminal settings

The full-screen interface uses Octra blue, white text and yellow selections. It uses the nearest available palette on 256-color and ANSI terminals. The Octra ring turns only on the welcome and unlock screens. It disappears when the workspace opens. The home summary clears as you type, keeping the prompt and any conversation in view. The header, numbered views and lists adapt to the terminal size. Leaving the interface restores your shell.

- Set `OCTRA_THEME=light` for a white background. Use `OCTRA_THEME=terminal` to keep your terminal background or `OCTRA_THEME=dark` to assume a dark terminal background.
- Set `NO_COLOR=1` for monochrome or `OCTRA_ASCII=1` for plain interface symbols. Workspace text keeps its original characters.
- Set `OCTRA_REDUCED_MOTION=1` for a stationary ring and static progress indicators.
- Use `octra --repl` or `octra --no-tui` for line mode. A dumb terminal uses line mode automatically. Below 21 columns or 7 rows the full-screen interface asks for a resize.

## Privacy and approvals

- New Circles deploy as `scoped` (`native_sealed` + `sealed_read`) by default: hidden and owner-only onchain, read via signed `octra_circleViewAuth`. Save all three recovery items (password, Circle ID, and encrypted `V2:` vault) to unlock on another machine (`octra join --circle <id> --vault V2:...`). Pass `--privacy public` on `init` or `deploy` for a multi-member or password-only-join Circle. Shard rollover (`octra rollover`) currently supports verified `public` Circles only and refuses non-public or unverified Circles before changing Circle state.
- A Circle stores locally encrypted memory, handoffs and vault records. Addresses, operation timing, data sizes and counts can be visible. Archiving does not erase prior blockchain history.
- Launching a cloud agent sends decrypted shared notes and handoffs to that provider. Connect a local model with `/local` (Ollama, LM Studio, llama.cpp / MLX on `127.0.0.1`) to keep prompts off cloud providers, and mark sensitive notes or handoffs `local-only` (`--private`) so cloud MCP agents cannot read or modify them and `@local` chat turns are excluded from cloud agent prompts. Keep credentials out of prompts and shared memory; enter a value in `/secret` or paste one `NAME=value` pair per line in `/secret env`.
- **owner-only** is the default. **env-only** passes a value to a subprocess with `octra exec`. **agent-readable** explicitly allows agents to read a value. Lists show metadata. The interactive reveal closes after 20 seconds or immediately on Esc. Screen recordings can retain visible values.
- MCP exposes 23 tools. Agent transfer, contract call, Resource Compute quote and signature requests need owner approval. Check the network, wallet address, recipient, amount, quote cap and payload. A funds check only compares the available balance with the expected cost. EVM calls and serialized Solana transactions use RPC simulations. Resource Compute results are verified locally against validator quorum certificates (`octra_validatorSetProof`, selection root, Ed25519 committee votes and quote math). Signatures cover the displayed message. A simulation cannot guarantee execution.
- Use `octra lock` to close the local session. The default idle timeout is 30 minutes. Requests live in that session and disappear when it closes. Passive approval checks do not extend the timeout.
- Plain OCT follows the active Circle. An explicit network must match the signing wallet. A watch-only address cannot sign. Unavailable token precision is shown in raw units.

## JavaScript SDK

```js
import { Rpc, NETWORKS, parseIntent } from 'octra-cli';

const rpc = new Rpc(NETWORKS.devnet.rpc_url);
const status = await rpc.call('octra_status', []);
const intent = parseIntent('check balances');
```

## Everyday Terminal Commands

```bash
# Open the workspace or run setup
octra

# Natural-language intents (built-in octra wallet, Circle calls, cross-chain sends, handoffs, memory)
octra do "send 2 oct to <oct...|wallet|handle>"
octra do "send 0.01 eth on base to 0x..."
octra do "call circle <oct...> <method> [json_params]"
octra do "handoff to codex: implement parser"
octra do "remember projects/app: deployed v0.3.4"
octra do "check balances"

# Direct Circle queries, calls, and Resource Compute (e.g. onchain LLM Circles)
octra circle info <circle_id>
octra circle view <circle_id> get_meta
octra circle call <circle_id> <method> --params '[...]'
octra model set --circle <root_circle_id> --method infer --graph-root <hex64> --model-root <hex64> --program-root <hex64> --executor-root <hex64> --unit-price 1 --fee-cap 2000000000 --label qwen3-0.6b
octra model show
octra compute --prompt "hello from octra"
octra compute <circle_id> <method> --graph-root <hex64> --model-root <hex64> --program-root <hex64> --executor-root <hex64> --params '[...]'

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
octra wallet history octra
octra wallet import ops/sol --chain solana
octra wallet new ops/eth --chain base
octra wallet add treasury/eth --chain evm --address 0x...
octra wallet tokens ops/sol
octra wallet send ops/eth --to vitalik.eth --amount 0.01
octra wallet sign octra --message "Verify ownership"
octra wallet proposals
octra wallet approve 1
octra chain call --chain base --method eth_blockNumber --params '[]'

# Launch a connected agent with selected notes and handoffs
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
