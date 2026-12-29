import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { AGENT_IDS, agentDisplayName, connectAgent, inspectAllAgents } from './agents.mjs';
import { AgentCloudClient } from './client.mjs';
import { CIRCLE_RE, generatePassphrase, generateWallet, normalizeWallet } from './crypto.mjs';
import { formatOctRaw, NETWORKS, parseOctRaw, resolveNetwork } from './networks.mjs';
import { Rpc } from './rpc.mjs';
import { ensureStateDir, loadLocalConfig, saveLocalConfig, STATE_DIR } from './session.mjs';
import { clearScreen, promptPassword, renderOctraEmblem, startInlineSpinner } from './tui.mjs';

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m'
};

export function printPrivacyBriefing({ version = '' } = {}) {
  clearScreen();
  for (const ln of renderOctraEmblem({
    version,
    subtitle: 'your built-in octra wallet, intent engine, and encrypted onchain agent workspace',
    meta: 'zero backend servers · e2e3 encrypted · approval-gated agents'
  })) {
    console.log(ln);
  }
  console.log(`  ${C.dim}${'─'.repeat(72)}${C.reset}`);
  console.log('');
  console.log(`  ${C.bold}what this sets up${C.reset}`);
  console.log('    1. built-in octra wallet + intents: generates (or imports) your ed25519 octra');
  console.log('       address, deploys a private encrypted circle, and runs plain-english intents');
  console.log('       ("send 2 oct to ...", "call circle ...", "send 0.01 eth on base ...", "check balances").');
  console.log('    2. encrypted onchain workspace: one circle persists shared memory notes,');
  console.log('       cross-agent handoffs with epoch leases, policy-gated secrets, and promptable');
  console.log('       ethereum / base / arbitrum / sepolia / solana / octra wallets.');
  console.log('    3. approval-gated ai agents: connects claude code, codex, kimi, and antigravity via');
  console.log('       21 secret-free mcp tools over a local 0600 ram socket. every transfer, circle call,');
  console.log('       or signature is simulated first and requires your explicit approval in the tui.');
  console.log('');
  console.log(`  ${C.bold}privacy & security guarantees${C.reset}`);
  console.log(`    ${C.green}+${C.reset} encrypted client-side (e2e3 aes-256-gcm + aad): all memory notes,`);
  console.log('      titles, handoffs, checkpoints, secret values, and wallet private keys.');
  console.log(`    ${C.green}+${C.reset} hmac-blinded slot and secret names: project and secret names stay hidden onchain.`);
  console.log(`    ${C.green}+${C.reset} separate hkdf vault subkey + owner-only policy: agents see public addresses`);
  console.log('      and balances, never raw seeds or keys. unlock from any laptop with circle id + password.');
  console.log(`    ${C.yellow}!${C.reset} visible onchain: your octra address, tx epochs/timestamps, ciphertext sizes,`);
  console.log('      and record counts. chain history is immutable: use a strong unique password,');
  console.log('      and keep only small operating oct balances in this wallet (withdrawable anytime).');
  console.log('');
  console.log(`  ${C.dim}${'─'.repeat(72)}${C.reset}`);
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

export async function seedStarterContexts(client, { cloudName = 'my octra workspace', handle = 'owner', networkId = 'devnet', circleId = '' } = {}) {
  const useCircle = circleId || client.circleId || '';
  const starterSlots = [
    {
      slot: 'memory/charter',
      title: 'workspace operating charter',
      summary: 'working rules shared across claude code, codex, kimi, and antigravity',
      tags: ['memory', 'pinned'],
      agent: handle,
      pin: true,
      expectedRev: 0,
      body: [
        `# ${cloudName}: operating charter`,
        '',
        '- persist durable architectural decisions in `memory/decisions` and project state in `projects/<name>`.',
        '- pass multi-step tasks between `claude code`, `codex`, `kimi`, and `antigravity` via encrypted handoffs with epoch leases.',
        '- use natural-language intents (`octra do "..."` or mcp `cloud_intent`) for oct transfers, circle calls, and cross-chain ops with explicit owner approval.',
        '- store api keys, env bundles, and external chain wallets in the secrets vault (`octra secret` / `octra wallet`), never inside regular contexts.',
        '- use cas revisions (`expected_rev`) so concurrent agents never overwrite each other.'
      ].join('\n')
    },
    {
      slot: 'memory/decisions',
      title: 'decision log',
      summary: 'chronological encrypted engineering and operational decisions',
      tags: ['memory', 'decisions'],
      agent: handle,
      expectedRev: 0,
      body: `# decision log\n\n- ${new Date().toISOString().slice(0, 10)}: initialized encrypted octra workspace on ${networkId} (circle \`${useCircle}\`).\n`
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
  console.log(`${C.cyan}${C.bold}fund your octra wallet (${net.label.toLowerCase()})${C.reset}`);
  console.log(`  address : ${C.bold}${C.green}${address}${C.reset}`);
  console.log(`  minimum : ${C.bold}${minStr} oct${C.reset} (recommended ${net.recommended_fund_oct} oct for circle deploy, intents & writes)`);
  console.log(`  note    : this becomes your built-in "octra" wallet. funds stay 100% yours and withdrawable anytime.`);
  if (net.id === 'mainnet') {
    console.log('');
    console.log(`${C.bold}how to get & send mainnet oct:${C.reset}`);
    console.log(`  - role of oct & bridging : ${net.docs.overview}`);
    console.log(`  - bridge eth -> oct      : ${net.docs.bridging}`);
    console.log(`  - official octra client  : ${net.docs.client}`);
    console.log(`  - send from self-custody : ${net.docs.send}`);
  } else {
    console.log(`  - devnet rpc             : ${net.rpc_url}`);
    console.log(`  - send >= ${minStr} devnet oct to the address above to continue automatically.`);
  }
  console.log(`${C.dim}waiting for confirmed balance onchain (polling every 3s, press ctrl+c to pause and resume later)...${C.reset}`);

  while (true) {
    try {
      const r = await rpc.call('octra_balance', [address], 2);
      const raw = BigInt(r?.result?.balance_raw || '0');
      if (raw >= minRawBig) {
        console.log(`${C.green}✓ funding detected: ${formatOctRaw(raw)} oct confirmed on ${net.id}!${C.reset}\n`);
        return raw;
      }
      if (raw > 0n) {
        process.stdout.write(`\r  current balance: ${formatOctRaw(raw)} oct (waiting for >= ${minStr} oct)...   `);
      }
    } catch {}
    await new Promise((res) => setTimeout(res, 3000));
  }
}

export async function runSetupWizard({ cloudCliPath, wasmPath, presetNetwork = '', presetRpc = '', spawnDaemon, version = '' }) {
  ensureStateDir();
  printPrivacyBriefing({ version });

  const modeAns = await askText('setup mode: [1] create new octra workspace  [2] join existing circle', '1');
  const isJoin = modeAns === '2' || modeAns.toLowerCase().startsWith('j');

  let net;
  if (presetRpc || presetNetwork) {
    net = resolveNetwork({ network: presetNetwork, rpcUrl: presetRpc });
  } else {
    const netAns = await askText('network: [1] devnet (test oct)  [2] mainnet (real oct)', '1');
    net = resolveNetwork({ network: (netAns === '2' || netAns.toLowerCase().startsWith('m')) ? 'mainnet' : 'devnet' });
  }
  console.log(`  using ${C.bold}${net.label.toLowerCase()}${C.reset} (${net.rpc_url})\n`);

  let client;
  let circleId;

  if (isJoin) {
    await verifyRpcNetwork(new Rpc(net.rpc_url), net);
    circleId = await askText('circle id (oct...)');
    if (!CIRCLE_RE.test(circleId)) throw new Error('invalid circle id');
    const handle = await askText('handle', 'owner');
    const password = await promptPassword('workspace password: ');
    console.log('unlocking encrypted onchain vault and workspace keys...');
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
    console.log(`${C.green}✓ joined "${st.info?.name || 'octra workspace'}" (key_epoch=${client.keyEpoch})${C.reset}\n`);
  } else {
    const cloudName = await askText('workspace name', 'my octra workspace');
    const handle = await askText('owner handle (3-32 chars)', 'owner');

    let password = '';
    const pwMode = await askText('password: [1] auto-generate strong 24-char passphrase  [2] enter my own', '1');
    if (pwMode === '1') {
      password = generatePassphrase();
      console.log('');
      console.log(`${C.yellow}${C.bold}save this workspace password in your password manager now:${C.reset}`);
      console.log(`  ${C.bold}${C.green}${password}${C.reset}`);
      console.log(`${C.dim}it is never sent to any server and cannot be recovered if lost.${C.reset}`);
      await askText('press enter once you have saved your password');
    } else {
      password = await promptPassword('choose workspace password (12+ chars): ');
      if (password.length < 12) throw new Error('password must be at least 12 characters');
      const confirm = await promptPassword('confirm workspace password: ');
      if (confirm !== password) throw new Error('passwords do not match');
    }

    const pPath = pendingWalletPath(net.id);
    let wallet = null;
    if (fs.existsSync(pPath)) {
      const existing = normalizeWallet(JSON.parse(fs.readFileSync(pPath, 'utf8')));
      const reuse = await askText(`found saved pending ${net.id} wallet ${existing.address}. reuse it? [y/n]`, 'y');
      if (!reuse.toLowerCase().startsWith('n')) wallet = existing;
    }
    if (!wallet) {
      const imp = await askText('wallet: [1] generate fresh octra wallet  [2] import existing wallet json path', '1');
      if (imp === '2') {
        const wPath = await askText('path to wallet json');
        wallet = normalizeWallet(JSON.parse(fs.readFileSync(wPath, 'utf8')));
      } else {
        wallet = generateWallet();
        fs.writeFileSync(pPath, JSON.stringify(wallet, null, 2) + '\n', { mode: 0o600 });
        console.log(`${C.green}✓ generated fresh ed25519 octra wallet (backed up temporarily at ${pPath}, chmod 0600)${C.reset}`);
      }
    }

    const rpc = new Rpc(net.rpc_url);
    const minRaw = BigInt(parseOctRaw(net.min_fund_oct, false));
    clearScreen();
    for (const ln of renderOctraEmblem({
      version,
      subtitle: `onboarding · step 2 of 3 · fund your ${net.id} wallet`,
      meta: `${cloudName} · handle ${handle}`
    })) {
      console.log(ln);
    }
    await waitForFunding(rpc, wallet.address, minRaw, net);

    const deploySpin = startInlineSpinner('deploying octra circle (wasm_v1) onchain and encrypting your workspace...');
    let deployed;
    try {
      deployed = await AgentCloudClient.deployNew({
        rpcUrl: net.rpc_url,
        wallet,
        wasmPath,
        password,
        name: cloudName,
        description: 'encrypted octra circle for intents, shared memory, handoffs, secrets, and multi-chain wallets',
        handle,
        ownerLabel: handle
      });
    } finally {
      deploySpin.stop();
    }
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
    console.log(`${C.green}✓ deployed circle ${circleId}${C.reset}`);

    console.log('seeding starter memory slots (memory/charter, memory/decisions)...');
    await seedStarterContexts(client, { cloudName, handle, networkId: net.id, circleId });
    console.log(`${C.green}✓ workspace ready! your primary octra wallet is encrypted onchain in v2: vault (temporary local file removed).${C.reset}\n`);
  }

  console.log(`${C.bold}scanning local agent subscriptions (claude code, codex, kimi, antigravity)...${C.reset}`);
  const subs = inspectAllAgents();
  for (const s of subs) {
    const tag = !s.installed ? `${C.dim}not installed${C.reset}` : (s.authenticated ? `${C.green}signed in${C.reset}` : `${C.yellow}needs login${C.reset}`);
    console.log(`  ${agentDisplayName(s.id).padEnd(13)} ${tag}  ${C.dim}${s.detail}${C.reset}`);
  }
  const doConnect = await askText('connect available subscriptions now (wires 21 secret-free mcp tools / kimi skill)? [y/n]', 'y');
  if (!doConnect.toLowerCase().startsWith('n')) {
    for (const id of AGENT_IDS) {
      const s = subs.find((x) => x.id === id);
      if (!s?.installed) continue;
      let forceLogin = false;
      if (!s.authenticated) {
        const wantLogin = await askText(`  sign in to ${agentDisplayName(id)} now? [y/n]`, 'n');
        if (!wantLogin.toLowerCase().startsWith('y')) continue;
        forceLogin = true;
      }
      const res = await connectAgent(id, { forceLogin, skipLogin: !forceLogin, cloudCliPath });
      if (res.ok) console.log(`  ${C.green}✓${C.reset} ${agentDisplayName(id)}: ${res.wired.detail}`);
      else console.log(`  ${C.red}✗${C.reset} ${agentDisplayName(id)}: ${res.error}`);
    }
  }

  if (spawnDaemon) {
    await spawnDaemon(client, 1800);
    console.log(`\n${C.green}✓ local 0600 ram session daemon unlocked (30 min idle auto-lock).${C.reset}`);
  }
  return client;
}
