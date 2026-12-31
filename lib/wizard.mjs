import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { adapterAccessPolicy } from './access.mjs';
import { AGENT_IDS, agentDisplayName, connectAgent, inspectAllAgentsAsync } from './agents.mjs';
import { AgentCloudClient } from './client.mjs';
import { CIRCLE_RE, createVaultV2, generatePassphrase, generateWallet, normalizeWallet } from './crypto.mjs';
import { formatOctRaw, parseOctRaw, resolveNetwork } from './networks.mjs';
import { AGENTS_PLAYBOOK_SLOT, buildAgentsPlaybook } from './playbook.mjs';
import {
  buildRecoveryRecord,
  copySingleFieldToClipboard,
  defaultRecoveryPath,
  readRecoveryFile,
  savePasswordToKeychain,
  verifyRecoveryRestore,
  writeRecoveryFile
} from './recovery.mjs';
import { resolvePrivacyForNetwork, Rpc, Signer } from './rpc.mjs';
import { fetchExternalBalance } from './wallets.mjs';
import { ensureStateDir, loadLocalConfig, saveLocalConfig, saveWorkspaceConfig } from './session.mjs';
import {
  clearSetupState,
  defaultSetupSteps,
  estimateSetupFees,
  loadSetupState,
  reconcileSetupState,
  remainingSetupFees,
  requiredSetupSteps,
  saveSetupState,
  setupStatePath
} from './setup-state.mjs';
import { clearScreen, openPortal, portalSelect, promptPassword, renderOctraEmblem, setupChoices, startInlineSpinner } from './portal.mjs';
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

export function privacyDisplayLabel(privacyClass) {
  const p = String(privacyClass || '').trim().toLowerCase();
  if (p === 'public') return 'public circle · encrypted contents';
  if (p === 'sealed') return 'sealed circle · encrypted contents';
  if (p === 'scoped') return 'scoped circle · encrypted contents';
  return 'encrypted circle';
}

export function printPrivacyBriefing({ version = '' } = {}) {
  heading('octra / privacy' + (version ? '  v' + version : ''));
  for (const [name, detail] of [
    ['your circle', 'notes, decisions, handoffs, and vault records are end-to-end encrypted (AES-256-GCM) locally before writing onchain. slot and secret names are HMAC-blinded.'],
    ['public activity', 'your octra address, circle ID, handle, transaction times, record counts, and ciphertext sizes can be visible onchain. chain history is immutable.'],
    ['recovery & password', 'octra cannot recover your circle ID or password. save your password separately from the recovery file (.octra.json) and test both before leaving this device.'],
    ['circle-only agents', 'agents default to circle-only mode with local file and shell tools off. unsupported agents are blocked before dispatch until you explicitly allow local tools or attach a folder with /dir.'],
    ['shared context', 'chat stays on this device unless you enable paid circle sync with /chat sync. providers see the turns and notes you send. keep secrets in the vault (/secret).'],
    ['access policies', 'secrets start as owner-only. env-only passes values to a subprocess via octra exec. agent-readable allows agents to read them.'],
    ['signing', 'agents can propose a transfer or signature, never broadcast unilaterally. review the network, recipient, and payload before confirming.'],
    ['local session', 'closing the interface leaves the agent session unlocked until timeout (30m default). use /lock in the workspace or octra lock from the shell.']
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

async function chooseMenu({
  interactive,
  title,
  subtitle = '',
  body = [],
  fields = [],
  choices = [],
  initial = 0,
  version = '',
  network = '',
  allowBack = false
}) {
  const opts = choices.filter(Boolean);
  if (interactive) {
    return portalSelect({ title, subtitle, body, fields, choices: opts, initial, version, network, allowBack });
  }
  heading(title);
  if (subtitle) say(subtitle, t.muted);
  for (const para of body) {
    if (!para) console.log('');
    else say(para);
  }
  if (fields.length) {
    console.log('');
    for (const [k, v] of fields) {
      if (v === undefined || v === null || v === '') continue;
      say(`${k}: ${v}`);
    }
  }
  console.log('');
  for (let i = 0; i < opts.length; i++) {
    const c = opts[i];
    const line = `${i + 1}  ${c.label}${c.hint ? '  (' + c.hint + ')' : ''}`;
    say(line, i === initial ? t.title : s => s);
  }
  const ans = await askText('choose', String(initial + 1));
  const num = Number(ans);
  if (Number.isInteger(num) && num >= 1 && num <= opts.length) return opts[num - 1].value;
  const hit = opts.find(c => String(c.value).toLowerCase() === ans.toLowerCase() || c.label.toLowerCase().startsWith(ans.toLowerCase()));
  return hit ? hit.value : opts[initial].value;
}

async function showGeneratedPassword(password, { interactive = false, version = '', network = '' } = {}) {
  let copiedNote = '';
  while (true) {
    const action = await chooseMenu({
      interactive,
      version,
      network,
      title: 'save your workspace password',
      subtitle: 'octra cannot recover your circle ID or password. save this separately from the recovery file.',
      body: [
        copiedNote || 'store this password in your password manager before continuing. test both your password and recovery file before leaving this device.'
      ],
      fields: [['workspace password', password]],
      choices: [
        { value: 'continue', label: 'i saved this password, continue', hint: 'proceed to wallet setup' },
        { value: 'copy', label: 'copy password to clipboard', hint: 'copies password only (single field)' }
      ],
      initial: 0
    });
    if (action === 'copy') {
      const res = copySingleFieldToClipboard(password);
      copiedNote = res.ok
        ? 'password copied to your system clipboard (' + res.method + '). save it separately from your recovery file.'
        : 'clipboard unavailable (' + res.error + '). write down or copy the password shown below.';
      continue;
    }
    return;
  }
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

export async function seedStarterContexts(client, {
  cloudName = 'my octra workspace',
  handle = 'owner',
  networkId = 'devnet',
  circleId = '',
  privacyClass,
  rpcUrl = '',
  owner = '',
  onProgress = null
} = {}) {
  const useCircle = circleId || client.circleId || '';
  const useRpc = rpcUrl || client.rpcUrl || '';
  const useOwner = owner || client.signer?.address || '';
  const resolvedPrivacy = privacyClass !== undefined ? privacyClass : (client?.privacyClass || (networkId === 'mainnet' ? 'public' : 'scoped'));
  const starterSlots = [
    {
      slot: 'memory/charter',
      title: 'workspace operating charter',
      summary: 'working rules shared across connected agents',
      tags: ['memory', 'pinned'],
      agent: handle,
      pin: true,
      expectedRev: 0,
      body: [
        `# ${cloudName}: operating charter`,
        '',
        '- read `agents.md` for octra network, explorer, handoff, wallet, and circle-only workspace rules.',
        '- persist durable architectural decisions in `memory/decisions` and project state in `projects/<name>`.',
        '- pass multi-step work between agents via encrypted handoffs with clear `done when:` criteria and verifiable evidence.',
        '- use guided transfers (`/send`) or `cloud_intent` for OCT and cross-chain ops with explicit owner approval.',
        '- store API keys, env bundles, and external chain wallets in the vault (`/secret` / `/wallets`), never inside regular notes or chat.',
        '- use CAS revisions (`expected_rev`) so concurrent agents never overwrite each other.'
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
      title: 'agents.md workspace playbook',
      summary: 'shared octra, circle, explorer, handoff, approval, and scope guide for all agents',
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
  let savedCount = 0;
  const total = starterSlots.length;
  for (let i = 0; i < total; i++) {
    const item = starterSlots[i];
    let existing = null;
    if (typeof client.getContext === 'function') {
      try { existing = await client.getContext(item.slot); } catch {}
    }
    if (existing) {
      savedCount += 1;
      onProgress?.({ index: i + 1, total, slot: item.slot, status: 'existing' });
      continue;
    }
    onProgress?.({ index: i + 1, total, slot: item.slot, status: 'writing' });
    await client.putContext(item);
    savedCount += 1;
    onProgress?.({ index: i + 1, total, slot: item.slot, status: 'saved' });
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
  return { saved: savedCount, total };
}

async function runMainnetFundingMenu({ address, min, recommendedOct, net, interactive, version }) {
  let note = '';
  let evmInfo = null;
  const bridgeUrl = net.docs.bridge;
  while (true) {
    const action = await chooseMenu({
      interactive,
      version,
      network: net.id,
      title: 'fund your octra wallet',
      subtitle: 'send at least ' + min + ' OCT (' + recommendedOct + ' OCT recommended) or bridge wOCT from ethereum.',
      body: [
        note || 'deployment starts only after OCT arrives and you review fees and confirm.'
      ],
      fields: [
        ['network', net.label],
        ['octra address', address],
        ['minimum required', min + ' OCT (' + recommendedOct + ' OCT recommended)'],
        ['bridge app', bridgeUrl],
        ['sending guide', net.docs.send],
        ...(evmInfo ? [['checked wallet', evmInfo]] : [])
      ],
      choices: [
        { value: 'wait', label: 'wait for OCT arrival', hint: 'poll balance every 3s until funded' },
        { value: 'bridge', label: 'bridge from ethereum (wOCT -> OCT)', hint: 'official bridge steps + optional ETH/Base balance check' },
        { value: 'copy', label: 'copy octra address', hint: 'single field to system clipboard' },
        { value: 'pause', label: 'pause setup', hint: 'wallet stays saved locally; resume anytime' }
      ],
      initial: 0
    });
    if (action === 'pause') throw new Error('setup paused before funding');
    if (action === 'copy') {
      const r = copySingleFieldToClipboard(address);
      note = r.ok ? 'octra address copied (' + r.method + ').' : 'clipboard unavailable: ' + r.error;
      continue;
    }
    if (action === 'wait') return;
    let bridgeNote = '';
    while (true) {
      const bAct = await chooseMenu({
        interactive,
        version,
        network: net.id,
        title: 'bridge wOCT -> OCT on mainnet',
        subtitle: 'bridge wOCT from ethereum directly to your new octra wallet address.',
        body: [
          bridgeNote || '1. open the official bridge app with your ethereum wallet. 2. enter the octra destination address below and bridge at least ' + recommendedOct + ' OCT. 3. return here to wait for arrival.'
        ],
        fields: [
          ['target octra address', address],
          ['bridge app', bridgeUrl],
          ['bridging docs', net.docs.bridging],
          ['contract addresses', net.docs.contracts],
          ...(evmInfo ? [['checked wallet', evmInfo]] : [])
        ],
        choices: [
          { value: 'wait', label: 'i bridged or sent OCT, wait for arrival', hint: 'start polling your octra balance' },
          { value: 'check_evm', label: 'check an ethereum / base address balance', hint: 'read-only check; no private key needed' },
          { value: 'copy', label: 'copy target octra address', hint: 'paste as destination in bridge.octra.org' },
          { value: 'back', label: 'back to funding options', hint: '' }
        ],
        initial: 0
      });
      if (bAct === 'back') break;
      if (bAct === 'wait') return;
      if (bAct === 'copy') {
        const r = copySingleFieldToClipboard(address);
        bridgeNote = r.ok ? 'target octra address copied (' + r.method + ').' : 'clipboard unavailable: ' + r.error;
        continue;
      }
      if (bAct === 'check_evm') {
        const chainId = await chooseMenu({
          interactive,
          version,
          network: net.id,
          title: 'choose EVM chain to inspect (read-only)',
          choices: [
            { value: 'evm', label: 'ethereum mainnet (required for wOCT bridge)', hint: 'check ETH gas balance on chain ID 1' },
            { value: 'base', label: 'base mainnet (informational only)', hint: 'not used by ethereum wOCT bridge' }
          ],
          initial: 0
        });
        const addrInput = await askText('ethereum / base address (0x..., public address only)');
        if (!/^0x[0-9a-fA-F]{40}$/.test(addrInput)) {
          bridgeNote = 'invalid EVM address (expected 0x followed by 40 hex characters).';
          continue;
        }
        const spin = startInlineSpinner('checking ' + chainId + ' balance');
        try {
          const bal = await fetchExternalBalance({ chain: chainId, address: addrInput });
          spin.stop();
          const noteSuffix = chainId === 'base' ? ' (base balance only; bridge requires ethereum mainnet ETH + wOCT)' : '';
          evmInfo = `${chainId === 'evm' ? 'ethereum' : 'base'} ${addrInput.slice(0, 10)}...${addrInput.slice(-6)} · ${bal.balance} ${bal.unit}${noteSuffix}`;
          bridgeNote = `checked ${evmInfo}.`;
        } catch (err) {
          spin.stop();
          bridgeNote = 'could not check balance: ' + (err.message || err);
        }
      }
    }
  }
}

function recommendedFundingOct(net, minRawBig) {
  const recRaw = BigInt(parseOctRaw(net.recommended_fund_oct));
  return recRaw > minRawBig ? net.recommended_fund_oct : formatOctRaw(minRawBig);
}

async function waitForFunding(rpc, address, minRawBig, net, { interactive = false, version = '' } = {}) {
  await verifyRpcNetwork(rpc, net);
  const min = formatOctRaw(minRawBig);
  const recommendedOct = recommendedFundingOct(net, minRawBig);
  try {
    const probe = await rpc.call('octra_balance', [address], 2);
    const initialRaw = BigInt(probe?.result?.balance_raw || '0');
    if (initialRaw >= minRawBig) {
      ok(formatOctRaw(initialRaw) + ' OCT already available on ' + net.id);
      return initialRaw;
    }
  } catch {}
  if (interactive && net.id === 'mainnet') {
    await runMainnetFundingMenu({ address, min, recommendedOct, net, interactive, version });
  }
  heading('fund your octra wallet');
  say(net.label, net.id === 'mainnet' ? t.gold : t.sky);
  say(address, t.title);
  console.log('');
  say('send at least ' + min + ' OCT on ' + net.id + '. ' + recommendedOct + ' OCT is recommended for setup and circle writes.');
  if (net.id === 'mainnet') {
    say('sending OCT   ' + net.docs.send, t.muted);
    say('bridge app    ' + net.docs.bridge, t.muted);
    say('bridging      ' + net.docs.bridging, t.muted);
  }
  say('when funding is confirmed, you will review fees and confirm before deployment starts. ctrl+c pauses setup.', t.muted);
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
    meta: compact ? '' : 'one encrypted circle on octra.'
  }).join('\n'));
  if (!compact) rule();
  for (const [i, [label, detail]] of setupChoices.entries()) {
    const left = t.sky(String(i + 1)) + '   ' + t.title(label);
    console.log('  ' + fit(compact ? left : pad(left, 29) + t.muted(detail), columns() - 3));
  }
  console.log('');
  say('creating a circle needs OCT. use devnet for test funds.', t.muted);
  if (!compact) say('agents start in circle-only mode. keep secrets in the vault.', t.muted);
  console.log('');
  return askText('choose', '1');
}

function expandHomePath(rawPath) {
  const s = String(rawPath || '').trim();
  if (s === '~') return os.homedir();
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2));
  return s;
}

async function runRecoveryExportFlow({ recovery, recoveryPath, password, net, interactive, version }) {
  let verifiedMsg = '';
  let statusNote = '';
  while (true) {
    const action = await chooseMenu({
      interactive,
      version,
      network: net.id,
      title: 'workspace ready · save recovery file',
      subtitle: 'octra cannot recover your circle ID or password. store the recovery file separately from your password and test both.',
      body: [
        verifiedMsg || statusNote || 'the recovery file contains your network, circle ID, handle, and password-encrypted wallet vault (no plaintext password or keys).'
      ],
      fields: [
        ['network', net.label],
        ['privacy', privacyDisplayLabel(recovery.privacy_class)],
        ['circle ID', recovery.circle_id],
        ['public handle', recovery.handle],
        ['recovery file', recoveryPath],
        ['verified', verifiedMsg ? 'yes (read-only restore passed)' : 'not tested yet']
      ],
      choices: [
        ...(!verifiedMsg ? [{ value: 'verify', label: 'verify recovery file now', hint: 'read-only restore check on ' + net.id }] : []),
        { value: 'continue', label: verifiedMsg ? 'continue' : 'continue without verifying', hint: 'proceed to optional starter notes' },
        ...(process.platform === 'darwin' ? [{ value: 'keychain', label: 'save circle ID + password to macOS keychain', hint: 'locked by macOS auth; saves under service octra-cli' }] : []),
        { value: 'copy_circle', label: 'copy circle ID', hint: 'copies circle ID only (single field)' },
        { value: 'copy_path', label: 'copy recovery file path', hint: 'copies path only (single field)' }
      ],
      initial: 0
    });
    if (action === 'keychain') {
      const kc = savePasswordToKeychain({
        network: net.id,
        circleId: recovery.circle_id,
        password,
        label: 'octra-' + net.id
      });
      statusNote = kc.ok
        ? `saved to macOS keychain (service "${kc.service}", account "${kc.account}"). view in keychain access or passwords with macOS auth.`
        : 'macOS keychain unavailable: ' + kc.error;
      continue;
    }
    if (action === 'copy_circle') {
      const r = copySingleFieldToClipboard(recovery.circle_id);
      statusNote = r.ok ? 'circle ID copied (' + r.method + '). keep it with your recovery file, separate from your password.' : 'clipboard unavailable: ' + r.error;
      continue;
    }
    if (action === 'copy_path') {
      const r = copySingleFieldToClipboard(recoveryPath);
      statusNote = r.ok ? 'recovery file path copied (' + r.method + ').' : 'clipboard unavailable: ' + r.error;
      continue;
    }
    if (action === 'verify') {
      const spin = startInlineSpinner('verifying recovery file on ' + net.id);
      try {
        const res = await verifyRecoveryRestore({ recovery: readRecoveryFile(recoveryPath), password, rpcUrl: net.rpc_url,
          expectedOwner: recovery.owner, expectedCircleId: recovery.circle_id });
        spin.stop();
        verifiedMsg = `recovery verified on ${res.network}: circle ${res.circle_id} unlocked as ${res.owner}.`;
        statusNote = '';
      } catch (err) {
        spin.stop();
        statusNote = 'verification failed: ' + (err.message || err);
      }
      continue;
    }
    return;
  }
}

async function runStarterNotesFlow(client, { cloudName, handle, net, circleId, owner, privacyClass, feeInfo, interactive, version }) {
  let attemptNote = '';
  while (true) {
    const choice = await chooseMenu({
      interactive,
      version,
      network: net.id,
      title: 'optional starter notes',
      subtitle: 'your circle is already live and usable without starter notes.',
      body: [
        attemptNote || 'save 3 encrypted notes (memory/charter, memory/decisions, agents.md) so every device and agent shares your operating charter and decision log.'
      ],
      fields: [
        ['starter notes', '3 encrypted circle writes (memory/charter, memory/decisions, agents.md)'],
        ['estimated fee', feeInfo?.starter_notes_oct ? '~' + feeInfo.starter_notes_oct + ' OCT' : '~0.003 OCT'],
        ['if skipped', 'built-in defaults remain active; save anytime with /playbook or /memory new']
      ],
      choices: [
        { value: 'seed', label: attemptNote ? 'retry remaining starter notes' : 'save 3 starter notes', hint: 'writes encrypted charter, decisions, and agents.md' },
        { value: 'skip', label: 'skip for now', hint: 'enter workspace immediately (0 OCT)' }
      ],
      initial: 0
    });
    if (choice === 'skip') return;
    try {
      const res = await seedStarterContexts(client, {
        cloudName,
        handle,
        networkId: net.id,
        rpcUrl: net.rpc_url,
        circleId,
        owner,
        privacyClass,
        onProgress: ({ index, total, slot, status }) => {
          if (status === 'saved') ok(`[${index}/${total}] saved ${slot}`);
          else if (status === 'existing') ok(`[${index}/${total}] ${slot} already present`);
        }
      });
      ok(`starter notes ready (${res.saved}/${res.total})`);
      return;
    } catch (err) {
      attemptNote = `circle ready, but a starter note write did not finish (${err.message || err}). retry remaining notes or skip into the workspace.`;
    }
  }
}

export async function runSetupWizard({
  cloudCliPath,
  wasmPath,
  presetNetwork = '',
  presetRpc = '',
  privacyClass = '',
  privacyExplicit = false,
  localVault = false,
  includeOwnerWrap = false,
  spawnDaemon,
  version = '',
  forceRepl = false
}) {
  const interactive = canDraw() && !forceRepl;
  const modeAns = interactive
    ? await openPortal({ mode: 'setup', version, network: presetNetwork })
    : await chooseSetup(version);
  if (/^(3|demo|preview|explore)$/i.test(modeAns)) return null;
  const isJoin = modeAns === '2' || modeAns.toLowerCase().startsWith('j') || modeAns.toLowerCase().startsWith('r');
  if (!isJoin && !/^(1|create|new)$/i.test(modeAns)) throw new Error('choose 1, 2 or 3');
  ensureStateDir();

  let client;
  let circleId;

  if (isJoin) {
    const restoreMode = await chooseMenu({
      interactive,
      version,
      network: presetNetwork,
      title: 'restore or join a circle',
      subtitle: 'open your encrypted circle on this device.',
      body: [
        'carries over from circle: encrypted memory notes, decisions, handoffs, secrets, vault wallets, and your primary octra wallet.',
        'open /chat sync on this device to join a synced chat. unsynced turns, agent logins, /dir access and scheduled tasks stay on the previous device.'
      ],
      choices: [
        { value: 'recovery', label: 'restore from recovery file (.octra.json)', hint: 'recommended · verifies network, owner, and circle' },
        { value: 'manual', label: 'manual join with circle ID + password', hint: 'choose network and enter circle ID manually' }
      ],
      initial: 0
    });

    if (restoreMode === 'recovery') {
      const rawPath = await askText('path to recovery file (.octra.json)');
      const filePath = path.resolve(expandHomePath(rawPath));
      const recovery = readRecoveryFile(filePath);
      const net = resolveNetwork({ network: presetNetwork || recovery.network, rpcUrl: presetRpc || '' });
      if (net.id !== recovery.network) {
        throw new Error(`recovery file is for ${recovery.network}, not ${net.id}`);
      }
      await verifyRpcNetwork(new Rpc(net.rpc_url), net);
      const password = await promptPassword('workspace password: ');
      const spin = startInlineSpinner('verifying recovery file and unlocking ' + net.id);
      let verified;
      try {
        verified = await verifyRecoveryRestore({ recovery, password, rpcUrl: net.rpc_url });
        spin.stop();
      } catch (err) {
        spin.stop();
        throw err;
      }
      client = verified.client;
      circleId = verified.circle_id;
      saveWorkspaceConfig({
        network: net.id,
        rpc_url: net.rpc_url,
        circle_id: client.circleId,
        ...(client.privacyClass ? { privacy_class: client.privacyClass } : (recovery.privacy_class ? { privacy_class: recovery.privacy_class } : {})),
        cloud_name: verified.status?.info?.name || '',
        handle: client.handle || recovery.handle,
        owner: verified.owner,
        ...(recovery.vault_v2 ? { vault_v2: recovery.vault_v2 } : {}),
        joined_at: new Date().toISOString(),
        setup_complete: true
      });
      ok('restored ' + (verified.status?.info?.name || 'octra workspace') + ' on ' + net.id);
    } else {
      let net;
      if (presetRpc || presetNetwork) {
        net = resolveNetwork({ network: presetNetwork, rpcUrl: presetRpc });
      } else {
        const pickedNet = await chooseMenu({
          interactive,
          version,
          title: 'choose network',
          subtitle: 'select the network where your circle was created.',
          choices: [
            { value: 'devnet', label: 'devnet (test OCT)', hint: 'free test network · scoped circle default' },
            { value: 'mainnet', label: 'mainnet (real OCT)', hint: 'production network · public circle' }
          ],
          initial: 0
        });
        net = resolveNetwork({ network: pickedNet });
      }
      await verifyRpcNetwork(new Rpc(net.rpc_url), net);
      circleId = await askText('circle ID');
      if (!CIRCLE_RE.test(circleId)) throw new Error('invalid circle ID');
      const handle = await askText('handle', 'owner');
      const vaultInput = await askText('encrypted recovery vault V2:... (optional for public circles)', '');
      const password = await promptPassword('workspace password: ');
      const spin = startInlineSpinner('unlocking workspace on ' + net.id);
      try {
        client = await AgentCloudClient.unlock({ rpcUrl: net.rpc_url, network: net.id, circleId, password, vaultV2: vaultInput, handle });
        spin.stop();
      } catch (err) {
        spin.stop();
        throw err;
      }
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
    }
  } else {
    let net;
    if (presetRpc || presetNetwork) {
      net = resolveNetwork({ network: presetNetwork, rpcUrl: presetRpc });
    } else {
      const pickedNet = await chooseMenu({
        interactive,
        version,
        title: 'choose network',
        subtitle: 'devnet uses test OCT. mainnet uses real OCT.',
        choices: [
          { value: 'devnet', label: 'devnet (test OCT)', hint: 'scoped circle · encrypted contents', note: 'best for trying out octra with test funds.' },
          { value: 'mainnet', label: 'mainnet (real OCT)', hint: 'public circle · encrypted contents', note: 'real OCT. mainnet circle code is public; notes, handoffs, secrets, and vault keys remain encrypted client-side.' }
        ],
        initial: 0
      });
      net = resolveNetwork({ network: pickedNet });
    }

    const resolvedPrivacy = resolvePrivacyForNetwork(privacyClass, net.id, {
      explicit: Boolean(privacyExplicit || privacyClass)
    });
    const rpc = new Rpc(net.rpc_url);
    await verifyRpcNetwork(rpc, net);

    let setupState = loadSetupState(net.id);
    let resuming = false;
    let reconciled = null;

    if (setupState?.wallet) {
      while (true) {
        const spin = startInlineSpinner('checking existing setup on ' + net.id);
        try {
          reconciled = await reconcileSetupState({ rpc, signer: new Signer(rpc, setupState.wallet), state: setupState });
          setupState = reconciled.state;
          saveSetupState(net.id, setupState);
          spin.stop();
        } catch (err) {
          spin.stop();
          throw err;
        }

        if (reconciled.action === 'wait_receipt') {
          const waitChoice = await chooseMenu({
            interactive,
            version,
            network: net.id,
            title: 'checking setup / ' + reconciled.pending_step,
            subtitle: 'waiting for a receipt. no new transaction will be sent.',
            fields: [
              ['network', net.label],
              ['wallet', setupState.wallet.address],
              ['balance', reconciled.balance_oct != null ? reconciled.balance_oct + ' OCT' : 'unavailable'],
              ['pending tx', reconciled.pending_tx],
              ['receipt status', reconciled.summary]
            ],
            choices: [
              { value: 'recheck', label: 'check receipt again', hint: 'query onchain receipt without spending OCT' },
              { value: 'pause', label: 'pause setup', hint: 'exit safely and keep setup state saved' }
            ],
            initial: 0
          });
          if (waitChoice === 'recheck') continue;
          throw new Error('setup paused while waiting for deployment receipt');
        }

        const resumeChoice = await chooseMenu({
          interactive,
          version,
          network: net.id,
          title: 'existing setup found on ' + net.id,
          subtitle: reconciled.summary,
          fields: [
            ['network', net.label],
            ['wallet', setupState.wallet.address],
            ['balance', reconciled.balance_oct != null ? reconciled.balance_oct + ' OCT' : 'unavailable'],
            ['confirmed steps', `${reconciled.confirmed_count} of ${reconciled.total_steps || 4}`],
            ...(setupState.circle_id ? [['circle ID', setupState.circle_id]] : []),
            ...(setupState.cloud_name ? [['workspace', setupState.cloud_name]] : []),
            ...(setupState.handle ? [['public handle', setupState.handle]] : [])
          ],
          choices: [
            { value: 'resume', label: 'resume with this wallet', hint: `keeps wallet and ${reconciled.confirmed_count} confirmed step(s)` },
            { value: 'fresh', label: 'start over with a new wallet', hint: 'archives previous wallet backup safely' },
            { value: 'pause', label: 'pause setup', hint: 'exit without changes' }
          ],
          initial: 0
        });
        if (resumeChoice === 'pause') throw new Error('setup paused');
        if (resumeChoice === 'resume') {
          resuming = true;
        } else {
          const backupPath = setupStatePath(net.id) + '.bak-' + Date.now();
          fs.writeFileSync(backupPath, JSON.stringify(setupState, null, 2) + '\n', { mode: 0o600 });
          clearSetupState(net.id);
          setupState = null;
          say('previous wallet backup retained at ' + backupPath, t.gold);
        }
        break;
      }
    }

    const effectiveIncludeOwnerWrap = Boolean(includeOwnerWrap || (resuming && setupState?.include_owner_wrap));
    const effectiveLocalVault = Boolean(localVault || (resuming && setupState?.local_vault));
    const setupOpts = { include_owner_wrap: effectiveIncludeOwnerWrap, local_vault: effectiveLocalVault };
    const reqStepNames = requiredSetupSteps(setupOpts);
    const feeInfo = await estimateSetupFees(rpc, wasmPath, setupOpts);

    if (!resuming) {
      const privChoice = await chooseMenu({
        interactive,
        version,
        network: net.id,
        title: 'privacy, fees, and public handle',
        subtitle: privacyDisplayLabel(resolvedPrivacy),
        body: [
          'encrypted client-side (AES-256-GCM + bucket padding + scrypt KDF): memory notes, decisions, handoffs, checkpoints, secrets, and vault wallet keys.',
          'solo circles skip onchain P-256 key wraps by default (pure symmetric encryption). pass --local-vault to keep even the encrypted wallet backup offchain.',
          'visible onchain: your octra address, circle ID, public handle, transaction times, bucketed sizes, and record counts.',
          'octra cannot recover your circle ID or password. save your password separately from the recovery file and test both before leaving this device.'
        ],
        fields: [
          ['network', net.label],
          ['circle privacy', privacyDisplayLabel(resolvedPrivacy)],
          ['public handle', 'stored unencrypted onchain (recommended default: owner)'],
          ['key wrapping', effectiveIncludeOwnerWrap ? 'hybrid P-256 + scrypt password wrap' : 'symmetric-only (scrypt password wrap, no onchain P-256 key)'],
          ['wallet vault', effectiveLocalVault ? 'local only (not written onchain)' : 'encrypted scrypt V2 backup onchain + local'],
          ['required setup', `${reqStepNames.length} steps (~${feeInfo.required_total_oct} OCT; recommended balance ${recommendedFundingOct(net, BigInt(feeInfo.required_total_raw))} OCT)`],
          ['starter notes', `optional afterward (3 writes, ~${feeInfo.starter_notes_oct} OCT)`],
          ['agent scope', 'circle-only by default (no local files unless granted via /dir)'],
          ['approvals', 'transfers and signatures always require explicit confirmation']
        ],
        choices: [
          { value: 'continue', label: 'continue setup', hint: 'choose workspace name, handle, and password' },
          { value: 'cancel', label: 'cancel setup', hint: 'exit without creating keys or spending OCT' }
        ],
        initial: 0
      });
      if (privChoice !== 'continue') throw new Error('setup cancelled');
    }

    const cloudName = (resuming && setupState.cloud_name)
      ? setupState.cloud_name
      : await askText('workspace name', 'my octra workspace');
    const handle = (resuming && setupState.handle)
      ? setupState.handle
      : await askText('public handle (visible onchain, 3 to 32 chars)', 'owner');

    let password = '';
    if (resuming && reconciled?.confirmed_count >= 2) {
      password = await promptPassword('enter workspace password used for this setup: ');
      if (password.length < 12) throw new Error('password must be at least 12 characters');
    } else {
      const pwMode = await chooseMenu({
        interactive,
        version,
        network: net.id,
        title: 'workspace password',
        subtitle: 'octra cannot recover your circle ID or password. save it separately from the recovery file.',
        choices: [
          { value: 'generate', label: 'generate a strong passphrase', hint: 'recommended · 5 random words' },
          { value: 'custom', label: 'enter my own password', hint: 'at least 12 characters' }
        ],
        initial: 0
      });
      if (pwMode === 'generate') {
        password = generatePassphrase();
        await showGeneratedPassword(password, { interactive, version, network: net.id });
      } else {
        password = await promptPassword('choose workspace password (12+ chars): ');
        if (password.length < 12) throw new Error('password must be at least 12 characters');
        const confirm = await promptPassword('confirm workspace password: ');
        if (confirm !== password) throw new Error('passwords do not match');
      }
    }

    let wallet = setupState?.wallet || null;
    if (!wallet) {
      const wMode = await chooseMenu({
        interactive,
        version,
        network: net.id,
        title: 'primary wallet / ' + net.id,
        subtitle: 'keep only a small operating OCT balance in this wallet (withdrawable anytime).',
        choices: [
          { value: 'generate', label: 'generate a new octra wallet', hint: 'saved locally (0600) before funding' },
          { value: 'import', label: 'import an existing wallet file', hint: 'JSON wallet file' }
        ],
        initial: 0
      });
      if (wMode === 'import') {
        const wPath = expandHomePath(await askText('path to wallet json'));
        wallet = normalizeWallet(JSON.parse(fs.readFileSync(wPath, 'utf8')));
      } else {
        wallet = generateWallet();
      }
      setupState = {
        version: 1,
        network: net.id,
        rpc_url: net.rpc_url,
        privacy_class: resolvedPrivacy,
        include_owner_wrap: effectiveIncludeOwnerWrap,
        local_vault: effectiveLocalVault,
        cloud_name: cloudName,
        handle,
        wallet,
        circle_id: '',
        steps: defaultSetupSteps(),
        created_at: new Date().toISOString()
      };
      saveSetupState(net.id, setupState);
      ok('wallet backup saved at ' + setupStatePath(net.id));
    } else {
      setupState = {
        ...setupState,
        network: net.id,
        rpc_url: net.rpc_url,
        privacy_class: setupState.privacy_class || resolvedPrivacy,
        include_owner_wrap: effectiveIncludeOwnerWrap,
        local_vault: effectiveLocalVault,
        cloud_name: cloudName,
        handle,
        steps: setupState.steps || defaultSetupSteps()
      };
      saveSetupState(net.id, setupState);
    }

    const effectivePrivacy = setupState.privacy_class || resolvedPrivacy;
    const allConfirmed = reconciled?.action === 'ready' && setupState.circle_id;

    let deployed;
    if (allConfirmed) {
      const spin = startInlineSpinner('opening confirmed circle ' + setupState.circle_id);
      try {
        client = await AgentCloudClient.unlock({
          rpcUrl: net.rpc_url,
          network: net.id,
          circleId: setupState.circle_id,
          password,
          wallet,
          handle
        });
        spin.stop();
      } catch (err) {
        spin.stop();
        throw err;
      }
      circleId = client.circleId;
      let vaultV2 = '';
      if (effectiveLocalVault) {
        vaultV2 = createVaultV2(wallet, password);
      } else {
        try {
          const v = await client.rpc.viewJson(circleId, 'get_vault', [handle], client.signer);
          if (v?.exists && v.vault) vaultV2 = v.vault;
        } catch {}
        if (!vaultV2) throw new Error('could not read the recovery vault. setup progress kept. resume to check again.');
      }
      deployed = { client, circle_id: circleId, privacy_class: client.privacyClass || effectivePrivacy, vault_v2: vaultV2 };
    } else {
      const remaining = remainingSetupFees(feeInfo, setupState.steps, setupOpts);
      const minimum = BigInt(parseOctRaw(net.min_fund_oct, false));
      const minRaw = remaining.count < reqStepNames.length || remaining.raw > minimum ? remaining.raw : minimum;
      clearScreen();
      for (const ln of renderOctraEmblem({
        version,
        subtitle: `setup / ${net.id}`,
        meta: `${cloudName} / ${handle}`
      })) {
        console.log(ln);
      }
      const balanceRaw = await waitForFunding(rpc, wallet.address, minRaw, net, { interactive, version });
      const balanceOct = formatOctRaw(balanceRaw);
      const reqRaw = remaining.raw;
      const remainRaw = balanceRaw > reqRaw
        ? balanceRaw - reqRaw
        : 0n;
      const remainingSteps = remaining.count;

      const confirmChoice = await chooseMenu({
        interactive,
        version,
        network: net.id,
        title: 'confirm deployment',
        subtitle: 'funding is confirmed. deployment only starts when you confirm below.',
        body: [
          'this sends ' + remainingSteps + ' required transaction(s) on ' + net.id + '. starter notes (3 optional writes) are offered separately afterward.'
        ],
        fields: [
          ['network', net.label],
          ['wallet', wallet.address],
          ['confirmed balance', balanceOct + ' OCT'],
          ['circle privacy', privacyDisplayLabel(effectivePrivacy)],
          ['public handle', handle + ' (visible onchain)'],
          ['required steps', `${remainingSteps} remaining of ${reqStepNames.length} (${reqStepNames.join(', ')})`],
          ['estimated setup fee', `~${remaining.oct} OCT`],
          ['estimated remaining', `~${formatOctRaw(remainRaw)} OCT`]
        ],
        choices: [
          { value: 'pause', label: 'pause setup', hint: 'safe default · keeps your funded wallet saved locally' },
          { value: 'deploy', review: true, label: `confirm and deploy (${remainingSteps} step${remainingSteps === 1 ? '' : 's'})`, hint: 'writes encrypted circle to ' + net.id }
        ],
        initial: 0
      });
      if (confirmChoice !== 'deploy') {
        say('setup paused cleanly. your wallet and balance remain saved in ' + setupStatePath(net.id), t.gold);
        throw new Error('setup paused before deployment');
      }

      const stepOrder = Object.fromEntries(reqStepNames.map((name, i) => [name, i + 1]));
      const totalSteps = reqStepNames.length;
      let spin = startInlineSpinner(`deploying your circle (step 1/${totalSteps})`);
      try {
        deployed = await AgentCloudClient.deployNew({
          rpcUrl: net.rpc_url,
          network: net.id,
          wallet,
          wasmPath,
          password,
          privacyClass: effectivePrivacy,
          includeOwnerWrap: effectiveIncludeOwnerWrap,
          localVault: effectiveLocalVault,
          name: cloudName,
          description: 'encrypted octra circle for intents, shared memory, handoffs, secrets, and multi-chain wallets',
          handle,
          ownerLabel: handle,
          resumeState: setupState,
          onStep: ({ step, status, tx_hash, circle_id }) => {
            if (!setupState.steps) setupState.steps = defaultSetupSteps();
            if (circle_id) setupState.circle_id = circle_id;
            if (setupState.steps[step]) {
              setupState.steps[step] = {
                status,
                tx_hash: tx_hash || setupState.steps[step].tx_hash || ''
              };
            }
            saveSetupState(net.id, setupState);
            const idx = stepOrder[step];
            if (!idx) return;
            if (status === 'submitted') {
              spin.stop();
              spin = startInlineSpinner(`[${idx}/${totalSteps}] waiting for ${step} confirmation${tx_hash ? ' (' + String(tx_hash).slice(0, 10) + ')' : ''}`);
            } else if (status === 'confirmed') {
              spin.stop();
              ok(`[${idx}/${totalSteps}] ${step} confirmed${circle_id && step === 'deploy' ? ' (' + circle_id + ')' : ''}`);
              if (idx < totalSteps) spin = startInlineSpinner(`[${idx + 1}/${totalSteps}] preparing next step`);
            }
          }
        });
      } finally {
        spin.stop();
      }
      client = deployed.client;
      circleId = deployed.circle_id;
    }

    const finalPrivacy = deployed.privacy_class || effectivePrivacy;
    saveWorkspaceConfig({
      network: net.id,
      rpc_url: net.rpc_url,
      circle_id: circleId,
      privacy_class: finalPrivacy,
      ...(deployed.vault_v2 ? { vault_v2: deployed.vault_v2 } : {}),
      cloud_name: cloudName,
      handle,
      owner: wallet.address,
      deployed_at: new Date().toISOString(),
      setup_complete: true
    });

    const recovery = buildRecoveryRecord({
      network: net.id,
      circleId,
      handle,
      owner: wallet.address,
      privacyClass: finalPrivacy,
      vaultV2: deployed.vault_v2 || ''
    });
    const recoveryPath = writeRecoveryFile(defaultRecoveryPath(net.id, circleId), recovery);
    clearSetupState(net.id);
    await runRecoveryExportFlow({ recovery, recoveryPath, password, net, interactive, version });

    await runStarterNotesFlow(client, {
      cloudName,
      handle,
      net,
      circleId,
      owner: wallet.address,
      privacyClass: finalPrivacy,
      feeInfo,
      interactive,
      version
    });
  }

  const spin = startInlineSpinner('checking local agents');
  let subs;
  try { subs = await inspectAllAgentsAsync(); }
  finally { spin.stop(); }
  const installed = subs.filter(s => s.installed);
  if (installed.length) {
    const agentMode = await chooseMenu({
      interactive,
      version,
      network: client?.network || '',
      title: 'connect local agents (optional)',
      subtitle: 'agents default to circle-only mode. claude code and @local enforce circle-only today.',
      fields: installed.map(s => {
        const pol = adapterAccessPolicy(s.id);
        return [
          agentDisplayName(s.id),
          (s.authenticated ? (s.wired ? 'connected' : 'signed in') : 'sign in needed') +
            ' · ' + (pol.circleOnlySupported ? 'circle-only enforced' : 'needs local-tool consent')
        ];
      }),
      choices: [
        { value: 'one', label: 'choose one agent to connect', hint: 'recommended · start with one agent' },
        { value: 'all', label: 'connect all installed agents', hint: `${installed.length} installed` },
        { value: 'skip', label: 'skip for now', hint: 'connect later in 3 agents or octra connect' }
      ],
      initial: 0
    });
    if (agentMode === 'one') {
      const pickedId = await chooseMenu({
        interactive,
        version,
        network: client?.network || '',
        title: 'choose an agent to connect',
        choices: installed.map(s => ({
          value: s.id,
          label: agentDisplayName(s.id),
          hint: adapterAccessPolicy(s.id).circleOnlySupported ? 'circle-only enforced' : 'requires local-tool consent'
        })),
        initial: Math.max(0, installed.findIndex(s => adapterAccessPolicy(s.id).circleOnlySupported))
      });
      const target = installed.find(s => s.id === pickedId);
      const res = await connectAgent(pickedId, { forceLogin: !target?.authenticated, skipLogin: false, cloudCliPath });
      if (res.ok) ok('connected ' + agentDisplayName(pickedId));
      else say(agentDisplayName(pickedId) + ' / ' + res.error, t.rose);
    } else if (agentMode === 'all') {
      for (const id of AGENT_IDS) {
        const s = subs.find((x) => x.id === id);
        if (!s?.installed) continue;
        const res = await connectAgent(id, { forceLogin: false, skipLogin: true, cloudCliPath });
        if (res.ok) ok('connected ' + agentDisplayName(id));
        else say(agentDisplayName(id) + ' / ' + res.error, t.rose);
      }
    }
  } else {
    showTable('agents', agentRows(subs));
    say('no agents installed yet. connect anytime in 3 agents or set up @local with /model local.', t.muted);
  }

  if (spawnDaemon) {
    await spawnDaemon(client, 1800);
    ok('agent session open / locks after 30 minutes of inactivity');
  }
  return client;
}
