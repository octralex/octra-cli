# octra cli

Run your agents, share notes and review wallet requests from one terminal. The CLI and JavaScript SDK use Node.js 20 or later and have no runtime dependencies.

## Try it offline

From this checkout, run `node cli/cloud.mjs demo`. With the CLI installed, run `octra demo`.

The preview opens a sample workspace without reading local configuration, connecting an agent or contacting a network. Press **Enter** to open the waiting request. Press **2** to see the primary wallet, then **Ctrl+K** and type `studio` to find a second one. Try `/handoffs new` to attach a note to a task. Preview changes disappear on exit.

Try `octra demo --chat` to see Claude design a Circle and Codex continue the same task in the shared chat thread. Press **Ctrl+G** to inspect what a new message would carry forward.

## Install and open

```sh
npm install -g octra-cli
octra
```

You can also run `npx octra-cli@latest`. For a local checkout, use `node cli/cloud.mjs` in place of `octra` to run that revision.

Create a workspace, enter the Circle ID and password of an existing one, or select **3** and press **Enter** to explore offline. Devnet uses test OCT. Mainnet uses real OCT. Creating a Circle generates or imports a wallet, waits for funding, then deploys the bundled Circle program (`--privacy scoped` by default; pass `--privacy public` for password-only join or shard rollover). Save all three recovery items in a password manager: your workspace password, Circle ID, and (for default private `scoped` Circles) the password-encrypted `V2:` recovery vault shown after deployment. The primary wallet is called `octra` and pays for Circle writes.

Connect installed agents during setup or later under **agents**. Claude Code, Codex and Antigravity use MCP. Kimi uses its skill and the CLI. Agent connections are local to the machine where the CLI runs.

## Shared chat

One thread, one recipient per message. Type `@` to choose the next speaker. The last reply stays in view when space allows. Press Enter on a name to switch, or add a message to send a turn.

```text
@claude Design a tip jar Circle. Who can withdraw?
@codex Build that and test both roles.
@gemini Review the tests and tell me what is missing.
```

The selected agent stays active. Each turn can carry an excerpt of the last 20 entries from this device. Other agents see recent replies when you address them. They do not listen in the background. Cloud agents skip `@local` turns. The endpoint configured for `@local` can receive both shared and local turns. Check that endpoint before sending private work.

**Ctrl+G** previews the chat excerpt for the highlighted recipient. **Esc** returns to your draft. Circle notes and handoffs load separately. **Ctrl+N** starts a new chat after confirmation. It writes a reset time to `chat/session` on the Circle. Other devices apply it when they refresh. The transcript stays off the Circle. Saved work, previous Circle records and provider history stay intact.

### Give the work a finish line

Use `/handoffs new` to assign a task, describe the result you expect and link a note. **Save to queue** leaves a job open. **Save and run now** starts the selected agent in chat and requests a claim. Open **4 Handoffs** to see the recorded status, check the agent's notes or continue the job. A chat reply alone does not mark a job done. Check the commit, test result or transaction receipt before accepting the work.

Use `/cron` to save a routine to the Circle. Running it on a schedule requires a separate runner with access to the workspace and agent. Export the instructions for an always-on host. Saving a schedule alone does not start a runner.

Open `/cron` to see a routine's ID, enabled state and last result. Use `octra cron ls` in the shell to find the ID for `octra cron run <id>` or `octra cron export <id>`. A paused routine skips new runs. A successful run means the agent returned successfully. Check the handoff separately for proof of the work. If the status could not be saved, check the output before running the task again.

## Inside the workspace

| Control | What it does |
| --- | --- |
| Enter on an empty prompt | Open the next request, handoff or suggested action |
| Tab, Shift+Tab, Left/Right (empty prompt) or 1 to 7 | Move between home, wallets, agents, handoffs, memory, secrets and approvals |
| Up/Down on overview (or Alt/Shift+Up/Down while typing) | Cycle the fixed agent list cleanly without jumping |
| Up/Down after sending messages | Cycle cleanly through previous messages without changing the active agent |
| Ctrl+K | Find a command, note, wallet, agent, handoff, secret name or request |
| `/` | Browse alphabetical Octra commands (`/balances`, `/claim`, `/clear`, `/cron`, `/decrypt`, `/encrypt`, `/model`, `/send`, `/stealth`). Agents live only in `@` |
| `/send`, `/receive [wallet]` | Prepare a transfer for review or show the address and network for a deposit |
| `/encrypt`, `/decrypt`, `/stealth`, `/claim` | Manage Octra encrypted PVAC balance and scan/claim incoming stealth OCT (public + encrypted balances always shown) |
| `/history [wallet]` | Inspect recent activity, transaction IDs and explorer links |
| `/model` | Choose a provider model or reasoning effort. Octra private onchain models are coming soon |
| `/model local` | Find a model on this machine or configure an OpenAI-compatible endpoint |
| `@local`, `@claude`, `@codex`, `@<custom> <prompt>` | Choose who replies or send a message with context |
| `Ctrl+G` or `/chat` | Preview the exact chat excerpt for the next agent without sending or losing your draft |
| `Ctrl+N`, `/clear` or `/new` | Confirm a new chat. Other devices apply the reset on refresh |
| `/handoffs new`, `4 handoffs` | Create, save & run now, claim, checkpoint and complete tasks (`open -> claimed -> done`) |
| `/cron` | Save routines, review schedules or export runner instructions |
| `3 agents` -> `n` (`add your own (advanced)`) | Register any custom CLI or OpenAI-compatible harness + copyable self-setup init prompt |
| `/playbook` | View or sync the compact `agents.md` work-and-wallet playbook shared with every agent |
| Up/down, Enter | Select an item, `+ add wallet` / `+ add your own (advanced)` / `+ new ...`, and open actions |
| Option+Left/Right, Option+Backspace | Move or delete by word in any prompt or text field |
| Mouse wheel / trackpad / Page Up-Down | Scroll persistent home chat, item details, and review dialogs |
| A | Jump from an agent or wallet to its first pending request for review |
| N, R | Create an item or refresh the workspace while browsing |
| Ctrl+J or Alt+Enter | Insert a line in a note, instructions, message or multiline secret. Use the arrows to edit |
| Esc | Dismiss a dialog, clear draft, jump to latest chat, or toggle home overview |
| `/lock` | End the matching local agent session and quit |
| Ctrl+C | Leave the interface. An existing local agent session can stay open |

Plain text on Home goes to the active agent. Try "build an escrow Circle and test its release conditions" or "design a website and show me how to host it in a Circle". Use **3 Agents** to stop a prompt or change a model. A `~` before the remaining context percentage means it is estimated. Codex's low, medium and high presets change reasoning effort. Use `/help` for the in-app guide.

Use `octra help` for the command map, `octra help wallet` for a topic or `octra help all` for the full list. Piped commands that return structured data keep JSON output. Use `--json` for the same format in a terminal.

### Local models

Start Ollama, LM Studio, llama.cpp or MLX, then use `/model local` to find a running model. From a shell, run `octra local detect`, then `octra local set --model <name> --url <endpoint>`. Use `octra local show` to verify the saved endpoint. Set `--max-rounds 0` for chat without tools. The default is 8 rounds. Run `octra run local --handoff 12` to include task 12 and its linked notes. Add `--claim` only if you want to claim that task onchain before the model runs.

`@local` sends prompts and included notes or handoffs to the configured endpoint. For inference on this machine, choose a loopback endpoint backed by an on-device model. A remote endpoint receives the same request context. In **3 Memory**, choose **local-only** for a note intended for you and `@local`. Attaching it to a new handoff selects `@local` and shows the visibility before you save.

### Wallets

Use **2 Wallets** to select an address. Press **Enter** to receive, check a balance or open transaction history. `/send` walks you through a transfer. You can also start with a recipient such as `/send iris.eth` or `/send iris.sol`. Check the resolved address, source wallet, network and amount before confirming. A plain OCT transfer uses the primary wallet for the active Circle. Specify another wallet with `from <wallet>` and an explicit network with `on <network>` before any reason.

History shows the data available from each network. Solana lists signatures and slots. Bitcoin shows the net amount for the address. Base and Arbitrum can show only an outbound count and an explorer link when indexed history is unavailable. A submitted entry stays separate from a confirmed entry until the network reports the matching transaction ID.

In line mode, try `receive octra`, `wallet history octra` or `run local --prompt "Summarize the project"`. Use `do` for a direct Octra intent.

### Terminal settings

The full-screen interface uses Octra blue, white text and yellow selections. It uses the nearest available palette on 256-color and ANSI terminals. The Octra ring turns only on the welcome and unlock screens. It disappears when the workspace opens. The home summary clears as you type, keeping the prompt and any conversation in view. The header, numbered views and lists adapt to the terminal size. Leaving the interface restores your shell.

- Set `OCTRA_THEME=light` for a white background. Use `OCTRA_THEME=terminal` to keep your terminal background or `OCTRA_THEME=dark` to assume a dark terminal background.
- Set `NO_COLOR=1` for monochrome or `OCTRA_ASCII=1` for plain interface symbols. Workspace text keeps its original characters.
- Set `OCTRA_REDUCED_MOTION=1` for a stationary ring and static progress indicators.
- Use `octra --repl` or `octra --no-tui` for line mode. A dumb terminal uses line mode automatically. Below 21 columns or 7 rows the full-screen interface asks for a resize.

## Privacy and approvals

- New Circles deploy as `scoped` (`native_sealed` + `sealed_read`) by default: hidden and owner-only onchain, read via signed `octra_circleViewAuth`. Save all three recovery items (password, Circle ID, and encrypted `V2:` vault) to unlock on another machine (`octra join --circle <id> --vault V2:...`). Pass `--privacy public` on `init` or `deploy` for a multi-member or password-only-join Circle. Shard rollover (`octra rollover`) currently supports verified `public` Circles only and refuses non-public or unverified Circles before changing Circle state.
- A Circle stores locally encrypted memory, handoffs and vault records. Addresses, operation timing, data sizes and counts can be visible. Archiving does not erase prior blockchain history.
- Launching a cloud agent sends decrypted shared context to the provider. Use `--private` with `octra ctx put` or assign a handoff to `local` for local-only context. Keep credentials out of chat and notes. Enter a value through `/secret` or paste one `NAME=value` pair per line in `/secret env`.
- **owner-only** is the default. **env-only** passes a value to a subprocess with `octra exec`. **agent-readable** explicitly allows agents to read a value. Lists show metadata. The interactive reveal closes after 20 seconds or immediately on Esc. Screen recordings can retain visible values.
- MCP exposes 23 tools. Agent transfer, contract call, Resource Compute quote and signature requests need owner approval. The TUI binds its local session daemon to a RAM-only owner token stripped from agent subprocesses so agents cannot approve, reject, or withdraw even via shell commands, and in-chat review modals include one-step reject. Check the network, wallet address, recipient, amount, quote cap and payload. A funds check only compares the available balance with the expected cost. EVM calls and serialized Solana transactions use RPC simulations. Resource Compute results are verified locally against validator quorum certificates (`octra_validatorSetProof`, selection root, Ed25519 committee votes and quote math). Signatures cover the displayed message. A simulation cannot guarantee execution.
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
octra do "remember projects/app: prepared the release checklist"
octra do "check balances"

# Direct Circle queries, calls, and Resource Compute (e.g. onchain LLM Circles)
octra circle info <circle_id>
octra circle view <circle_id> get_meta
octra circle call <circle_id> <method> --params '[...]'
octra model set --circle <root_circle_id> --method infer --graph-root <hex64> --model-root <hex64> --program-root <hex64> --executor-root <hex64> --unit-price 1 --fee-cap 2000000000 --label qwen3-0.6b
octra model show
octra compute --prompt "hello from octra"
octra compute <circle_id> <method> --graph-root <hex64> --model-root <hex64> --program-root <hex64> --executor-root <hex64> --params '[...]'

# Models, custom harnesses, and autonomous routines
octra model show
octra model set claude haiku
octra model set codex low
octra agent ls
octra agent init
octra cron ls
octra cron add --template handoff-sweeper --agent codex
octra cron export

# Octra privacy (public + encrypted balance, stealth scan)
octra encrypt
octra decrypt
octra stealth
octra claim
octra clear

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
