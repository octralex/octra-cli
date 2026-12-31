# octra cli

Run your agents, share notes and review wallet requests from one terminal. The CLI and JavaScript SDK use Node.js 20 or later and have no runtime dependencies.

## Try it offline

From this checkout, run `node cli/cloud.mjs demo`. With the CLI installed, run `octra demo`.

The preview opens the Home desktop with sample data. It runs without reading local configuration, connecting an agent or contacting a network. Press **Enter** to open the waiting request. Press **2** to see the primary wallet, then **Ctrl+K** and type `studio` to find a second one. Try `/handoffs new` to attach a note to a task. Preview changes disappear on exit.

The sample chat shows Claude designing a Circle and Codex continuing the same task. Type a draft, then press **Ctrl+O** to expand chat and return to the desktop with your draft intact. **Ctrl+G** previews the context for the next recipient. Use `octra demo --chat` to start in expanded chat.

## Install and open

```sh
npm install -g octra-cli
octra
```

You can also run `npx octra-cli@latest`. For a local checkout, use `node cli/cloud.mjs` in place of `octra` to run that revision.

Create or resume a workspace, restore from a recovery file or Circle ID + password, or select **3** and press **Enter** to explore offline. Devnet uses test OCT (`Scoped Circle · encrypted contents` by default). Mainnet uses real OCT (`Public Circle · encrypted contents` by default, because mainnet Circle code must be public while notes, decisions, handoffs, secrets, and vault keys stay encrypted client-side). Setup walks through arrow-selectable steps, checks existing pending wallets and receipts before creating new keys, warns that your handle is public onchain, separates funding confirmation from explicit deployment consent, saves a versioned recovery file (`.octra.json`) separately from your password with a read-only restore check, and makes the 3 starter notes optional. Octra cannot reset your password.

Connect installed agents during setup or later under **3 agents**. Agents start in **Circle-only mode** by default (no local files or shell access). Unsupported adapters are blocked before dispatch until you switch to an enforced Circle-only agent (`Claude Code` or `@local`) or explicitly allow local tools. Use `/dir` to grant read-only access to one folder for 1 turn by default.

## Shared chat, encrypted sync, Make handoff, and Resume work

One thread, one recipient per message. Type `@` to choose the next speaker. By default, chat stays **on this device** for **0 OCT**. You can opt into **encrypted onchain group chat sync** anytime with `/chat sync` (or `octra chat sync enable --cap 0.05`) after reviewing privacy, immutability, provider visibility, exclusions, and a finite OCT spending cap.

Open the same Circle on each device and choose `/chat sync` on each. Your agent receives the message immediately. A second device sees it after confirmation and its next sync. You can keep typing while a batch is pending. `Ctrl+G` previews what the next agent will see.

Each device has its own spending cap. Anyone can see the wallet, Circle, write times, fees and payload sizes. Circle key holders can read the encrypted messages. A provider sees the context you send it. Keep secrets in the vault.

- **Background delivery** groups nearby prompts and replies in an encrypted local queue. The queue is scoped to your network, Circle and owner. Wallet actions take priority over queued chat writes.
- **Local content** stays out of chat sync. This includes older device-only history, `@local` turns, `local-only` notes, `/dir` turns and their replies, errors and drafts. The CLI also filters recognized paths and credentials.
- **Reserved storage:** Synced threads use archived encrypted slots under `chat/sync/v1/...` (active generation head + immutable digest-addressed older pages, lazily loaded on scroll up and preserved across key rotation and linked-Circle rollover). They are hidden from generic notes, Git checkout, record search, MCP, and `octra ctx`.
- **Two clears:** **Ctrl+N** or `/clear` (and `octra clear`) clears this device instantly for **0 OCT**, cancels any unsent queued turns, and records a local clear watermark so background pulls never refill the cleared messages (while keeping Circle jobs, notes, decisions, and wallets intact). `/reset-devices` (or `octra reset-devices`) writes an explicit paid `chat/session` marker to start a fresh chat generation across all devices. You can also choose **memory-only** mode so nothing is written to disk.

```text
@claude Design a tip jar Circle. Who can withdraw?
@codex Build that and test both roles.
```

**Ctrl+G** (or `/chat`) previews both **what goes now** (recent chat messages + pinned notes) and **what tools can fetch later** (shared notes, handoffs, wallet metadata, agent-readable secrets, and permitted Circle writes), plus local access scope on this Mac. The `shared chat` header shows a single status badge (`this device`, `queued · N`, `syncing`, `synced`, or `paused`).

### From a good reply to a finished job

1. **Make handoff (`/make` or Enter in chat):** Select a single agent reply, edit the request and `Done when:` criteria, and review the recipient, scope, single selected excerpt (other chat turns are never silently appended), pinned notes, and fee estimate. Choose **Save to queue** or **Save and run**. If saving succeeds and agent launch fails, Octra offers to run the saved `#id` without creating a duplicate.
2. **Track the job (`4 handoffs`):** Follow the same job through **Open -> Claimed -> Agent reported done -> Reviewed by you**. Reply text alone does not prove completion; personal review is recorded on your device and stays separate from wallet transaction signing.
3. **Resume work (`/resume` or `octra resume`):** Open your Circle on another device (via recovery file `.octra.json` + password) and immediately see your pinned charter, the latest decision from `memory/decisions`, the active or open job, who claimed it, and the evidence so far without syncing full chat or requiring GitHub. Log durable decisions anytime with `/decision`.

Use `/cron` to save encrypted routines to the Circle and inspect honest runner status (**No runner connected**, **Local crontab**, or **Runner status unknown**). Saved schedules never execute by themselves until a runner is connected.

## A shared notebook, powered by Egregore

Open `/records` to find work, answer a question, save a finding, or pick up a quest. `/dashboard` collects pending work. `/activity` shows recent entries. `/deep-reflect receipt` looks for matching words across active work, original handoffs and linked Circles. The results cite notes, line numbers or handoff IDs. Search runs in the unlocked client. No model, GitHub account or second workspace setup is required.

| You want to | In Octra |
|---|---|
| Record a decision, finding or pattern | `/reflect` |
| Leave someone a question | `/ask`, then find the answer in `/records` |
| Explore a question over time | `/quest`, then select it under pending work to contribute or finish |
| Keep a task out of cloud tools | `/todo`. Other members with workspace keys can still read it. |
| Bring in a handoff | `/handoffs import`, then review and choose archive or queue |
| Take one out | Select a handoff, choose **export Markdown**, then review the text |
| Review activity in a shell | `octra records find receipt --history` or `octra help records` |

### Hand off work offline

```sh
octra handoff preview request.md
octra handoff import request.md
octra handoff export 12 --out result.md
octra handoff export 12 --original --out original.md
```

The first two commands only preview. To save onchain, repeat `import` with `--save <review-code>` using the displayed code. The code binds the source bytes and routing choice. Check the active workspace before saving. Changes require a fresh preview. The CLI recognizes addressed `egregore-capture/v1` handoffs, older `from` and `to` headers, and ordinary Markdown headers. It reads routing fields from a subset of front matter and preserves the full UTF-8 original, including unfamiliar fields and line endings. Each original is limited to 2 MiB.

The preview shows who can read the record and whether a job will be queued. `gemini` routes to `agy`. Use `--archive` to keep only the original. Multiple recipients, FYIs and completed work default to archive. Use `--to <handle>` to select an assignee explicitly. A saved job appears in handoffs. Opening it to run is a separate choice. The current export includes progress and evidence. `--original` recovers the exact imported bytes. Use a Circle number and job ID such as `1:12` to read past work, or the full source digest to read an archived original. Exports are readable files and existing paths are preserved.

### Open a local Git checkout

The Circle holds your shared notes and tasks. Git is optional. A checkout creates a new private directory containing **readable Markdown**. Keep it on a trusted device. The checkout grants no new agent access to that directory.

```sh
octra checkout my-work
cd my-work
git status
octra checkout refresh
octra push
```

- The first checkout takes shared notes and handoffs from the linked Circles. It excludes wallet material, the vault, device chat, schedules and local-only notes. Later checkouts start at the last saved `main`. Use `octra checkout refresh` to review newer native records. Repeat with `--apply <code>` to apply them locally, then inspect `git diff` and `git status`. Committed local files can be replaced after review. No files are deleted by refresh.
- Commit local changes normally. `octra push` reviews a fast-forward update. Repeat with `--save <code>` to encrypt and save it in the Circle. **All included commit versions, messages and author identities are stored.** Keep secrets out of the whole history. The reference advances only after verifying the encrypted pack. Stale updates require a fetch and reconciliation.
- Before saving, check the paid call count and the OCT estimate when available. The estimate uses current rates for the largest expected call count. Actual fees can change. Expansion costs extra. Large saves confirm in parts. If the terminal disconnects, run `octra push` **without** `--save` and check the receipts before trying again. A partial save can incur fees even if the branch has not moved.
- Sharing with agents is explicit. Use `octra checkout share memory/charter.md` to review one committed note, then repeat with the displayed `--save` code. Use `octra handoff import` for a job. A Git push by itself hands no new task to an agent.
- Use `octra checkout`, `octra checkout refresh` and `octra push` in a personal terminal. The standalone Git helper requires an explicitly authorized owner session. A running daemon alone provides no file access. Standard Git clones follow your own file permissions. The helper supports one SHA-1 `main` branch. Each push accepts up to 256 commits, 2 MiB of packed objects and 32 MiB of distinct reviewed text. Only regular UTF-8 Markdown in workspace paths is allowed. Force pushes and branch deletion are disabled.

### Follow linked Circles

`/capacity` or `octra capacity` shows the active Circle and the space in use. The original address follows successor links on unlock. Finished jobs and archived originals stay on earlier Circles. Open and claimed jobs, their Markdown, current notes, membership and vault data follow the active workspace.

Supported saves check the program's tracked storage before writing. Above 85% of the reported limit or the CLI deployment target, the command stops by default. With the workspace locked, an owner can add `--expand-once` to an approved handoff import, record write, checkout share or Git push. This permits **one paid rollover when needed**. It uses multiple transactions to spawn, copy, verify and link the successor. Rollover costs are additional to the save preview. The CLI checks space again after linking. Reopen the original address to recover after interruption and check execution receipts before retrying.

Expansion requires a compatible public Circle. Scoped and unverified Circles stay in place. This client follows up to 64 Circles. The trigger runs on eligible saves and never schedules a background service. Bytes are a planning estimate. Real fees, storage and transaction execution depend on the network.

## Inside the workspace

Home keeps shared chat and the prompt together. In wide terminals, wallets and agents sit on the left, with current work and memory on the right. On smaller screens the panels stack or fold into a compact strip. Typing, receiving a reply and scrolling keep the current layout. Type `@` or `/` for suggestions above the prompt.

| Control | What it does |
| --- | --- |
| Enter on an empty prompt | Open the next request or handoff on the desktop. In expanded chat, open chat actions |
| Tab, Shift+Tab, Left/Right (empty prompt) or 1 to 7 | Move between home, wallets, agents, handoffs, memory, secrets and approvals |
| Up/Down on the desktop | With an empty prompt, select an agent from the fixed list. Use Alt/Shift+Up/Down while drafting |
| Up/Down in expanded chat | Recall earlier prompts when history is available. In a suggestion list, choose an entry |
| Copy text | Hold Option+drag (Shift+drag on Linux) or press Ctrl+T to select text, then Cmd+C. Or run `/copy` (`/copy all`) for the clipboard. Ctrl+C quits Octra |
| Ctrl+O | Expand chat to select several lines without the side panels. Press again to restore the desktop and draft |
| Ctrl+T | Toggle between mouse scroll/clicks (default) and plain drag-to-select for this session. Set `OCTRA_MOUSE=0` to start in selection mode |
| Click in mouse mode | Open a tab or item, choose an agent, expand chat via its title or fill an empty prompt. Press Enter to submit |
| Ctrl+K | Find a command, note, wallet, agent, handoff, secret name or request |
| `/` | Browse alphabetical Octra commands (`/balances`, `/claim`, `/clear`, `/cron`, `/decrypt`, `/encrypt`, `/model`, `/send`, `/stealth`). Agents live only in `@` |
| `/send`, `/receive [wallet]` | Prepare a transfer for review or show the address and network for a deposit |
| `/encrypt`, `/decrypt`, `/stealth`, `/claim` | Manage Octra encrypted PVAC balance and scan/claim incoming stealth OCT (public + encrypted balances always shown) |
| `/history [wallet]` | Inspect recent activity, transaction IDs and explorer links |
| `/model` | Choose a provider model or reasoning effort. Octra private onchain models are coming soon |
| `/model local` | Find a model on this machine or configure an OpenAI-compatible endpoint |
| `@local`, `@claude`, `@codex`, `@<custom> <prompt>` | Choose who replies or send a message with context |
| `Ctrl+G` or `/chat` | Preview what goes now vs what tools can fetch later, plus local scope |
| `/chat sync` | Opt into or manage encrypted onchain group chat sync (mode, spending cap, pause/resume, load older pages) |
| `Ctrl+N`, `/clear` or `/new` | Clear chat on this device instantly (0 OCT), cancel unsent queue, or toggle memory-only chat |
| `/reset-devices` | Write an explicit paid cross-device reset marker (`chat/session`) to the Circle |
| `/make`, `4 handoffs` | Turn a selected reply into an encrypted handoff (`Open -> Claimed -> Agent reported done -> Reviewed by you`) |
| `/resume`, `/decision` | View last decision, active job, claimer, and evidence; append durable decisions to `memory/decisions` |
| `/dir [path]` | Grant read-only access to one folder for 1 turn by default, or detach back to Circle-only |
| `/recovery` | Export or verify your versioned recovery file (`.octra.json`), or save Circle ID + password to macOS Keychain |
| `/upgrade` | Check your Circle WASM version and upgrade to `octracloud-wasm/1.3` in place; migrate legacy vault records from 2 Wallets or 6 Secrets |
| `/cron` | Save routines, check honest runner status, or export VPS / Cloud Routine instructions |
| `3 agents` -> `n` (`add your own (advanced)`) | Register any custom CLI or OpenAI-compatible harness + copyable self-setup init prompt |
| `/playbook` | View or sync the compact `agents.md` work-and-wallet playbook shared with every agent |
| Up/down, Enter | Select an item, `+ add wallet` / `+ add your own (advanced)` / `+ new ...`, and open actions |
| Option+Left/Right, Option+Backspace | Move or delete by word in any prompt or text field |
| Page Up / Page Down | Scroll chat, item details and review dialogs. Mouse mode also supports the wheel and trackpad |
| A | Jump from an agent or wallet to its first pending request for review |
| N, R | Create an item or refresh the workspace while browsing |
| Ctrl+J or Alt+Enter | Insert a line in a note, instructions, message or multiline secret. Use the arrows to edit |
| Esc | Close a dialog, clear a draft, return to the latest message, or switch between the desktop and expanded chat |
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

The full-screen interface uses Octra blue, white text and yellow selections. It uses the nearest available palette on 256-color and ANSI terminals. The Octra ring turns only on the welcome and unlock screens. It disappears when the workspace opens. The header, numbered views and lists adapt to the terminal size. Leaving the interface restores your shell.

- Set `OCTRA_THEME=light` for a white background. Use `OCTRA_THEME=terminal` to keep your terminal background or `OCTRA_THEME=dark` to assume a dark terminal background.
- Set `NO_COLOR=1` for monochrome or `OCTRA_ASCII=1` for plain interface symbols. Workspace text keeps its original characters.
- Set `OCTRA_REDUCED_MOTION=1` for a stationary ring and static progress indicators.
- Use `octra --repl` or `octra --no-tui` for line mode. A dumb terminal uses line mode automatically. Below 21 columns or 7 rows the full-screen interface asks for a resize.

## Privacy and approvals

- Devnet deploys as `Scoped Circle · encrypted contents` (`scoped`) by default; Mainnet deploys as `Public Circle · encrypted contents` (`public`) by default (matching the mainnet WASM deploy rule) and rejects an incompatible explicit `--mainnet --privacy scoped` before funding. Save your recovery file (`.octra.json`) separately from your password and verify restore with `octra recovery verify <file>` before leaving the device. Shard rollover (`octra rollover`) currently supports verified `public` Circles only and refuses non-public or unverified Circles before changing Circle state.
- A Circle stores end-to-end encrypted (AES-256-GCM) memory, decisions, handoffs and vault records. Your address, Circle ID, handle, operation timing, ciphertext sizes and record counts can be visible onchain. Archiving does not erase prior blockchain history.
- Agents start in **Circle-only mode** by default. `Claude Code` (enforced via `--tools ""` and `--strict-mcp-config`) and `@local` enforce Circle-only today; unsupported CLI adapters block before dispatch unless you explicitly allow local tools or attach a folder with `/dir` (read-only 1 turn default). Replies generated under a `/dir` grant are flagged before forwarding to another cloud provider.
- **owner-only** is the default. **env-only** passes a value to a subprocess with `octra exec`. **agent-readable** explicitly allows agents to read a value. Lists show metadata. The interactive reveal closes after 20 seconds or immediately on Esc. Screen recordings can retain visible values.
- The owner wallet protects vault entries and their metadata. The CLI leaves legacy entries locked by default. Run `octra security` for session and recovery guidance.
- When joining a Circle as a member, verify the owner's address independently and pass it with `--owner <address>`. Member changes and key rotation require a Circle program that supports signed invitations. Updating the CLI leaves deployed programs unchanged.
- MCP exposes 24 tools. Agents can propose payments and signatures. Approve them in a personal session after checking the network, wallet, amount, recipient and data. Owner operations require separate authorization even when the local daemon is already running. Unattended spend and approval commands require explicit `--yes`. Never put an owner token in an agent configuration.
- Octra and Solana message signatures now cover a chain-specific, length-prefixed offchain message. Check the returned `scheme` and verify the exact bytes in `signed_payload_b64`. Opaque serialized transactions are disabled in wallet flows. Native Solana transfers remain available. EVM personal signing is unchanged.
- RPC signing checks the selected network and caps Octra fees at 0.05 OCT per regular operation and 1 OCT per program deployment or update. Select a network explicitly with custom endpoints. Resource Compute requires an independently verified validator set hash with `--validator-set-hash`. Quorum checks use the pinned set. An agent cannot choose the trust anchor.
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

# Recovery files and cross-device Resume work
octra recovery export
octra recovery verify ~/.octra/recovery-mainnet-<circle>.octra.json
octra join --recovery ~/.octra/recovery-mainnet-<circle>.octra.json
octra resume

# Octra privacy (public + encrypted balance, stealth scan) & chat resets
octra encrypt
octra decrypt
octra stealth
octra claim
octra clear
octra reset-devices
octra chat sync status
octra chat sync enable --cap 0.05 --yes
octra chat sync pause
octra chat sync resume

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

**Powered by Egregore** · Text workflow conventions and addressed handoff format adapted from [Egregore](https://github.com/egregore-labs/egregore). Copyright (c) 2026 Egregore Labs. [MIT permission notice](lib/EGREGORE-LICENSE).
