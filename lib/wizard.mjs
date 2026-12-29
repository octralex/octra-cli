import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { AGENT_IDS, connectAgent, inspectAllAgents } from './agents.mjs';
import { AgentCloudClient } from './client.mjs';
import { CIRCLE_RE, generatePassphrase, generateWallet, normalizeWallet } from './crypto.mjs';
import { formatOctRaw, NETWORKS, parseOctRaw, resolveNetwork } from './networks.mjs';
import { Rpc } from './rpc.mjs';
import { ensureStateDir, loadLocalConfig, saveLocalConfig, STATE_DIR } from './session.mjs';
import { promptPassword } from './tui.mjs';

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m'
};

export function printPrivacyBriefing() {
  console.log('');
  console.log(`${C.cyan}${C.bold}=== WELCOME TO OCTRACLOUD ===${C.reset}`);
  console.log('Your private, password-protected agent cloud persisted inside an Octra Circle.');
  console.log('');
  console.log(`${C.bold}How it works:${C.reset}`);
  console.log('  1. One Circle on Octra stores all shared memory (contexts), cross-agent handoffs,');
  console.log('     encrypted secrets, external wallet vaults, and your encrypted signing vault.');
  console.log('  2. Unlock from any laptop with Circle ID + password. Zero backend servers or SaaS.');
  console.log('  3. Your unlocked keys stay strictly in RAM behind a local 0600 UNIX socket.');
  console.log('     claude, codex, kimi, and agy connect via MCP/skills with zero secrets in configs.');
  console.log('');
  console.log(`${C.bold}Privacy & security guarantees:${C.reset}`);
  console.log(`  ${C.green}+${C.reset} Strictly encrypted client-side (E2E3 AES-256-GCM + AAD): all context bodies,`);
  console.log('    titles, handoffs, checkpoints, secret values, and wallet keys.');
  console.log(`  ${C.green}+${C.reset} HMAC-blinded slot and secret names: project names and secret names stay hidden onchain.`);
  console.log(`  ${C.green}+${C.reset} Secrets Vault uses a separate HKDF subkey and owner-only default policy so`);
  console.log('    AI agents see wallet public addresses and balances, never raw seeds or keys.');
  console.log(`  ${C.yellow}!${C.reset} Visible onchain: your Octra address, tx epochs/timestamps, ciphertext sizes,`);
  console.log('    and record counts. Chain history is immutable: use a strong unique password,');
  console.log('    and keep only small operating OCT balances in your cloud wallet (withdrawable anytime).');
  console.log('');
}

function askText(question, def = '') {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const suffix = def ? ` ${C.dim}[${def}]${C.reset}: ` : ': ';
    rl.question(`${question}${suffix}`, (ans) => {
      rl.close();
      const t = String(ans || '').trim();
      resolve(t || def);
    });
  });
}

function pendingWalletPath(networkId) {
  return path.join(STATE_DIR, `pending-${networkId}.wallet.json`);
}

export async function verifyRpcNetwork(rpc, net) {
  if (!net.custom_rpc || !net.chain_id) return;
  let rt;
  try {
    rt = await rpc.runtimeVersion(true);
  } catch (err) {
    throw new Error(`cannot verify custom RPC endpoint ${net.rpc_url} for ${net.id}: ${err.message || err}`);
  }
  const actual = String(rt?.chain_id || '').trim();
  if (!actual) {
    throw new Error(`custom RPC endpoint ${net.rpc_url} returned empty chain_id (expected ${net.chain_id})`);
  }
  if (actual !== net.chain_id) {
    throw new Error(`custom RPC endpoint ${net.rpc_url} reports chain "${actual}" (expected "${net.chain_id}" for ${net.id})`);
  }
}

export async function seedStarterContexts(client, { cloudName = 'My Private Agent Cloud', handle = 'owner', networkId = 'devnet', circleId = '' } = {}) {
  const useCircle = circleId || client.circleId || '';
  const starterSlots = [
    {
      slot: 'memory/charter',
      title: 'Workspace Operating Charter',
      summary: 'Working rules shared across claude, codex, kimi, and agy',
      tags: ['memory', 'pinned'],
      agent: handle,
      pin: true,
      expectedRev: 0,
      body: [
        `# ${cloudName}: Operating Charter`,
        '',
        '- Persist durable architectural decisions in `memory/decisions` and project state in `projects/<name>`.',
        '- Pass multi-step tasks between `claude`, `codex`, `kimi`, and `agy` via encrypted handoffs with epoch leases.',
        '- Store API keys, env bundles, and external chain wallets in the Secrets Vault (`octracloud secret` / `octracloud wallet`), never inside regular contexts.',
        '- Use CAS revisions (`expected_rev`) so concurrent agents never overwrite each other.'
      ].join('\n')
    },
    {
      slot: 'memory/decisions',
      title: 'Decision Log',
      summary: 'Chronological encrypted engineering and operational decisions',
      tags: ['memory', 'decisions'],
      agent: handle,
      expectedRev: 0,
      body: `# Decision Log\n\n- ${new Date().toISOString().slice(0, 10)}: Initialized private Octra Agent Cloud on ${networkId} (Circle \`${useCircle}\`).\n`
    }
  ];
  for (const item of starterSlots) {
    let existing = null;
    if (typeof client.getContext === 'function') {
      try { existing = await client.getContext(item.slot); } catch {}
    }
    if (!existing) await client.putContext(item);
  }
  const curCfg = loadLocalConfig();
  const pendingCircle = curCfg.pending_setup_circle || curCfg.circle_id || '';
  const pendingNet = curCfg.pending_setup_network || curCfg.network || '';
  if (curCfg.setup_complete === false && pendingCircle === useCircle && (!pendingNet || !networkId || pendingNet === networkId)) {
    const nextCfg = { ...curCfg, setup_complete: true };
    delete nextCfg.pending_setup_circle;
    delete nextCfg.pending_setup_network;
    saveLocalConfig(nextCfg);
  }
}

async function waitForFunding(rpc, address, minRawBig, net) {
  await verifyRpcNetwork(rpc, net);
  const minStr = formatOctRaw(minRawBig);
  console.log('');
  console.log(`${C.cyan}${C.bold}Fund Your Octra Cloud Wallet (${net.label})${C.reset}`);
  console.log(`  Address : ${C.bold}${C.green}${address}${C.reset}`);
  console.log(`  Minimum : ${C.bold}${minStr} OCT${C.reset} (recommended ${net.recommended_fund_oct} OCT for deploy + ongoing writes)`);
  console.log(`  Note    : Funds stay 100% yours for tiny network fees and can be withdrawn anytime.`);
  if (net.id === 'mainnet') {
    console.log('');
    console.log(`${C.bold}How to get & send mainnet OCT:${C.reset}`);
    console.log(`  - Role of OCT & bridging : ${net.docs.overview}`);
    console.log(`  - Bridge ETH -> OCT      : ${net.docs.bridging}`);
    console.log(`  - Official Octra client  : ${net.docs.client}`);
    console.log(`  - Send from self-custody : ${net.docs.send}`);
  } else {
    console.log(`  - Devnet RPC             : ${net.rpc_url}`);
    console.log(`  - Send >= ${minStr} devnet OCT to the address above to continue automatically.`);
  }
  console.log(`${C.dim}Waiting for confirmed balance onchain (polling every 3s, press Ctrl+C to pause and resume later)...${C.reset}`);

  while (true) {
    try {
      const r = await rpc.call('octra_balance', [address], 2);
      const raw = BigInt(r?.result?.balance_raw || '0');
      if (raw >= minRawBig) {
        console.log(`${C.green}✓ Funding detected: ${formatOctRaw(raw)} OCT confirmed on ${net.id}!${C.reset}\n`);
        return raw;
      }
      if (raw > 0n) {
        process.stdout.write(`\r  current balance: ${formatOctRaw(raw)} OCT (waiting for >= ${minStr} OCT)...   `);
      }
    } catch {}
    await new Promise((res) => setTimeout(res, 3000));
  }
}

export async function runSetupWizard({ cloudCliPath, wasmPath, presetNetwork = '', presetRpc = '', spawnDaemon }) {
  ensureStateDir();
  printPrivacyBriefing();

  const modeAns = await askText('Setup mode: [1] Create new private cloud  [2] Join existing Circle', '1');
  const isJoin = modeAns === '2' || modeAns.toLowerCase().startsWith('j');

  let net;
  if (presetRpc || presetNetwork) {
    net = resolveNetwork({ network: presetNetwork, rpcUrl: presetRpc });
  } else {
    const netAns = await askText('Network: [1] Devnet (test OCT)  [2] Mainnet (real OCT)', '1');
    net = resolveNetwork({ network: (netAns === '2' || netAns.toLowerCase().startsWith('m')) ? 'mainnet' : 'devnet' });
  }
  console.log(`  Using ${C.bold}${net.label}${C.reset} (${net.rpc_url})\n`);

  let client;
  let circleId;

  if (isJoin) {
    await verifyRpcNetwork(new Rpc(net.rpc_url), net);
    circleId = await askText('Circle ID (oct...)');
    if (!CIRCLE_RE.test(circleId)) throw new Error('invalid Circle ID');
    const handle = await askText('Handle', 'owner');
    const password = await promptPassword('Cloud password: ');
    console.log('Unlocking encrypted onchain vault and workspace keys...');
    client = await AgentCloudClient.unlock({ rpcUrl: net.rpc_url, circleId, password, handle });
    const st = await client.getStatus();
    const prevCfg = loadLocalConfig();
    const nextCfg = {
      ...prevCfg,
      network: net.id,
      rpc_url: net.rpc_url,
      circle_id: client.circleId,
      handle: client.handle || handle,
      owner: st.meta.owner,
      joined_at: new Date().toISOString(),
      setup_complete: true
    };
    delete nextCfg.pending_setup_circle;
    delete nextCfg.pending_setup_network;
    saveLocalConfig(nextCfg);
    console.log(`${C.green}✓ Joined "${st.info?.name || 'Private Agent Cloud'}" (key_epoch=${client.keyEpoch})${C.reset}\n`);
  } else {
    const cloudName = await askText('Cloud name', 'My Private Agent Cloud');
    const handle = await askText('Owner handle (3-32 chars)', 'owner');

    let password = '';
    const pwMode = await askText('Password: [1] Auto-generate strong 24-char passphrase  [2] Enter my own', '1');
    if (pwMode === '1') {
      password = generatePassphrase();
      console.log('');
      console.log(`${C.yellow}${C.bold}SAVE THIS CLOUD PASSWORD IN YOUR PASSWORD MANAGER NOW:${C.reset}`);
      console.log(`  ${C.bold}${C.green}${password}${C.reset}`);
      console.log(`${C.dim}It is never sent to any server and cannot be recovered if lost.${C.reset}`);
      await askText('Press Enter once you have saved your password');
    } else {
      password = await promptPassword('Choose cloud password (12+ chars): ');
      if (password.length < 12) throw new Error('password must be at least 12 characters');
      const confirm = await promptPassword('Confirm cloud password: ');
      if (confirm !== password) throw new Error('passwords do not match');
    }

    const pPath = pendingWalletPath(net.id);
    let wallet = null;
    if (fs.existsSync(pPath)) {
      const existing = normalizeWallet(JSON.parse(fs.readFileSync(pPath, 'utf8')));
      const reuse = await askText(`Found saved pending ${net.id} wallet ${existing.address}. Reuse it? [Y/n]`, 'Y');
      if (!reuse.toLowerCase().startsWith('n')) wallet = existing;
    }
    if (!wallet) {
      const imp = await askText('Wallet: [1] Generate fresh Octra wallet  [2] Import existing wallet JSON path', '1');
      if (imp === '2') {
        const wPath = await askText('Path to wallet JSON');
        wallet = normalizeWallet(JSON.parse(fs.readFileSync(wPath, 'utf8')));
      } else {
        wallet = generateWallet();
        fs.writeFileSync(pPath, JSON.stringify(wallet, null, 2) + '\n', { mode: 0o600 });
        console.log(`${C.green}✓ Generated fresh Ed25519 Octra wallet (backed up temporarily at ${pPath}, chmod 0600)${C.reset}`);
      }
    }

    const rpc = new Rpc(net.rpc_url);
    const minRaw = BigInt(parseOctRaw(net.min_fund_oct, false));
    await waitForFunding(rpc, wallet.address, minRaw, net);

    console.log('Deploying octracloud-wasm/1.2 Circle onchain and encrypting your workspace...');
    const deployed = await AgentCloudClient.deployNew({
      rpcUrl: net.rpc_url,
      wallet,
      wasmPath,
      password,
      name: cloudName,
      description: 'Private encrypted context, handoff, secrets, and wallet cloud',
      handle,
      ownerLabel: handle
    });
    client = deployed.client;
    circleId = deployed.circle_id;
    saveLocalConfig({
      ...loadLocalConfig(),
      network: net.id,
      rpc_url: net.rpc_url,
      circle_id: circleId,
      cloud_name: cloudName,
      handle,
      owner: wallet.address,
      deployed_at: new Date().toISOString(),
      setup_complete: false,
      pending_setup_circle: circleId,
      pending_setup_network: net.id
    });
    try { fs.unlinkSync(pPath); } catch {}
    console.log(`${C.green}✓ Deployed Circle ${circleId}${C.reset}`);

    console.log('Seeding starter memory slots (memory/charter, memory/decisions)...');
    await seedStarterContexts(client, { cloudName, handle, networkId: net.id, circleId });
    console.log(`${C.green}✓ Cloud ready! Your signing key is encrypted onchain in V2: vault (temporary local file removed).${C.reset}\n`);
  }

  console.log(`${C.bold}Scanning local agent subscriptions (claude, codex, kimi, agy)...${C.reset}`);
  const subs = inspectAllAgents();
  for (const s of subs) {
    const tag = !s.installed ? `${C.dim}not installed${C.reset}` : (s.authenticated ? `${C.green}signed in${C.reset}` : `${C.yellow}needs login${C.reset}`);
    console.log(`  ${s.id.padEnd(7)} ${tag}  ${C.dim}${s.detail}${C.reset}`);
  }
  const doConnect = await askText('Connect available subscriptions now (wires secret-free MCP/skills)? [Y/n]', 'Y');
  if (!doConnect.toLowerCase().startsWith('n')) {
    for (const id of AGENT_IDS) {
      const s = subs.find((x) => x.id === id);
      if (!s?.installed) continue;
      let forceLogin = false;
      if (!s.authenticated) {
        const wantLogin = await askText(`  Sign in to ${id} now? [y/N]`, 'N');
        if (!wantLogin.toLowerCase().startsWith('y')) continue;
        forceLogin = true;
      }
      const res = await connectAgent(id, { forceLogin, skipLogin: !forceLogin, cloudCliPath });
      if (res.ok) console.log(`  ${C.green}✓${C.reset} ${id}: ${res.wired.detail}`);
      else console.log(`  ${C.red}✗${C.reset} ${id}: ${res.error}`);
    }
  }

  if (spawnDaemon) {
    await spawnDaemon(client, 1800);
    console.log(`\n${C.green}✓ Local 0600 RAM session daemon unlocked (30 min idle auto-lock).${C.reset}`);
  }
  return client;
}
