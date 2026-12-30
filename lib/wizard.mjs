import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { AGENT_IDS, agentDisplayName, connectAgent, inspectAllAgentsAsync } from './agents.mjs';
import { AgentCloudClient } from './client.mjs';
import { CIRCLE_RE, generatePassphrase, generateWallet, normalizeWallet } from './crypto.mjs';
import { formatOctRaw, parseOctRaw, resolveNetwork } from './networks.mjs';
import { AGENTS_PLAYBOOK_SLOT, buildAgentsPlaybook } from './playbook.mjs';
import { normalizePrivacyClass, Rpc } from './rpc.mjs';
import { ensureStateDir, getStateDir, loadLocalConfig, saveLocalConfig, saveWorkspaceConfig } from './session.mjs';
import { clearScreen, openPortal, promptPassword, renderOctraEmblem, setupChoices, startInlineSpinner } from './portal.mjs';
import { canDraw, clean, columns, fit, pad, theme, width, wrap } from './terminal.mjs';
import { agentRows, showTable } from './cli-output.mjs';

const t = theme();
function say(text, ink = s => s) {
  const lines = wrap(text, Math.min(78, columns() - 4));
  for (const line of lines) console.log('  ' + ink(line));
}
const heading = text => { console.log(''); say(t.star + '  ' + text, t.title); };
const ok = text => say(t.tick + '  ' + text, t.mint);
const rule = () => console.log('  ' + t.rule(Math.min(76, columns() - 4)) + '\n');

export function printPrivacyBriefing({ version = '' } = {}) {
  heading('octra / privacy' + (version ? '  v' + version : ''));
  for (const [name, detail] of [
    ['your Circle', 'Notes, handoffs and vault records are encrypted locally before writing to the chain. Slot and secret names are blinded.'],
    ['public activity', 'Addresses, transaction times, record counts and data sizes can be visible. Archiving does not erase blockchain history.'],
    ['shared context', 'Launching an agent shares decrypted notes and tasks with that agent. Keep credentials out of prompts, memory and handoffs.'],
    ['access policies', 'Secrets start as owner-only. Env-only passes values to a subprocess. Agent-readable allows agents to read them.'],
    ['signing', 'Agents can request a transfer or signature. Check the network, recipient and payload in approvals. Simulation coverage varies by operation.'],
    ['local session', 'Closing the interface leaves the agent session running until it expires. Use /lock in the workspace or octra lock from the shell.']
  ]) {
    console.log('');
    say(name, t.sky);
    say(detail);
  }
  console.log('');
}

function askText(question, def = '') {
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const suffix = (def ? ' ' + t.muted('[' + clean(def) + ']') : '') + ' ' + t.sky(t.arrow) + ' ';
    const compact = width(question) + width(suffix) + 12 > columns();
    if (compact) say(question);
    let answered = false;
    rl.once?.('close', () => { if (!answered) reject(new Error('setup cancelled')); });
    rl.once?.('SIGINT', () => rl.close());
    rl.question('  ' + (compact ? '' : question) + suffix, ans => {
      answered = true;
      rl.close();
      resolve(String(ans || '').trim() || def);
    });
  });
}

async function showGeneratedPassword(password) {
  if (canDraw()) process.stdout.write('\x1b[?1049h\x1b[2J\x1b[H');
  try {
    heading('save your workspace password');
    say('Store it in a password manager. For private scoped Circles, also save the Circle ID and encrypted V2: recovery vault shown after deployment.');
    console.log('');
    say(password, s => t.strong(t.gold(s)));
    console.log('');
    await askText('press enter once saved');
  } finally {
    if (canDraw()) process.stdout.write('\x1b[?1049l');
  }
}

function pendingWalletPath(networkId) {
  return path.join(getStateDir(), `pending-${networkId}.wallet.json`);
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

export async function seedStarterContexts(client, { cloudName = 'my octra workspace', handle = 'owner', networkId = 'devnet', circleId = '', privacyClass, rpcUrl = '', owner = '' } = {}) {
  const useCircle = circleId || client.circleId || '';
  const useRpc = rpcUrl || client.rpcUrl || '';
  const useOwner = owner || client.signer?.address || '';
  const resolvedPrivacy = privacyClass !== undefined ? privacyClass : (client?.privacyClass || 'scoped');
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
        '- read `agents.md` for full octra network, explorer, handoff, wallet, and terminal chat conventions.',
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
    },
    {
      slot: AGENTS_PLAYBOOK_SLOT,
      title: 'AGENTS.md workspace playbook',
      summary: 'shared octra, circle, explorer, handoff, approval, and terminal chat guide for all agents',
      tags: ['agents', 'playbook', 'pinned'],
      agent: handle,
      pin: true,
      expectedRev: 0,
      body: buildAgentsPlaybook({
        cloudName,
        networkId,
        rpcUrl: useRpc,
        circleId: useCircle,
        handle,
        owner: useOwner,
        privacyClass: resolvedPrivacy
      })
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
  const min = formatOctRaw(minRawBig);
  heading('fund your octra wallet');
  say(net.label, net.id === 'mainnet' ? t.gold : t.sky);
  say(address, t.title);
  console.log('');
  say('Send at least ' + min + ' OCT on ' + net.id + '. ' + net.recommended_fund_oct + ' OCT is recommended for setup and Circle writes.');
  if (net.id === 'mainnet') {
    say('Sending OCT   ' + net.docs.send, t.muted);
    say('Bridging      ' + net.docs.bridging, t.muted);
  }
  say('Deployment starts when funding is confirmed. Ctrl+C pauses setup.', t.muted);
  let last = '';
  while (true) {
    let text;
    try {
      const r = await rpc.call('octra_balance', [address], 2);
      if (r?.error && r.error.code !== 100) throw new Error('balance unavailable');
      const raw = BigInt(r?.result?.balance_raw || '0');
      if (raw >= minRawBig) {
        if (canDraw()) process.stdout.write('\r\x1b[K');
        ok(formatOctRaw(raw) + ' OCT confirmed on ' + net.id);
        return raw;
      }
      text = formatOctRaw(raw) + ' / ' + min + ' OCT  ' + t.dot + '  checking every 3s';
    } catch { text = 'balance unavailable  ' + t.dot + '  retrying in 3s'; }
    if (last !== text) {
      if (canDraw()) process.stdout.write('\r\x1b[K' + fit('  ' + t.sky(text), columns()));
      else say(text);
      last = text;
    }
    await new Promise(resolve => setTimeout(resolve, 3000));
  }
}

async function chooseSetup(version) {
  const compact = columns() < 61 || (process.stdout.rows || 24) < 21;
  console.log(renderOctraEmblem({
    version,
    subtitle: compact ? 'your agents and wallets' : 'your agents, wallets and shared memory',
    meta: compact ? '' : 'One encrypted Circle on Octra.'
  }).join('\n'));
  if (!compact) rule();
  for (const [i, [label, detail]] of setupChoices.entries()) {
    const left = t.sky(String(i + 1)) + '   ' + t.title(label);
    console.log('  ' + fit(compact ? left : pad(left, 27) + t.muted(detail), columns() - 3));
  }
  console.log('');
  say('Creating a Circle needs OCT. Use devnet for test funds.', t.muted);
  if (!compact) say('Agents receive shared notes. Keep private values in secrets.', t.muted);
  console.log('');
  return askText('choose', '1');
}

export async function runSetupWizard({ cloudCliPath, wasmPath, presetNetwork = '', presetRpc = '', privacyClass = 'scoped', spawnDaemon, version = '', forceRepl = false }) {
  const validatedPrivacy = normalizePrivacyClass(privacyClass);
  const interactive = canDraw() && !forceRepl;
  const modeAns = interactive
    ? await openPortal({ mode: 'setup', version, network: presetNetwork })
    : await chooseSetup(version);
  if (/^(3|demo|preview|explore)$/i.test(modeAns)) return null;
  const isJoin = modeAns === '2' || modeAns.toLowerCase().startsWith('j');
  if (!isJoin && !/^(1|create|new)$/i.test(modeAns)) throw new Error('choose 1, 2 or 3');
  if (interactive) heading(isJoin ? 'join a Circle' : 'create a workspace');
  ensureStateDir();

  let net;
  if (presetRpc || presetNetwork) {
    net = resolveNetwork({ network: presetNetwork, rpcUrl: presetRpc });
  } else {
    const netAns = await askText('1 devnet (test OCT)    2 mainnet (real OCT)', '1');
    net = resolveNetwork({ network: (netAns === '2' || netAns.toLowerCase().startsWith('m')) ? 'mainnet' : 'devnet' });
  }
  say(net.label, net.id === 'mainnet' ? t.gold : t.sky);
  if (net.custom_rpc) say(net.rpc_url, t.muted);

  let client;
  let circleId;

  if (isJoin) {
    await verifyRpcNetwork(new Rpc(net.rpc_url), net);
    circleId = await askText('Circle ID');
    if (!CIRCLE_RE.test(circleId)) throw new Error('invalid circle id');
    const handle = await askText('handle', 'owner');
    const vaultInput = await askText('encrypted recovery vault V2:... (optional for public Circles)', '');
    const password = await promptPassword('workspace password: ');
    say('unlocking workspace', t.muted);
    client = await AgentCloudClient.unlock({ rpcUrl: net.rpc_url, network: net.id, circleId, password, vaultV2: vaultInput, handle });
    const st = await client.getStatus();
    saveWorkspaceConfig({
      network: net.id,
      rpc_url: net.rpc_url,
      circle_id: client.circleId,
      ...(client.privacyClass ? { privacy_class: client.privacyClass } : {}),
      cloud_name: st.info?.name || '',
      handle: client.handle || handle,
      owner: st.meta.owner,
      ...(vaultInput ? { vault_v2: vaultInput } : {}),
      joined_at: new Date().toISOString(),
      setup_complete: true
    });
    ok('joined ' + (st.info?.name || 'octra workspace'));
  } else {
    const cloudName = await askText('workspace name', 'my octra workspace');
    const handle = await askText('owner handle (3 to 32 characters)', 'owner');

    let password = '';
    heading('workspace password');
    const pwMode = await askText('1 generate a password    2 enter my own', '1');
    if (pwMode === '1') {
      password = generatePassphrase();
      await showGeneratedPassword(password);
    } else {
      password = await promptPassword('choose workspace password (12+ chars): ');
      if (password.length < 12) throw new Error('password must be at least 12 characters');
      const confirm = await promptPassword('confirm workspace password: ');
      if (confirm !== password) throw new Error('passwords do not match');
    }

    heading('primary wallet / ' + net.id);
    const pPath = pendingWalletPath(net.id);
    let wallet = null;
    if (fs.existsSync(pPath)) {
      const existing = normalizeWallet(JSON.parse(fs.readFileSync(pPath, 'utf8')));
      say('A wallet is waiting for setup on ' + net.id + '.');
      say(existing.address, t.sky);
      const reuse = await askText('reuse this wallet? (y/n)', 'y');
      if (!reuse.toLowerCase().startsWith('n')) wallet = existing;
      else {
        const backup = pPath + '.' + Date.now();
        fs.renameSync(pPath, backup);
        say('Previous wallet retained at ' + backup, t.gold);
      }
    }
    if (!wallet) {
      const imp = await askText('1 generate a wallet    2 import a wallet file', '1');
      if (imp === '2') {
        const wPath = await askText('path to wallet json');
        wallet = normalizeWallet(JSON.parse(fs.readFileSync(wPath, 'utf8')));
      } else {
        wallet = generateWallet();
        fs.writeFileSync(pPath, JSON.stringify(wallet, null, 2) + '\n', { mode: 0o600 });
        say('Pending wallet saved at ' + pPath, t.muted);
      }
    }

    const rpc = new Rpc(net.rpc_url);
    const minRaw = BigInt(parseOctRaw(net.min_fund_oct, false));
    clearScreen();
    for (const ln of renderOctraEmblem({
      version,
      subtitle: `setup / ${net.id}`,
      meta: `${cloudName} / ${handle}`
    })) {
      console.log(ln);
    }
    await waitForFunding(rpc, wallet.address, minRaw, net);

    const deploySpin = startInlineSpinner('deploying your Circle');
    let deployed;
    try {
      deployed = await AgentCloudClient.deployNew({
        rpcUrl: net.rpc_url, network: net.id,
        wallet,
        wasmPath,
        password,
        privacyClass: validatedPrivacy,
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
    saveWorkspaceConfig({
      network: net.id,
      rpc_url: net.rpc_url,
      circle_id: circleId,
      privacy_class: deployed.privacy_class || validatedPrivacy,
      ...(deployed.vault_v2 ? { vault_v2: deployed.vault_v2 } : {}),
      cloud_name: cloudName,
      handle,
      owner: wallet.address,
      deployed_at: new Date().toISOString(),
      setup_complete: false,
      pending_setup_circle: circleId,
      pending_setup_network: net.id
    });
    if (fs.existsSync(pPath)) {
      try { fs.unlinkSync(pPath); } catch { say('Pending wallet file remains at ' + pPath, t.gold); }
    }
    ok(`Circle deployed (${deployed.privacy_class || validatedPrivacy})`);
    say('Save this Circle ID with your workspace password.');
    say(circleId, t.title);
    if (deployed.vault_v2 && (deployed.privacy_class || validatedPrivacy) !== 'public') {
      say('Private Circle recovery vault (password-encrypted, save for other devices):', t.muted);
      say(deployed.vault_v2, t.sky);
    }
    await seedStarterContexts(client, {
      cloudName,
      handle,
      networkId: net.id,
      rpcUrl: net.rpc_url,
      circleId,
      owner: wallet.address,
      privacyClass: deployed.privacy_class || validatedPrivacy
    });
    ok('shared memory ready');
  }

  const spin = startInlineSpinner('checking local agents');
  let subs;
  try { subs = await inspectAllAgentsAsync(); }
  finally { spin.stop(); }
  showTable('agents', agentRows(subs));
  const installed = subs.filter(s => s.installed);
  if (!installed.length) say('No agents installed. Use octra connect after installing an agent.', t.muted);
  if (installed.length && (await askText('connect installed agents now? (y/n)', 'y')).toLowerCase().startsWith('y')) {
    for (const id of AGENT_IDS) {
      const s = subs.find((x) => x.id === id);
      if (!s?.installed) continue;
      let forceLogin = false;
      if (!s.authenticated) {
        const wantLogin = await askText(`sign in to ${agentDisplayName(id)} now? (y/n)`, 'n');
        if (!wantLogin.toLowerCase().startsWith('y')) continue;
        forceLogin = true;
      }
      const res = await connectAgent(id, { forceLogin, skipLogin: !forceLogin, cloudCliPath });
      if (res.ok) ok('connected ' + agentDisplayName(id));
      else say(agentDisplayName(id) + ' / ' + res.error, t.rose);
    }
  }

  if (spawnDaemon) {
    await spawnDaemon(client, 1800);
    ok('agent session open / locks after 30 minutes of inactivity');
  }
  return client;
}
