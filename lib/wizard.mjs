import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { adapterAccessPolicy } from './access.mjs';
import { agentDisplayName, connectAgent, inspectAllAgentsAsync } from './agents.mjs';
import { AgentCloudClient } from './client.mjs';
import { CIRCLE_RE, createVaultV2, generatePassphrase, generateWallet, normalizeWallet } from './crypto.mjs';
import { formatDecimalUnits } from './chains.mjs';
import { formatOctRaw, parseOctRaw, resolveNetwork } from './networks.mjs';
import { OCTRA_BRIDGE_CONTRACTS } from './octra-docs.mjs';
import {
  assertSafeOnboardingQuestion,
  fetchEthereumFundingSnapshot,
  fetchMainnetBridgeStatus,
  parseEvmPrivateKeyForOnboarding,
  prepareWoctBridgeTx,
  runPreCircleAgentHelp,
  signAndBroadcastWoctBridge
} from './onboarding.mjs';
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
import { clearScreen, openPortal, portalInput, portalSelect, portalWait, promptPassword, renderOctraEmblem, setupChoices, startInlineSpinner } from './portal.mjs';
import { canDraw, clean, columns, fit, pad, screenActive, theme, width, wrap } from './terminal.mjs';

const t = theme();
function say(text, ink = s => s) {
  if (screenActive()) return;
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

const setupPrivacyNotes = [
  '1. this device encrypts notes, handoffs, secrets and vault keys before saving them to the circle.',
  '2. your address, circle ID and handle are public. others can see when you write, record counts and approximate sizes.',
  '3. solo circles use a password to protect the encrypted backup. choose --local-vault to keep that backup offchain.',
  '4. octra cannot recover your circle ID or password. save them separately and test your recovery file.'
];

export const privacyGuide = [
  ['your circle', 'notes, decisions, handoffs, and vault records are end-to-end encrypted (AES-256-GCM) locally before writing onchain. slot and secret names are HMAC-blinded.'],
  ['public activity', 'your octra address, circle ID, handle, transaction times, record counts, and ciphertext sizes can be visible onchain. chain history is immutable.'],
  ['recovery & password', 'octra cannot recover your circle ID or password. save your password separately from the recovery file (.octra.json) and test both before leaving this device.'],
  ['circle-only agents', 'agents default to circle-only mode with local file and shell tools off. unsupported agents are blocked before dispatch until you explicitly allow local tools or attach a folder with /dir.'],
  ['shared context', 'chat stays on this device unless you enable paid circle sync with /chat sync. providers see the turns and notes you send. keep secrets in the vault (/secret).'],
  ['access policies', 'secrets start as owner-only. env-only passes values to a subprocess via octra exec. agent-readable allows agents to read them.'],
  ['signing', 'agents can propose a transfer or signature, never broadcast unilaterally. review the network, recipient, and payload before confirming.'],
  ['local session', 'closing the interface leaves the agent session unlocked until timeout (30m default). use /lock in the workspace or octra lock from the shell.']
];

export function printPrivacyBriefing({ version = '' } = {}) {
  heading('octra / privacy' + (version ? '  v' + version : ''));
  for (const [name, detail] of privacyGuide) {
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

async function askField({
  interactive,
  backToMenu = false,
  title,
  subtitle = '',
  body = [],
  fields = [],
  label = '',
  defaultValue = '',
  placeholder = '',
  optional = false,
  validate = null,
  version = '',
  network = ''
}) {
  if (interactive) {
    return portalInput({
      title, subtitle, body, fields, label, defaultValue, placeholder, mask: false, allowBack: true, backToMenu, optional, validate, version, network
    });
  }
  const ans = await askText(label || title, defaultValue);
  if (!ans && !optional) throw new Error((label || title) + ' is required');
  if (typeof validate === 'function') {
    const msg = validate(ans);
    if (msg) throw new Error(msg);
  }
  return ans;
}

async function askSecret({
  interactive,
  backToMenu = false,
  title,
  subtitle = '',
  body = [],
  fields = [],
  label = 'workspace password',
  optional = false,
  placeholder = '',
  validate = null,
  version = '',
  network = ''
}) {
  if (interactive) {
    return portalInput({
      title, subtitle, body, fields, label, mask: true, allowBack: true, backToMenu, optional, placeholder, validate, version, network
    });
  }
  const ans = await promptPassword(label + ': ');
  if (typeof validate === 'function') {
    const msg = validate(ans);
    if (msg) throw new Error(msg);
  }
  return ans;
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
  network = ''
}) {
  const opts = choices.filter(Boolean);
  if (interactive) {
    const exit = opts.find(o => ['back', 'cancel', 'skip', 'pause'].includes(o.value))
      || (opts.length === 1 && opts[0].value === 'continue' ? opts[0] : null);
    return portalSelect({ title, subtitle, body, fields, choices: opts, initial, version, network,
      allowBack: true, escapeLabel: exit?.value || 'welcome', escapeValue: exit?.value });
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
  if (hit) return hit.value;
  throw new Error('invalid choice, setup stopped');
}

async function showGeneratedPassword(password, { interactive = false, version = '', network = '' } = {}) {
  let shown = !interactive, seen = !interactive, note = '';
  const copy = { value: 'copy', label: 'copy password', hint: 'places it on your system clipboard', review: true };
  while (true) {
    const save = { value: 'continue', review: shown, label: 'i saved my password', hint: 'continue to wallet setup' };
    const action = await chooseMenu({
      interactive, version, network,
      title: 'setup · step 3 of 6 · save your password',
      subtitle: 'octra cannot recover this password. keep it separate from your recovery file.',
      body: [note || 'use a password manager. only reveal the password in a private terminal.'],
      fields: shown ? [['workspace password', password]] : [],
      choices: interactive ? [
        { value: 'reveal', label: shown ? 'hide password' : 'show password', hint: 'on this screen only' },
        copy,
        ...(seen ? [save] : [])
      ] : [save, copy]
    });
    if (action === 'continue') return;
    if (action === 'reveal') {
      shown = !shown;
      seen ||= shown;
      note = '';
      continue;
    }
    const res = copySingleFieldToClipboard(password);
    note = res.ok ? 'password copied. save it now, then clear your clipboard.'
      : 'clipboard unavailable. reveal the password to save it manually.';
    if (res.ok) { seen = true; shown = !interactive; }
  }
}

async function progress(label, options, fn) {
  const ctrl = new AbortController();
  const opts = options?.cancellable
    ? { ...options, onInterrupt: () => ctrl.abort() }
    : options;
  const spin = startInlineSpinner(label, opts);
  try { return await fn(spin, ctrl.signal); }
  finally { spin.stop(); }
}

async function retrySetup(options, fn) {
  for (;;) {
    try { return await fn(); }
    catch (err) {
      if (!options.interactive || err.code === 'OCTRA_WELCOME' || err.message === 'setup cancelled') throw err;
      const action = await chooseMenu({
        ...options, body: [err.message || 'check your details and try again.'],
        choices: [{ value: 'retry', label: 'try again' }, { value: 'back', label: 'return to welcome' }]
      });
      if (action === 'back') throw Object.assign(new Error('return to welcome'), { code: 'OCTRA_WELCOME' });
    }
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

async function runPreCircleAgentAssistant({ net, octraAddress, minOct, recommendedOct, evmSummary = '', interactive, version }) {
  const spin = startInlineSpinner('checking installed local agents');
  let subs = [];
  try { subs = await inspectAllAgentsAsync(); }
  finally { spin.stop(); }
  const ready = subs.filter(s => s.installed && s.authenticated);
  if (!ready.length) {
    await chooseMenu({
      interactive,
      version,
      network: net.id,
      title: 'onboarding agent help',
      subtitle: 'no signed-in local agent CLI was detected on this machine.',
      body: [
        '1. install and sign into claude code, codex, kimi, or antigravity to use an agent during onboarding.',
        '2. you can still fund or bridge OCT directly here without an agent.'
      ],
      fields: [
        ['octra address', octraAddress],
        ...(net.id === 'mainnet' ? [['bridge app', OCTRA_BRIDGE_CONTRACTS.app_url]] : [])
      ],
      choices: [{ value: 'back', label: 'back to funding', hint: 'return to previous screen' }],
      initial: 0
    });
    return;
  }

  const ordered = [
    ...ready.filter(s => adapterAccessPolicy(s.id).circleOnlySupported),
    ...ready.filter(s => !adapterAccessPolicy(s.id).circleOnlySupported)
  ];
  const agentId = ordered.length === 1
    ? ordered[0].id
    : await chooseMenu({
        interactive,
        version,
        network: net.id,
        title: 'choose an onboarding agent',
        subtitle: 'choose who will receive your question. review the details before sending.',
        choices: [
          ...ordered.map(s => ({
            value: s.id,
            label: agentDisplayName(s.id),
            hint: adapterAccessPolicy(s.id).circleOnlySupported ? 'built-in tools disabled' : 'requires local-tool consent'
          })),
          { value: 'back', label: 'back to funding', hint: 'return to previous screen' }
        ],
        initial: 0
      });
  if (agentId === 'back') return;

  while (true) {
    const qChoice = await chooseMenu({
      interactive,
      version,
      network: net.id,
      title: 'ask ' + agentDisplayName(agentId),
      subtitle: 'ask about setup. leave out passwords, private keys, and recovery files.',
      fields: [
        ['network', net.label],
        ['octra address', octraAddress],
        ...(evmSummary ? [['ethereum wallet', evmSummary]] : [])
      ],
      choices: [
        ...(net.id === 'mainnet' ? [
          { value: 'q_bridge', label: 'how do i buy wOCT and bridge to OCT?', hint: 'step-by-step mainnet funding guide' }
        ] : []),
        { value: 'q_circle', label: 'how do octra circles and fees work?', hint: 'encryption, setup steps, and recovery' },
        { value: 'q_custom', label: 'ask my own question', hint: 'type any onboarding question' },
        { value: 'back', label: 'back to funding', hint: 'return to funding screen' }
      ],
      initial: 0
    });
    if (qChoice === 'back') return;
    const question = qChoice === 'q_bridge'
      ? 'Walk me through acquiring wOCT on Ethereum mainnet and bridging at least ' + recommendedOct + ' OCT to my pending Octra wallet.'
      : qChoice === 'q_circle'
        ? 'Explain how an Octra Circle works, what stays encrypted vs visible onchain, and what happens after I fund my wallet.'
        : await askField({
            interactive,
            version,
            network: net.id,
            title: 'ask ' + agentDisplayName(agentId),
            subtitle: 'never paste passwords or private keys into a question.',
            backToMenu: true,
            label: 'question',
            placeholder: 'how does funding work?',
            validate: v => {
              if (v.length > 2000) return 'keep your question under 2,001 characters';
              try { assertSafeOnboardingQuestion(v); return ''; }
              catch (err) { return err.message || 'remove private key or secret material before asking'; }
            }
          });
    if (question === null) continue;
    const limited = adapterAccessPolicy(agentId).circleOnlySupported;
    const consent = await chooseMenu({
      interactive, version, network: net.id, title: 'send one question to ' + agentDisplayName(agentId) + '?',
      subtitle: limited ? 'octra requests a reply with built-in tools disabled.'
        : 'this agent may use local files and shell tools, even from an empty folder.',
      body: ['the provider receives the details below and octra documentation. its answer is guidance only.'],
      fields: [
        ['question', question], ['network', net.id], ['octra address', octraAddress],
        ['funding target', minOct + ' OCT minimum, ' + recommendedOct + ' OCT recommended'],
        ...(evmSummary ? [['ethereum wallet', evmSummary]] : [])
      ],
      choices: [
        { value: 'cancel', label: 'cancel' },
        { value: 'send', label: limited ? 'send question' : 'allow local tools and send once', review: true }
      ]
    });
    if (consent !== 'send') continue;
    let reply;
    try {
      reply = await progress('asking ' + agentDisplayName(agentId), { version, network: net.id, title: 'setup help', cancellable: true },
        (_spin, signal) => runPreCircleAgentHelp({ agentId, networkId: net.id, octraAddress, minOct, recommendedOct, evmSummary, question, signal }));
    } catch (err) {
      reply = { ok: false, error: err.message || 'could not start agent' };
    }
    const replyLines = reply.ok
      ? String(reply.text || '').split(/\r?\n/).filter((ln, i, arr) => ln.trim() || (i > 0 && arr[i - 1].trim()))
      : ['could not get a reply: ' + (reply.error || 'unknown error')];
    const nextAct = await chooseMenu({
      interactive,
      version,
      network: net.id,
      title: agentDisplayName(agentId) + ' / onboarding help',
      subtitle: reply.ok ? ('model: ' + (reply.model || 'default') + ' · pgup/dn to scroll') : 'agent unavailable',
      body: replyLines,
      choices: [
        { value: 'again', label: 'ask another question', hint: 'stay in onboarding help' },
        { value: 'back', label: 'back to funding', hint: 'return to funding screen' }
      ],
      initial: 1
    });
    if (nextAct === 'back') return;
  }
}

async function runDirectWoctBridgeFlow({ address, min, recommendedOct, net, interactive, version, sessionEvm, getShortfallRaw = null }) {
  if (!sessionEvm.priv32) {
    const rawKey = await askSecret({
      interactive,
      version,
      network: net.id,
      title: 'direct bridge / private key',
      subtitle: 'advanced option. to keep your key in your wallet, use the bridge app instead.',
      body: [
        '1. octra checks your ethereum mainnet ETH gas and wOCT balance.',
        '2. you review the decoded burnToOctra transaction before anything is signed.',
        '3. the key stays in this process for setup. saving it to the vault is optional.'
      ],
      fields: [
        ['octra address', address],
        ['eth bridge', OCTRA_BRIDGE_CONTRACTS.ethereum_bridge_address],
        ['wOCT token', OCTRA_BRIDGE_CONTRACTS.woct_address]
      ],
      backToMenu: true,
      label: 'ethereum private key',
      placeholder: '64 hex characters',
      validate: v => {
        try {
          const p = parseEvmPrivateKeyForOnboarding(v);
          p.priv32.fill(0);
          return '';
        } catch (err) {
          return err.message || 'invalid 32-byte ethereum hex private key';
        }
      }
    });
    if (rawKey === null) return 'back';
    const parsed = parseEvmPrivateKeyForOnboarding(rawKey);
    sessionEvm.priv32 = parsed.priv32;
    sessionEvm.address = parsed.address;
  }

  let note = '';
  while (true) {
    const spin = startInlineSpinner('checking ethereum mainnet ETH, wOCT, and bridge status');
    let snap = null;
    try {
      snap = await fetchEthereumFundingSnapshot({ address: sessionEvm.address });
      spin.stop();
    } catch (err) {
      spin.stop();
      note = 'could not load ethereum status: ' + (err.message || err);
    }

    const fullMinRaw = BigInt(parseOctRaw(min, false));
    const refreshedShortfall = typeof getShortfallRaw === 'function' ? await getShortfallRaw().catch(() => null) : null;
    const alreadyFunded = refreshedShortfall === 0n;
    const minRaw = alreadyFunded
      ? 1n
      : (refreshedShortfall != null && refreshedShortfall > 0n && refreshedShortfall < fullMinRaw ? refreshedShortfall : fullMinRaw);
    const minNeededOct = formatOctRaw(minRaw);
    const fullRecRaw = BigInt(parseOctRaw(recommendedOct, false));
    const oneOctRaw = BigInt(parseOctRaw('1', false));
    const recRaw = alreadyFunded
      ? oneOctRaw
      : (fullRecRaw > minRaw ? (minRaw < fullMinRaw && fullRecRaw > (fullMinRaw - minRaw) ? fullRecRaw - (fullMinRaw - minRaw) : fullRecRaw) : minRaw);
    const recNeededOct = formatOctRaw(recRaw > minRaw ? recRaw : minRaw);
    const woctRaw = BigInt(snap?.woct_raw || '0');
    const ethRaw = BigInt(snap?.eth_raw || '0');
    const limit = snap ? [woctRaw, BigInt(snap.bridge.cap_per_tx_raw), BigInt(snap.bridge.daily_remaining_raw)]
      .reduce((a, b) => a < b ? a : b) : 0n;
    const canBridge = Boolean(snap && !snap.bridge.paused && limit >= minRaw && ethRaw > 0n);
    const evmSummary = snap
      ? `${sessionEvm.address.slice(0, 10)}...${sessionEvm.address.slice(-6)} · ${snap.eth_balance} ETH · ${snap.woct_balance} wOCT`
      : sessionEvm.address;

    const guidance = [];
    if (note) guidance.push(note);
    if (alreadyFunded) {
      guidance.push('your octra wallet already has enough OCT to deploy your circle. choose continue setup now, or bridge extra wOCT if you want more.');
    } else if (snap && woctRaw < minRaw) {
      guidance.push(
        'your ethereum wallet needs at least ' + minNeededOct + ' wOCT (' + recNeededOct + ' wOCT recommended) plus ETH for gas.',
        '1. swap ETH for wOCT on ethereum mainnet (wOCT contract below).',
        '2. pick refresh balance below once wOCT arrives.',
        '3. choose review bridge amount to send native OCT directly to your octra wallet.'
      );
    } else if (snap && ethRaw <= 0n) {
      guidance.push('your wallet has ' + snap.woct_balance + ' wOCT but 0 ETH for ethereum mainnet gas. send a small amount of ETH to ' + sessionEvm.address + ' first.');
    } else if (snap?.bridge?.paused) {
      guidance.push('the ethereum mainnet bridge contract is currently paused. check https://bridge.octra.org/ or try again later.');
    } else if (snap && limit < minRaw) {
      guidance.push('the current bridge limit is below your funding target. refresh later or fund with OCT directly.');
    } else if (canBridge) {
      guidance.push('ready to bridge wOCT directly from ethereum mainnet to your new octra wallet in one transaction.');
    }

    const act = await chooseMenu({
      interactive,
      version,
      network: net.id,
      title: 'direct ethereum bridge (wOCT -> OCT)',
      subtitle: 'signs burnToOctra(string,uint256) on ethereum mainnet only after your review.',
      body: guidance,
      fields: [
        ['eth wallet', sessionEvm.address],
        ['ETH balance', snap ? snap.eth_balance + ' ETH' : 'unavailable'],
        ['wOCT balance', snap ? snap.woct_balance + ' wOCT' : 'unavailable'],
        ['bridge status', snap ? (snap.bridge.paused ? 'paused' : 'active · ' + snap.bridge.daily_remaining_woct + ' wOCT daily cap left') : 'unavailable'],
        ['target octra', address],
        ['wOCT contract', OCTRA_BRIDGE_CONTRACTS.woct_address]
      ],
      choices: [
        ...(alreadyFunded ? [{ value: 'funded', label: 'continue setup now', hint: 'octra wallet already meets the funding target' }] : []),
        ...(canBridge ? [{ value: 'bridge_now', label: alreadyFunded ? 'bridge extra wOCT' : 'review bridge amount', hint: 'simulate and review burnToOctra tx' }] : []),
        { value: 'refresh', label: 'refresh ETH & wOCT balance', hint: 'recheck ethereum mainnet state' },
        { value: 'copy_eth', label: 'copy ethereum address', hint: 'fund this 0x address with ETH or wOCT' },
        { value: 'agent', label: 'ask an agent for swap help', hint: 'review what the provider receives' },
        { value: 'back', label: 'back to bridge menu', hint: 'return to previous screen' }
      ],
      initial: 0
    });
    note = '';
    if (act === 'funded') return 'funded';
    if (act === 'back') {
      sessionEvm.priv32.fill(0);
      sessionEvm.priv32 = null;
      sessionEvm.address = '';
      return 'back';
    }
    if (act === 'refresh') continue;
    if (act === 'copy_eth') {
      const r = copySingleFieldToClipboard(sessionEvm.address);
      note = r.ok ? 'ethereum address copied (' + r.method + ').' : 'clipboard unavailable: ' + r.error;
      continue;
    }
    if (act === 'agent') {
      await runPreCircleAgentAssistant({
        net, octraAddress: address, minOct: min, recommendedOct, evmSummary, interactive, version
      });
      continue;
    }
    if (act === 'bridge_now') {
      const defWoct = limit >= recRaw ? recNeededOct : (alreadyFunded ? formatOctRaw(limit) : minNeededOct);
      const amtInput = await askField({
        interactive,
        version,
        network: net.id,
        title: 'bridge amount (wOCT -> OCT)',
        subtitle: 'enter how much wOCT to burn on ethereum mainnet (6 decimals max).',
        fields: [
          ['available wOCT', snap.woct_balance + ' wOCT'],
          [alreadyFunded ? 'setup target' : 'recommended', alreadyFunded ? 'already met · any positive wOCT amount' : recNeededOct + ' wOCT (minimum ' + minNeededOct + ' wOCT)'],
          ['target octra', address]
        ],
        backToMenu: true,
        label: 'amount in wOCT',
        defaultValue: defWoct,
        validate: v => {
          try {
            const raw = BigInt(parseOctRaw(v, false));
            if (raw < minRaw) return alreadyFunded ? 'enter a positive wOCT amount' : 'at least ' + minNeededOct + ' wOCT is needed to reach the setup target';
            if (raw > limit) return 'available now, including bridge limits, is ' + formatOctRaw(limit) + ' wOCT';
            return '';
          } catch (err) {
            return err.message || 'enter a valid wOCT amount';
          }
        }
      });
      if (amtInput === null) continue;
      const prepSpin = startInlineSpinner('simulating burnToOctra on ethereum mainnet');
      let proposal;
      try {
        proposal = await prepareWoctBridgeTx({
          evmAddress: sessionEvm.address,
          octraRecipient: address,
          amountWoct: amtInput
        });
        prepSpin.stop();
      } catch (err) {
        prepSpin.stop();
        note = 'bridge simulation failed: ' + (err.message || err);
        continue;
      }
      const p = proposal.prepared;
      const confirmBridge = await chooseMenu({
        interactive,
        version,
        network: net.id,
        title: 'review ethereum bridge transaction',
        subtitle: 'verify every decoded field below before signing and broadcasting.',
        body: [
          p.simulation_ok === true
            ? 'this burns real wOCT. OCT arrives separately after confirmation and relay.'
            : 'simulation failed. signing is unavailable. return to check your balance and try again.'
        ],
        fields: [
          ['network', 'ethereum mainnet (chain ID 1)'],
          ['from', p.from],
          ['bridge contract', p.to],
          ['method', 'burnToOctra(string,uint256)'],
          ['burn amount', proposal.woct_amount + ' wOCT'],
          ['octra recipient', proposal.octra_recipient],
          ['ETH value', '0 ETH'],
          ['maximum gas fee', formatDecimalUnits(BigInt(p.gas_limit) * BigInt(p.max_fee_wei), 18) + ' ETH'],
          ['gas limit', p.gas_limit],
          ['simulation', p.simulation_ok ? 'passed' : 'failed']
        ],
        choices: [
          { value: 'cancel', label: 'cancel', hint: 'return without signing' },
          ...(p.simulation_ok === true ? [{ value: 'sign', review: true, label: 'sign and send on ethereum', hint: 'burns real wOCT and pays gas in ETH' }] : [])
        ],
        initial: 0
      });
      if (confirmBridge !== 'sign') {
        note = 'bridge transaction cancelled. nothing was signed.';
        continue;
      }
      const record = { status: 'unconfirmed', amount: proposal.woct_amount, recipient: address, from: p.from };
      sessionEvm.remember(record);
      let error = '';
      try {
        const sent = await progress('submitting to ethereum mainnet', { version, network: net.id, title: 'direct bridge' },
          () => signAndBroadcastWoctBridge({
            priv32: sessionEvm.priv32,
            prepared: p,
            expectedRecipient: address,
            expectedWoctRaw: proposal.woct_raw,
            onSigned: info => {
              if (info?.tx_hash) {
                record.hash = info.tx_hash;
                try { sessionEvm.remember(record); } catch {}
              }
            }
          }));
        record.hash = sent.tx_hash;
        record.status = 'submitted';
      } catch (err) {
        if (!record.hash && err?.tx_hash) record.hash = err.tx_hash;
        error = 'check your ethereum wallet activity before attempting another bridge. submission could not be confirmed.';
      }
      if (record.hash) {
        try { sessionEvm.remember(record); }
        catch { error = 'could not save this receipt. copy the transaction hash before leaving.'; }
      }
      const next = await chooseMenu({
        interactive, version, network: net.id,
        title: record.status === 'submitted' ? 'ethereum transaction submitted' : 'ethereum submission unconfirmed',
        subtitle: record.status === 'submitted'
          ? 'OCT has not been confirmed yet. do not send again while waiting.'
          : 'submission failed or timed out. verify on etherscan before sending again.',
        body: error ? [error] : [],
        fields: [
          ['ethereum tx', record.hash || 'unknown'],
          ...(record.hash ? [['etherscan', 'https://etherscan.io/tx/' + record.hash]] : []),
          ['from', p.from], ['amount', proposal.woct_amount + ' wOCT'], ['target octra', address]
        ],
        choices: [
          { value: 'wait', label: 'watch for OCT', hint: 'check balance every 3s' },
          { value: 'pause', label: 'pause setup', hint: 'keep the funding checkpoint' }
        ]
      });
      if (next === 'pause') throw new Error('setup paused while waiting for OCT');
      return 'bridged';
    }
  }
}

async function runDevnetFundingMenu({ address, min, recommendedOct, net, interactive, version }) {
  let note = '';
  while (true) {
    const action = await chooseMenu({
      interactive,
      version,
      network: net.id,
      title: 'setup · step 5 of 6 · fund your devnet wallet',
      subtitle: min + ' OCT minimum · ' + recommendedOct + ' OCT recommended',
      body: [
        note || 'ask another devnet user to send test OCT here. never send mainnet OCT.'
      ],
      fields: [
        ['network', net.label],
        ['octra address', address],
        ['explorer', net.explorer_url + '/address.html?addr=' + address]
      ],
      choices: [
        { value: 'wait', label: 'watch for test OCT', hint: 'check balance every 3s' },
        { value: 'copy', label: 'copy octra address', hint: 'copy to clipboard' },
        { value: 'agent', label: 'ask an agent for setup help', hint: 'review what the provider receives' },
        { value: 'pause', label: 'pause setup', hint: 'keep this wallet and resume later' }
      ],
      initial: 0
    });
    if (action === 'pause') throw new Error('setup paused before funding');
    if (action === 'wait') return;
    if (action === 'copy') {
      const r = copySingleFieldToClipboard(address);
      note = r.ok ? 'octra address copied (' + r.method + ').' : 'clipboard unavailable: ' + r.error;
      continue;
    }
    if (action === 'agent') {
      await runPreCircleAgentAssistant({ net, octraAddress: address, minOct: min, recommendedOct, interactive, version });
    }
  }
}

async function runMainnetFundingMenu({ address, min, recommendedOct, net, interactive, version, sessionEvm, getShortfallRaw = null }) {
  let note = '';
  let evmInfo = null;
  const bridgeUrl = net.docs.bridge;
  while (true) {
    const action = await chooseMenu({
      interactive,
      version,
      network: net.id,
      title: 'setup · step 5 of 6 · fund your octra wallet',
      subtitle: min + ' OCT minimum · ' + recommendedOct + ' OCT recommended',
      body: [
        note || (sessionEvm.record ? 'a previous bridge may still be pending. check your wallet before sending more.' : 'funding does not deploy a circle. you review fees first.')
      ],
      fields: [
        ['network', net.label],
        ['octra address', address],
        ['bridge app', bridgeUrl],
        ['sending guide', net.docs.send],
        ...(sessionEvm.record ? [['prior bridge', sessionEvm.record.amount + ' wOCT'], ['ethereum tx', sessionEvm.record.hash || 'unconfirmed']] : []),
        ...(evmInfo ? [['checked wallet', evmInfo]] : [])
      ],
      choices: [
        { value: 'wait', label: 'watch for OCT', hint: 'check balance every 3s' },
        { value: 'bridge', label: 'bridge wOCT from ethereum', hint: 'use the bridge app or this CLI' },
        { value: 'agent', label: 'ask an agent for setup help', hint: 'review what the provider receives' },
        { value: 'copy', label: 'copy octra address', hint: 'copy to clipboard' },
        { value: 'pause', label: 'pause setup', hint: 'keep this wallet and resume later' }
      ],
      initial: 0
    });
    note = '';
    if (action === 'pause') throw new Error('setup paused before funding');
    if (action === 'copy') {
      const r = copySingleFieldToClipboard(address);
      note = r.ok ? 'octra address copied (' + r.method + ').' : 'clipboard unavailable: ' + r.error;
      continue;
    }
    if (action === 'agent') {
      await runPreCircleAgentAssistant({
        net, octraAddress: address, minOct: min, recommendedOct, evmSummary: evmInfo || '', interactive, version
      });
      continue;
    }
    if (action === 'wait') return;
    let bridgeNote = '';
    let bridgeLive = null;
    try {
      const bSpin = startInlineSpinner('checking ethereum mainnet bridge status');
      try { bridgeLive = await fetchMainnetBridgeStatus(); }
      finally { bSpin.stop(); }
    } catch {}
    while (true) {
      const bAct = await chooseMenu({
        interactive,
        version,
        network: net.id,
        title: 'bridge wOCT -> OCT on mainnet',
        subtitle: 'use the bridge app with your own wallet, or choose advanced signing here.',
        body: bridgeNote ? [bridgeNote] : [
          '1. open the bridge app with your ethereum wallet. you need wOCT and ETH for gas.',
          '2. check the destination below. target ' + recommendedOct + ' OCT (' + min + ' OCT minimum).',
          '3. wait here for the relayer to deliver native OCT.'
        ],
        fields: [
          ['target address', address],
          ['bridge status', bridgeLive ? (bridgeLive.paused ? 'paused' : 'active · ' + bridgeLive.daily_remaining_woct + ' wOCT daily cap left') : 'check bridge.octra.org'],
          ['wOCT contract', OCTRA_BRIDGE_CONTRACTS.woct_address],
          ['eth bridge', OCTRA_BRIDGE_CONTRACTS.ethereum_bridge_address],
          ['bridge app', bridgeUrl],
          ...(evmInfo ? [['checked wallet', evmInfo]] : [])
        ],
        choices: [
          { value: 'copy_url', label: 'copy bridge app link', hint: 'open it in your wallet browser' },
          { value: 'wait', label: 'wait for OCT arrival', hint: 'poll your octra balance for bridged OCT' },
          { value: 'check_evm', label: 'check ETH & wOCT balance', hint: 'read-only check, no private key needed' },
          { value: 'copy', label: 'copy target address', hint: 'paste as destination in bridge.octra.org' },
          { value: 'agent', label: 'ask an agent for bridge help', hint: 'review what the provider receives' },
          { value: 'direct', label: 'direct bridge (advanced)', hint: 'requires an ethereum private key' },
          { value: 'back', label: 'back to funding options', hint: 'return to previous screen' }
        ],
        initial: 0
      });
      bridgeNote = '';
      if (bAct === 'back') break;
      if (bAct === 'wait') return;
      if (bAct === 'copy_url') {
        const result = copySingleFieldToClipboard(bridgeUrl);
        bridgeNote = result.ok ? 'bridge app link copied. check the address in your browser before connecting.' : 'clipboard unavailable. use the link below.';
        continue;
      }
      if (bAct === 'direct') {
        if (sessionEvm.record) {
          const proceed = await chooseMenu({
            interactive, version, network: net.id, title: 'previous bridge on record',
            subtitle: 'check ethereum activity and the receiving balance before making a second payment.',
            fields: [['amount', sessionEvm.record.amount + ' wOCT'], ['destination', address], ['transaction', sessionEvm.record.hash || 'unconfirmed']],
            choices: [
              { value: 'cancel', label: 'return to funding' },
              { value: 'again', label: 'i checked, start a new bridge', review: true }
            ]
          });
          if (proceed !== 'again') break;
        }
        const res = await runDirectWoctBridgeFlow({ address, min, recommendedOct, net, interactive, version, sessionEvm, getShortfallRaw });
        if (res === 'bridged' || res === 'funded') return;
        continue;
      }
      if (bAct === 'agent') {
        await runPreCircleAgentAssistant({
          net, octraAddress: address, minOct: min, recommendedOct, evmSummary: evmInfo || '', interactive, version
        });
        continue;
      }
      if (bAct === 'copy') {
        const r = copySingleFieldToClipboard(address);
        bridgeNote = r.ok ? 'target octra address copied (' + r.method + ').' : 'clipboard unavailable: ' + r.error;
        continue;
      }
      if (bAct === 'check_evm') {
        const addrInput = await askField({
          interactive,
          version,
          network: net.id,
          title: 'check ethereum mainnet ETH & wOCT balance',
          subtitle: 'read-only lookup on chain ID 1. never enter a private key here.',
          backToMenu: true,
          label: 'public 0x address',
          placeholder: '0x...',
          validate: v => /^0x[0-9a-fA-F]{40}$/.test(v) ? '' : 'expected 0x followed by 40 hex characters'
        });
        if (addrInput === null) continue;
        const spin = startInlineSpinner('checking ethereum ETH and wOCT balances');
        try {
          const snap = await fetchEthereumFundingSnapshot({ address: addrInput });
          spin.stop();
          bridgeLive = snap.bridge;
          evmInfo = `${addrInput.slice(0, 10)}...${addrInput.slice(-6)} · ${snap.eth_balance} ETH · ${snap.woct_balance} wOCT`;
          bridgeNote = `checked ethereum mainnet ${evmInfo}.`;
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

async function waitForFunding(rpc, address, minRawBig, net, { interactive = false, version = '', sessionEvm = {} } = {}) {
  const spin = startInlineSpinner('checking wallet balance', { title: 'setup · step 5 of 6 · funding', version, network: net.id });
  const min = formatOctRaw(minRawBig);
  const recommendedOct = recommendedFundingOct(net, minRawBig);
  let initialRaw = null;
  try {
    await verifyRpcNetwork(rpc, net);
    const probe = await rpc.call('octra_balance', [address], 2).catch(() => null);
    if (probe?.result?.balance_raw != null) initialRaw = BigInt(probe.result.balance_raw);
    if (initialRaw !== null && initialRaw >= minRawBig) {
      ok(formatOctRaw(initialRaw) + ' OCT already available on ' + net.id);
      return initialRaw;
    }
  } finally { spin.stop(); }
  const getShortfallRaw = async () => {
    const probe = await rpc.call('octra_balance', [address], 2).catch(() => null);
    if (probe?.result?.balance_raw != null) initialRaw = BigInt(probe.result.balance_raw);
    if (initialRaw == null || initialRaw <= 0n) return minRawBig;
    return initialRaw >= minRawBig ? 0n : (minRawBig - initialRaw);
  };
  while (interactive) {
    if (net.id === 'mainnet') {
      await runMainnetFundingMenu({ address, min, recommendedOct, net, interactive, version, sessionEvm, getShortfallRaw });
    } else {
      await runDevnetFundingMenu({ address, min, recommendedOct, net, interactive, version });
    }
    const funded = await portalWait({
      allowBack: true,
      title: 'setup · step 5 of 6 · waiting for OCT arrival',
      subtitle: 'watching for funds. you will review fees before deployment.',
      fields: [
        ['network', net.label],
        ['octra address', address],
        ['minimum', min + ' OCT (' + recommendedOct + ' OCT recommended)'],
        ...(sessionEvm.record?.hash ? [['ethereum tx', 'https://etherscan.io/tx/' + sessionEvm.record.hash]] : []),
        ...(net.id === 'mainnet' ? [['bridge app', net.docs.bridge], ['sending guide', net.docs.send]] : [])
      ],
      initialStatus: initialRaw === null ? 'checking balance' : formatOctRaw(initialRaw) + ' / ' + min + ' OCT · checking every 3s',
      intervalMs: 3000,
      version,
      network: net.id,
      pollFn: async () => {
        try {
          const r = await rpc.call('octra_balance', [address], 2);
          if (r?.error && r.error.code !== 100) throw new Error('balance unavailable');
          const raw = BigInt(r?.result?.balance_raw || '0');
          initialRaw = raw;
          if (raw >= minRawBig) return { done: true, value: raw };
          return { done: false, status: formatOctRaw(raw) + ' / ' + min + ' OCT · checking every 3s' };
        } catch {
          return { done: false, status: 'balance unavailable · retrying in 3s' };
        }
      }
    });
    if (funded != null) return funded;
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
  const leftCol = Math.max(...setupChoices.map(([label], i) => width((i + 1) + '   ' + label))) + 3;
  for (const [i, [label, detail]] of setupChoices.entries()) {
    const left = t.sky(String(i + 1)) + '   ' + t.title(label);
    console.log('  ' + fit(compact ? left : pad(left, leftCol) + t.muted(detail), columns() - 3));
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
      title: 'recovery file saved',
      subtitle: statusNote || verifiedMsg || 'verify this file before moving on. the check costs 0 OCT.',
      body: ['octra cannot recover your circle ID or password. save them separately.'],
      fields: [
        ['circle ID', recovery.circle_id],
        ['recovery file', recoveryPath],
        ['network', net.label],
        ['privacy', privacyDisplayLabel(recovery.privacy_class)],
        ['public handle', recovery.handle],
        ...(verifiedMsg ? [['owner', recovery.owner]] : []),
        ['verified', verifiedMsg ? 'yes (read-only restore passed)' : 'not tested yet']
      ],
      choices: [
        ...(!verifiedMsg ? [{ value: 'verify', label: 'verify recovery file now', hint: 'read-only check · 0 OCT' }] : []),
        { value: 'continue', review: !verifiedMsg, label: verifiedMsg ? 'continue' : 'continue without verifying', hint: 'review optional setup steps' },
        ...(process.platform === 'darwin' ? [{ value: 'keychain', review: true, label: 'save ID and password in macOS keychain', hint: 'macOS login keychain' }] : []),
        { value: 'copy_circle', label: 'copy circle ID' },
        { value: 'copy_path', label: 'copy recovery file path' },
        ...(interactive ? [{ value: 'pause', label: 'finish here', hint: 'open later with octra' }] : [])
      ],
      initial: 0
    });
    if (action === 'pause') {
      throw new Error('setup paused. your circle is ready. keep your recovery file at ' + recoveryPath + ' and open octra to sign in later.');
    }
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
        verifiedMsg = `recovery verified on ${res.network}.`;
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
        attemptNote || 'share your charter, decision log and agent instructions across devices.'
      ],
      fields: [
        ['3 encrypted writes', 'memory/charter, memory/decisions, agents.md'],
        ['estimated fee', feeInfo?.starter_notes_oct ? '~' + feeInfo.starter_notes_oct + ' OCT' : '~0.003 OCT'],
        ['if skipped', 'built-in defaults remain active, save anytime with /playbook or /memory new']
      ],
      choices: [
        { value: 'seed', review: true, label: attemptNote ? 'retry remaining starter notes' : 'save 3 starter notes', hint: 'charge the setup wallet' },
        { value: 'skip', label: 'skip for now', hint: 'continue without writing notes (0 OCT)' }
      ],
      initial: 1
    });
    if (choice === 'skip') return;
    try {
      const res = await progress('preparing starter notes', { version, network: net.id, title: 'optional starter notes' },
        spin => seedStarterContexts(client, {
          cloudName, handle, networkId: net.id, rpcUrl: net.rpc_url, circleId, owner, privacyClass,
          onProgress: ({ index, total, slot, status }) => {
            const label = status === 'writing' ? 'saving' : status === 'existing' ? 'already saved' : 'saved';
            spin.update('[' + index + '/' + total + '] ' + label + ' ' + slot);
          }
        }));
      ok('starter notes ready (' + res.saved + '/' + res.total + ')');
      return;
    } catch (err) {
      attemptNote = `circle ready, but a starter note write did not finish (${err.message || err}). retry remaining notes or skip into the workspace.`;
    }
  }
}

export async function runSetupWizard(options) {
  for (;;) {
    try { return await setup(options); }
    catch (err) { if (err.code !== 'OCTRA_WELCOME') throw err; }
  }
}

async function setup({
  cloudCliPath,
  noShell = false,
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
  const sessionEvm = { priv32: null, address: '', record: null };
  const wipeSessionEvm = () => {
    if (sessionEvm.priv32) {
      sessionEvm.priv32.fill(0);
      sessionEvm.priv32 = null;
    }
  };
  process.once('exit', wipeSessionEvm);

  try {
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
      let recovery;
      await askField({
        interactive,
        version,
        network: presetNetwork,
        title: 'restore from recovery file',
        subtitle: 'enter the path to your saved .octra.json recovery file.',
        label: 'recovery file path',
        placeholder: '~/.../recovery-mainnet-oct....octra.json',
        validate: rawPath => {
          try { recovery = readRecoveryFile(path.resolve(expandHomePath(rawPath))); }
          catch { return 'cannot open this recovery file. check the path and file format.'; }
          if (presetNetwork && recovery.network !== presetNetwork) return 'choose the recovery file for ' + presetNetwork;
          return '';
        }
      });
      const net = resolveNetwork({ network: presetNetwork || recovery.network, rpcUrl: presetRpc || '' });
      if (net.id !== recovery.network) {
        throw new Error(`recovery file is for ${recovery.network}, not ${net.id}`);
      }
      await progress('checking ' + net.id, { version, network: net.id }, () => verifyRpcNetwork(new Rpc(net.rpc_url), net));
      const verified = await retrySetup({ interactive, version, network: net.id, title: 'could not unlock workspace' }, async () => {
        const password = await askSecret({
          interactive,
          version,
          network: net.id,
          title: 'unlock recovery file',
          subtitle: 'enter your workspace password to decrypt and verify this circle.',
          fields: [['network', net.label], ['circle ID', recovery.circle_id], ['handle', recovery.handle]],
          label: 'workspace password'
        });
        return progress('unlocking workspace', { version, network: net.id }, () =>
          verifyRecoveryRestore({ recovery, password, rpcUrl: net.rpc_url }));
      });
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
      await progress('checking ' + net.id, { version, network: net.id }, () => verifyRpcNetwork(new Rpc(net.rpc_url), net));
      circleId = await askField({
        interactive,
        version,
        network: net.id,
        title: 'join a circle',
        subtitle: 'enter the 47-character oct... circle ID you want to open.',
        fields: [['network', net.label]],
        label: 'circle ID',
        placeholder: 'oct...',
        validate: v => CIRCLE_RE.test(v) ? '' : 'invalid circle ID (expected 47-character oct... address)'
      });
      const handle = await askField({
        interactive,
        version,
        network: net.id,
        title: 'circle handle',
        subtitle: 'enter the handle used in this circle.',
        fields: [['network', net.label], ['circle ID', circleId]],
        label: 'handle',
        defaultValue: 'owner'
      });
      const vaultInput = await askSecret({
        interactive,
        version,
        network: net.id,
        title: 'encrypted recovery vault (optional)',
        subtitle: 'leave blank for public circles with an onchain vault, or paste V2:... for local-vault circles.',
        fields: [['network', net.label], ['circle ID', circleId], ['handle', handle]],
        label: 'vault V2:...',
        placeholder: 'optional, press enter to skip',
        optional: true
      });
      client = await retrySetup({ interactive, version, network: net.id, title: 'could not unlock workspace' }, async () => {
        const password = await askSecret({
          interactive,
          version,
          network: net.id,
          title: 'unlock circle',
          subtitle: 'enter your workspace password.',
          fields: [['network', net.label], ['circle ID', circleId], ['handle', handle]],
          label: 'workspace password'
        });
        return progress('unlocking workspace', { version, network: net.id }, () =>
          AgentCloudClient.unlock({ rpcUrl: net.rpc_url, network: net.id, circleId, password, vaultV2: vaultInput, handle }));
      });
      const st = await progress('loading workspace', { version, network: net.id }, () => client.getStatus());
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
      while (!net) {
        const pickedNet = await chooseMenu({
          interactive,
          version,
          title: interactive ? 'setup · step 1 of 6 · choose network' : 'choose network',
          subtitle: 'choose where your circle will live. you can review fees before you deploy.',
          choices: [
            { value: 'devnet', label: 'devnet (test OCT)', hint: 'try octra with test funds', note: 'test network. circle code is scoped by default.' },
            { value: 'mainnet', label: 'mainnet (real OCT)', hint: 'fund directly or bridge wOCT', note: 'uses real OCT. circle code is public. workspace notes and secrets are encrypted on your device.' },
            ...(interactive ? [{ value: 'privacy', label: 'privacy and encryption', hint: 'what others can see' }] : [])
          ],
          initial: 0
        });
        if (pickedNet === 'privacy') {
          await chooseMenu({
            interactive,
            version,
            title: 'how octra privacy works',
            subtitle: 'what stays private and what appears onchain',
            body: setupPrivacyNotes,
            choices: [{ value: 'back', label: 'back to network selection' }],
            initial: 0
          });
          continue;
        }
        net = resolveNetwork({ network: pickedNet });
      }
    }

    const resolvedPrivacy = resolvePrivacyForNetwork(privacyClass, net.id, {
      explicit: Boolean(privacyExplicit || privacyClass)
    });
    const rpc = new Rpc(net.rpc_url);
    await progress('checking ' + net.id, { version, network: net.id }, () => verifyRpcNetwork(rpc, net));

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
          const pendingBridge = setupState.bridge;
          const archive = await chooseMenu({
            interactive, version, network: net.id,
            title: 'start over with a different wallet?',
            subtitle: pendingBridge
              ? 'a bridge payment to this wallet is recorded on this device. archiving does not cancel or redirect incoming OCT.'
              : 'the previous wallet stays in a private local backup. its balance does not move.',
            fields: [
              ['current wallet', setupState.wallet.address],
              ['current balance', reconciled.balance_oct == null ? 'unknown' : reconciled.balance_oct + ' OCT'],
              ...(pendingBridge ? [['pending bridge', pendingBridge.amount + ' wOCT (' + (pendingBridge.hash || pendingBridge.status || 'unconfirmed') + ')']] : []),
              ['backup', backupPath]
            ],
            choices: [
              { value: 'cancel', label: 'keep current setup' },
              { value: 'archive', label: 'archive wallet and start over', review: true }
            ]
          });
          if (archive !== 'archive') continue;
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
    const stepLabels = { deploy: 'deployment', init: 'initialization', member_keys: 'member access', vault: 'vault' };
    const feeInfo = await progress('estimating setup fees', { version, network: net.id }, () => estimateSetupFees(rpc, wasmPath, setupOpts));

    const showPrivacySpecs = async () => {
      return chooseMenu({
        interactive,
        version,
        network: net.id,
        title: 'privacy, fees, and public handle',
        subtitle: privacyDisplayLabel(resolvedPrivacy),
        body: setupPrivacyNotes,
        fields: [
          ['encryption', 'AES-256-GCM on this device'],
          ['network', net.label],
          ['circle privacy', privacyDisplayLabel(resolvedPrivacy)],
          ['public handle', 'stored unencrypted onchain (recommended default: owner)'],
          ['key wrapping', effectiveIncludeOwnerWrap ? 'hybrid P-256 + scrypt password wrap' : 'symmetric-only (scrypt password wrap, no onchain P-256 key)'],
          ['wallet vault', effectiveLocalVault ? 'local only (not written onchain)' : 'encrypted scrypt V2 backup onchain + local'],
          ['required setup', `${reqStepNames.length} steps (~${feeInfo.required_total_oct} OCT, recommended balance ${recommendedFundingOct(net, BigInt(feeInfo.required_total_raw))} OCT)`],
          ['starter notes', `optional afterward (3 writes, ~${feeInfo.starter_notes_oct} OCT)`],
          ['agent scope', 'circle-only by default (no local files unless granted via /dir)'],
          ['approvals', 'transfers and signatures always require explicit confirmation']
        ],
        choices: interactive ? [{ value: 'back', label: 'back to deployment review' }] : [
          { value: 'continue', label: 'continue setup', hint: 'choose workspace name, handle, and password' },
          { value: 'cancel', label: 'cancel setup', hint: 'exit without creating keys or spending OCT' }
        ],
        initial: 0
      });
    };

    if (!resuming && !interactive) {
      const privChoice = await showPrivacySpecs();
      if (privChoice !== 'continue') throw new Error('setup cancelled');
    }

    const cloudName = (resuming && setupState.cloud_name)
      ? setupState.cloud_name
      : await askField({
          interactive,
          version,
          network: net.id,
          title: interactive ? 'setup · step 2 of 6 · name your workspace' : 'name your workspace',
          subtitle: 'this name is encrypted on your device. choose a name you will recognize.',
          fields: [['network', net.label]],
          label: 'workspace name',
          defaultValue: 'my octra workspace'
        });
    const handle = (resuming && setupState.handle)
      ? setupState.handle
      : await askField({
          interactive,
          version,
          network: net.id,
          title: interactive ? 'setup · step 2 of 6 · public handle' : 'choose a public handle',
          subtitle: 'anyone can read this handle onchain. use 3 to 32 characters or press enter for the default.',
          fields: [['network', net.label], ['workspace', cloudName]],
          label: 'public handle',
          defaultValue: 'owner',
          validate: v => v.length < 3 || v.length > 32 ? 'use between 3 and 32 characters' : ''
        });

    const initialized = resuming && setupState.steps?.init?.status === 'confirmed';
    const allConfirmed = initialized && reconciled.action === 'ready' && setupState.circle_id;
    const resumePassword = () => askSecret({
      interactive,
      version,
      network: net.id,
      title: 'resume workspace setup',
      subtitle: 'enter the workspace password used for this setup.',
      fields: [['network', net.label], ['workspace', cloudName], ['handle', handle]],
      label: 'workspace password',
      validate: v => v.length < 12 ? 'password must be at least 12 characters' : ''
    });
    let password = '';
    if (initialized) {
      const options = {
        interactive, version, network: net.id,
        title: allConfirmed ? 'could not open confirmed circle' : 'could not open saved circle',
        subtitle: 'check your workspace password and connection. setup progress is saved.'
      };
      const opened = await retrySetup(options, async () => {
        password = await resumePassword();
        const existing = await progress('checking the saved circle', { version, network: net.id, title: 'resume workspace setup' },
          () => AgentCloudClient.unlock({ rpcUrl: net.rpc_url, network: net.id, circleId: setupState.circle_id,
            password, wallet: setupState.wallet, handle }));
        if (!allConfirmed && existing.circleId !== setupState.circle_id) {
          throw new Error('the active circle has changed. check the saved circle before resuming.');
        }
        return existing;
      });
      if (allConfirmed) client = opened;
    } else {
      const pwMode = await chooseMenu({
        interactive,
        version,
        network: net.id,
        title: interactive ? 'setup · step 3 of 6 · workspace password' : 'workspace password',
        subtitle: 'octra cannot recover your circle ID or password. save it separately from the recovery file.',
        choices: [
          { value: 'generate', label: 'generate a password', hint: '24 random characters, grouped for copying' },
          { value: 'custom', label: 'enter my own password', hint: 'at least 12 characters' }
        ],
        initial: 0
      });
      if (pwMode === 'generate') {
        password = generatePassphrase();
        await showGeneratedPassword(password, { interactive, version, network: net.id });
      } else {
        password = await askSecret({
          interactive,
          version,
          network: net.id,
          title: interactive ? 'setup · step 3 of 6 · choose password' : 'choose workspace password',
          subtitle: 'octra cannot recover your circle ID or password. use at least 12 characters.',
          fields: [['network', net.label], ['workspace', cloudName]],
          label: 'workspace password',
          validate: v => v.length < 12 ? 'password must be at least 12 characters' : ''
        });
        await askSecret({
          interactive,
          version,
          network: net.id,
          title: interactive ? 'setup · step 3 of 6 · confirm password' : 'confirm workspace password',
          subtitle: 're-enter your password to confirm it matches.',
          fields: [['network', net.label], ['workspace', cloudName]],
          label: 'confirm password',
          validate: v => v !== password ? 'passwords do not match' : ''
        });
      }
    }

    let wallet = setupState?.wallet || null;
    if (!wallet) {
      while (!wallet) {
        const wMode = await chooseMenu({
          interactive,
          version,
          network: net.id,
          title: interactive ? 'setup · step 4 of 6 · primary octra wallet' : ('primary wallet / ' + net.id),
          subtitle: 'octra saves the wallet before funding. keep a small balance here.',
          choices: [
            { value: 'generate', label: 'generate a new octra wallet', hint: 'saved locally (0600) before funding' },
            { value: 'import', label: 'import an existing wallet file', hint: 'JSON wallet file' }
          ],
          initial: 0
        });
        if (wMode === 'import') {
          await askField({
            interactive,
            version,
            network: net.id,
            title: 'import octra wallet file',
            subtitle: 'enter the path to an existing JSON wallet file.',
            fields: [['network', net.label]],
            backToMenu: true,
            label: 'wallet JSON path',
            placeholder: '~/wallet.json',
            validate: value => {
              try { wallet = normalizeWallet(JSON.parse(fs.readFileSync(expandHomePath(value), 'utf8'))); }
              catch { return 'cannot import this wallet. check the path and octra wallet format.'; }
              return '';
            }
          });
        } else {
          wallet = generateWallet();
        }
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

    let deployed;
    if (allConfirmed) {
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
      if (!interactive) {
        clearScreen();
        for (const ln of renderOctraEmblem({
          version,
          subtitle: `setup / ${net.id}`,
          meta: `${cloudName} / ${handle}`
        })) {
          console.log(ln);
        }
      }
      sessionEvm.record = setupState.bridge?.recipient === wallet.address ? setupState.bridge : null;
      sessionEvm.remember = record => {
        const next = saveSetupState(net.id, { ...setupState, bridge: { ...record } });
        setupState = next;
        sessionEvm.record = record;
      };
      const balanceRaw = await waitForFunding(rpc, wallet.address, minRaw, net, { interactive, version, sessionEvm });
      const balanceOct = formatOctRaw(balanceRaw);
      const reqRaw = remaining.raw;
      const remainRaw = balanceRaw > reqRaw
        ? balanceRaw - reqRaw
        : 0n;
      const remainingSteps = remaining.count;

      let confirmChoice = '';
      while (true) {
        confirmChoice = await chooseMenu({
          interactive,
          version,
          network: net.id,
          title: interactive ? 'setup · step 6 of 6 · confirm deployment' : 'confirm deployment',
          subtitle: remainingSteps + ' paid transaction' + (remainingSteps === 1 ? '' : 's') +
            ' on ' + net.id + '. optional starter notes cost extra.',
          fields: [
            ['network', net.label],
            ['octra address', wallet.address],
            ['confirmed balance', balanceOct + ' OCT'],
            ['circle privacy', privacyDisplayLabel(effectivePrivacy)],
            ['public handle', handle + ' (visible onchain)'],
            ['remaining steps', reqStepNames.filter(name => setupState.steps[name]?.status !== 'confirmed').map(name => stepLabels[name] || name).join(', ') || 'finish setup'],
            ['estimated fee', `~${remaining.oct} OCT`],
            ['balance after fees', `~${formatOctRaw(remainRaw)} OCT`]
          ],
          choices: [
            { value: 'pause', label: 'pause setup', hint: 'keep this wallet and resume later' },
            { value: 'deploy', review: true, label: `confirm and deploy (${remainingSteps} step${remainingSteps === 1 ? '' : 's'})`, hint: 'use OCT on ' + net.id },
            ...(interactive ? [{ value: 'details', label: 'privacy and fees', hint: 'see what is public' }] : [])
          ],
          initial: 0
        });
        if (confirmChoice === 'details') {
          await showPrivacySpecs();
          continue;
        }
        break;
      }
      if (confirmChoice !== 'deploy') {
        say('setup paused cleanly. your wallet and balance remain saved in ' + setupStatePath(net.id), t.gold);
        throw new Error('setup paused before deployment');
      }

      const stepOrder = Object.fromEntries(reqStepNames.map((name, i) => [name, i + 1]));
      const totalSteps = reqStepNames.length;
      const firstStep = reqStepNames.find(name => setupState.steps[name]?.status !== 'confirmed');
      const showStep = label => startInlineSpinner(label, {
        version, network: net.id, title: resuming ? 'resume workspace setup' : 'setting up your circle'
      });
      const prepareStep = step => showStep(step ? `[${stepOrder[step]}/${totalSteps}] preparing ${stepLabels[step] || step}` : 'finishing setup');
      let spin = prepareStep(firstStep);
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
              spin = showStep(`[${idx}/${totalSteps}] waiting for ${stepLabels[step]} confirmation${tx_hash ? ' (' + String(tx_hash).slice(0, 10) + ')' : ''}`);
            } else if (status === 'confirmed') {
              spin.stop();
              ok(`[${idx}/${totalSteps}] ${stepLabels[step] || step} confirmed${circle_id && step === 'deploy' ? ' (' + circle_id + ')' : ''}`);
              const next = reqStepNames.find(name => setupState.steps[name]?.status !== 'confirmed');
              if (next) spin = prepareStep(next);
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

    if (sessionEvm.priv32 && typeof client?.importWallet === 'function') {
      const saveEth = await chooseMenu({
        interactive,
        version,
        network: net.id,
        title: 'save ethereum wallet to encrypted vault?',
        subtitle: 'optional. stores your ethereum key encrypted in your owner-only circle vault.',
        fields: [
          ['ethereum address', sessionEvm.address],
          ['access policy', 'owner-only (agents cannot read private keys)']
        ],
        choices: [
          { value: 'skip', label: 'skip and discard from memory', hint: 'safe default, nothing stored onchain' },
          { value: 'save', review: true, label: 'save into encrypted circle vault', hint: 'paid circle write, listed in wallets (tab 2)' }
        ],
        initial: 0
      });
      if (saveEth === 'save') {
        const impSpin = startInlineSpinner('saving ethereum wallet to encrypted owner vault');
        try {
          await client.importWallet({
            name: 'ethereum',
            chain: 'evm',
            secretInput: '0x' + sessionEvm.priv32.toString('hex'),
            description: 'imported during mainnet bridge onboarding'
          });
          impSpin.stop();
          ok('saved ethereum wallet (' + sessionEvm.address + ') to encrypted vault');
        } catch (err) {
          impSpin.stop();
          await chooseMenu({ interactive, version, network: net.id, title: 'wallet save unconfirmed',
            body: ['check wallets (tab 2) before trying again. keep your original wallet backup.'],
            choices: [{ value: 'continue', label: 'continue setup' }] });
        }
      }
      sessionEvm.priv32.fill(0);
      sessionEvm.priv32 = null;
    }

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

  await finishAgents({ client, interactive, version, cloudCliPath, noShell });

  if (spawnDaemon) {
    await progress('opening your local session', { version, network: client.network }, () => spawnDaemon(client, 1800));
    ok('agent session open / locks after 30 minutes of inactivity');
  }
  return client;
  } finally {
    process.off('exit', wipeSessionEvm);
    wipeSessionEvm();
  }
}

async function finishAgents({ client, interactive, version, cloudCliPath, noShell }) {
  const context = { interactive, version, network: client.network || '' };
  const subs = await progress('checking local agents', context, () => inspectAllAgentsAsync()).catch(() => []);
  const installed = subs.filter(s => s.installed);
  const eligible = installed.filter(s => s.authenticated && !s.wired);
  const results = [];
  if (eligible.length) {
    const mode = await chooseMenu({
      ...context, title: 'connect agents (optional)',
      subtitle: 'add octra tools to a signed-in agent on this device. no agent runs now.',
      body: ['change access later in the agents tab. local tools require a separate choice.'],
      fields: installed.map(s => [
        agentDisplayName(s.id),
        !s.authenticated ? 'sign in needed' : s.wired ? 'connected' :
          adapterAccessPolicy(s.id).circleOnlySupported ? 'ready for circle-only access' : 'needs local-tool consent before use'
      ]),
      choices: [
        { value: 'one', label: 'choose an agent', hint: 'show signed-in agents' },
        ...(eligible.length > 1 ? [{ value: 'all', label: 'connect all signed-in agents', hint: eligible.length + ' configurations', review: true }] : []),
        { value: 'skip', label: 'skip for now', hint: 'use the agents tab later' }
      ]
    });
    const chosen = mode === 'one' ? await chooseMenu({
      ...context, title: 'connect an agent',
      subtitle: 'add the octra MCP server to this agent on this device.',
      choices: [
        ...eligible.map(s => ({
          value: s.id, label: agentDisplayName(s.id), review: true,
          hint: adapterAccessPolicy(s.id).circleOnlySupported ? 'circle-only available' : 'requires local-tool consent'
        })),
        { value: 'skip', label: 'skip for now' }
      ]
    }) : mode;
    for (const agent of eligible.filter(s => chosen === 'all' || s.id === chosen)) {
      const label = agentDisplayName(agent.id);
      const res = await progress('connecting ' + label, context, () =>
        connectAgent(agent.id, { forceLogin: false, skipLogin: true, cloudCliPath })).catch(() => ({ ok: false }));
      results.push([label, res.ok ? 'connected' : 'could not connect, retry in the agents tab']);
    }
  }
  const hint = !installed.length ? 'no agents detected. open agents (tab 3) to connect one or use /model local.'
    : 'press 3 to open agents and manage access. type @ to choose who receives a message.';
  if (interactive) {
    await chooseMenu({
      ...context, title: 'workspace ready', subtitle: hint,
      fields: [['circle ID', client.circleId], ...results],
      body: ['the local session locks after 30 minutes of inactivity. use /lock or octra lock to close it sooner.'],
      choices: [{ value: 'continue', label: noShell ? 'finish and start local session' : 'open workspace' }]
    });
  } else {
    for (const [name, result] of results) say(name + ' / ' + result);
    say(hint);
  }
}
