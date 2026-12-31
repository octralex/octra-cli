import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { adapterAccessPolicy } from './access.mjs';
import { agentDisplayName } from './agents.mjs';
import { evmAddressFromPriv, formatDecimalUnits, keccak256, parsePrivHex32 } from './chains.mjs';
import { CIRCLE_RE } from './crypto.mjs';
import { getAgentModel, modelCliArgs } from './models.mjs';
import { formatOctRaw, parseOctRaw } from './networks.mjs';
import { buildOctraDocsReference, OCTRA_BRIDGE_CONTRACTS } from './octra-docs.mjs';
import { childEnvironment } from './process-env.mjs';
import {
  executeReadOnlyChainCall,
  fetchExternalBalance,
  fetchExternalTokens,
  prepareChainTxProposal,
  signAndBroadcastChainTx
} from './wallets.mjs';

const selector = sig => '0x' + keccak256(Buffer.from(sig, 'utf8')).subarray(0, 4).toString('hex');

export const BRIDGE_SELECTORS = Object.freeze({
  paused: selector('paused()'),
  burnCapPerTx: selector('burnCapPerTx()'),
  burnCapDaily: selector('burnCapDaily()'),
  burnedToday: selector('burnedToday()'),
  burnToOctra: selector('burnToOctra(string,uint256)')
});

const EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const UINT256_MAX = (1n << 256n) - 1n;
const MAX_BRIDGE_GAS_LIMIT = 1000000n;
const MAX_BRIDGE_FEE_WEI = 500000000000000000n;
const MAX_AGENT_OUTPUT_BYTES = 512 * 1024;
const KILL_GRACE_MS = 2000;
const EMBEDDED_HEX_KEY_RE = /(?:^|[^0-9a-fA-F])(?:0x)?[0-9a-fA-F]{64}(?:[0-9a-fA-F]{64})?(?![0-9a-fA-F])/;
const EMBEDDED_VAULT_RE = /\b(?:V2|PW1|PW2|W2|E2E3):[A-Za-z0-9+/=:-]{24,}/;
const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i;
const OCTRA_B64_KEY_RE = /(?:^|[\s"'`({[:=,;])(?:[A-Za-z0-9+/]{43}=|[A-Za-z0-9+/]{86}==)(?=$|[\s"'`)\]}.,;!?])/;
const LABELED_B64URL_KEY_RE = /\b(?:priv(?:ate)?[_-]?key|secret[_-]?key|seed|key)\s*[:=]\s*["']?[A-Za-z0-9_-]{43,44}["']?(?=$|[\s,.)\]};!?])/i;
const NON_BIP39_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'are', 'was', 'were', 'been', 'being',
  'does', 'did', 'has', 'had', 'would', 'could', 'should', 'not', 'your', 'our',
  'their', 'them', 'its', 'these', 'those', 'here', 'than', 'many', 'most',
  'cannot', 'onto', 'dont', 'cant', 'wont', 'doesnt', 'didnt', 'isnt', 'arent',
  'whats', 'thats', 'heres', 'theres', 'octra', 'woct', 'mainnet', 'devnet', 'testnet',
  'ethereum', 'solana', 'eth', 'oct', 'evm', 'erc', 'cli', 'tui', 'rpc', 'mcp', 'api',
  'fees', 'funds', 'chains', 'tokens', 'coins', 'wallets', 'circles', 'steps', 'keys',
  'notes', 'costs', 'works', 'needs', 'wants', 'hours', 'days', 'txs', 'apps', 'docs',
  'sending', 'bridging', 'swapping', 'using', 'trying', 'working', 'getting', 'taking',
  'making', 'doing', 'going', 'coming', 'waiting', 'paying', 'buying', 'selling',
  'checking', 'funding', 'creating', 'joining', 'deploy', 'backup', 'restore',
  'password', 'swaps', 'bridged', 'funded', 'deployed', 'unlocked', 'locked',
  'synced', 'metamask', 'uniswap', 'coinbase', 'binance', 'phantom', 'etherscan', 'routescan'
]);
const SIGNAL_CLEANUP = Symbol.for('octra.signalCleanup');

export function assertSafeOnboardingQuestion(question) {
  const s = String(question || '').trim();
  if (!s) return '';
  if (EMBEDDED_HEX_KEY_RE.test(s)) {
    throw new Error('never paste a private key or 64-hex secret into an onboarding question');
  }
  if (PEM_KEY_RE.test(s) || EMBEDDED_VAULT_RE.test(s) || OCTRA_B64_KEY_RE.test(s) || LABELED_B64URL_KEY_RE.test(s)) {
    throw new Error('never paste a key, vault blob, or recovery secret into an onboarding question');
  }
  let run = 0;
  for (const tok of s.toLowerCase().split(/[^a-z]+/).filter(Boolean)) {
    run = /^[a-z]{3,8}$/.test(tok) && !NON_BIP39_WORDS.has(tok) ? run + 1 : 0;
    if (run >= 12) throw new Error('never paste a seed phrase into an onboarding question');
  }
  return s;
}

function decodeUint256Hex(hex) {
  const s = String(hex || '').trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(s)) throw new Error('unexpected uint256 response from ethereum bridge');
  return BigInt(s);
}

export function encodeBurnToOctra(octraRecipient, amountRaw) {
  const recipient = String(octraRecipient || '').trim();
  if (!CIRCLE_RE.test(recipient)) {
    throw new Error('valid 47-character oct... recipient address required for bridge');
  }
  const amt = typeof amountRaw === 'bigint' ? amountRaw : BigInt(String(amountRaw || '0'));
  if (amt <= 0n || amt > UINT256_MAX) {
    throw new Error('bridge wOCT amount must be a positive integer in raw 6-decimal units');
  }
  const strBuf = Buffer.from(recipient, 'utf8');
  const paddedLen = Math.ceil(strBuf.length / 32) * 32;
  const paddedStr = Buffer.concat([strBuf, Buffer.alloc(paddedLen - strBuf.length)]);
  return (
    BRIDGE_SELECTORS.burnToOctra +
    (64n).toString(16).padStart(64, '0') +
    amt.toString(16).padStart(64, '0') +
    BigInt(strBuf.length).toString(16).padStart(64, '0') +
    paddedStr.toString('hex')
  );
}

export function decodeBurnToOctra(dataHex) {
  const cleanHex = String(dataHex || '').trim().toLowerCase();
  if (!cleanHex.startsWith(BRIDGE_SELECTORS.burnToOctra)) {
    throw new Error('calldata does not invoke burnToOctra(string,uint256)');
  }
  const body = cleanHex.slice(10);
  if (body.length !== 320 || !/^[0-9a-f]+$/.test(body)) {
    throw new Error('malformed burnToOctra calldata');
  }
  const offset = BigInt('0x' + body.slice(0, 64));
  const amountRaw = BigInt('0x' + body.slice(64, 128));
  if (offset !== 64n) throw new Error('unexpected burnToOctra string offset');
  if (amountRaw <= 0n) throw new Error('burnToOctra amount must be greater than zero');
  const byteLen = Number(BigInt('0x' + body.slice(128, 192)));
  const strHex = body.slice(192);
  if (!Number.isSafeInteger(byteLen) || byteLen !== 47 || strHex.length < byteLen * 2) {
    throw new Error('unexpected burnToOctra recipient length');
  }
  const trailing = strHex.slice(byteLen * 2);
  if (/[^0]/.test(trailing)) throw new Error('non-zero padding in burnToOctra calldata');
  const octraRecipient = Buffer.from(strHex.slice(0, byteLen * 2), 'hex').toString('utf8');
  if (!CIRCLE_RE.test(octraRecipient)) {
    throw new Error('decoded burnToOctra recipient is not a valid oct... address');
  }
  return {
    octraRecipient,
    amountRaw: amountRaw.toString(),
    amountWoct: formatOctRaw(amountRaw)
  };
}

export async function fetchMainnetBridgeStatus({ rpcUrl = '' } = {}) {
  const bridge = OCTRA_BRIDGE_CONTRACTS.ethereum_bridge_address;
  const chainCall = await executeReadOnlyChainCall({ chain: 'evm', rpcUrl, method: 'eth_chainId', params: [] });
  const chainId = Number(BigInt(chainCall.result || '0x0'));
  if (chainId !== OCTRA_BRIDGE_CONTRACTS.ethereum_chain_id) {
    throw new Error('ethereum RPC reported chain ' + chainId + ' (expected mainnet chain 1)');
  }
  const [pausedRes, capTxRes, capDailyRes, burnedRes] = await Promise.all([
    executeReadOnlyChainCall({ chain: 'evm', rpcUrl, method: 'eth_call', params: [{ to: bridge, data: BRIDGE_SELECTORS.paused }, 'latest'] }),
    executeReadOnlyChainCall({ chain: 'evm', rpcUrl, method: 'eth_call', params: [{ to: bridge, data: BRIDGE_SELECTORS.burnCapPerTx }, 'latest'] }),
    executeReadOnlyChainCall({ chain: 'evm', rpcUrl, method: 'eth_call', params: [{ to: bridge, data: BRIDGE_SELECTORS.burnCapDaily }, 'latest'] }),
    executeReadOnlyChainCall({ chain: 'evm', rpcUrl, method: 'eth_call', params: [{ to: bridge, data: BRIDGE_SELECTORS.burnedToday }, 'latest'] })
  ]);
  const paused = decodeUint256Hex(pausedRes.result) !== 0n;
  const capPerTx = decodeUint256Hex(capTxRes.result);
  const capDaily = decodeUint256Hex(capDailyRes.result);
  const burnedToday = decodeUint256Hex(burnedRes.result);
  const dailyRemaining = capDaily > burnedToday ? capDaily - burnedToday : 0n;
  return {
    chain_id: chainId,
    bridge_contract: bridge,
    woct_contract: OCTRA_BRIDGE_CONTRACTS.woct_address,
    paused,
    cap_per_tx_raw: capPerTx.toString(),
    cap_per_tx_woct: formatOctRaw(capPerTx),
    cap_daily_raw: capDaily.toString(),
    cap_daily_woct: formatOctRaw(capDaily),
    burned_today_raw: burnedToday.toString(),
    burned_today_woct: formatOctRaw(burnedToday),
    daily_remaining_raw: dailyRemaining.toString(),
    daily_remaining_woct: formatOctRaw(dailyRemaining)
  };
}

export async function fetchEthereumFundingSnapshot({ address, rpcUrl = '' } = {}) {
  const addr = String(address || '').trim();
  if (!EVM_ADDR_RE.test(addr)) throw new Error('expected 0x followed by 40 hex characters');
  const [ethBal, tokRes, bridge] = await Promise.all([
    fetchExternalBalance({ chain: 'evm', address: addr, rpcUrl }),
    fetchExternalTokens({ chain: 'evm', address: addr, rpcUrl, tokenAddresses: [OCTRA_BRIDGE_CONTRACTS.woct_address] }),
    fetchMainnetBridgeStatus({ rpcUrl })
  ]);
  const woctTok = (tokRes.tokens || []).find(
    x => String(x.contract || '').toLowerCase() === OCTRA_BRIDGE_CONTRACTS.woct_address.toLowerCase()
  );
  const woctRaw = BigInt(woctTok?.amount_raw || '0');
  return {
    address: addr,
    eth_balance: ethBal.balance,
    eth_raw: ethBal.balance_raw,
    woct_balance: formatOctRaw(woctRaw),
    woct_raw: woctRaw.toString(),
    bridge
  };
}

export function parseEvmPrivateKeyForOnboarding(secretInput) {
  const priv32 = parsePrivHex32(secretInput);
  const address = evmAddressFromPriv(priv32);
  return { priv32, address };
}

export async function prepareWoctBridgeTx({ evmAddress, octraRecipient, amountWoct, rpcUrl = '' } = {}) {
  const addr = String(evmAddress || '').trim();
  const recipient = String(octraRecipient || '').trim();
  if (!EVM_ADDR_RE.test(addr)) throw new Error('invalid ethereum sender address');
  if (!CIRCLE_RE.test(recipient)) throw new Error('invalid octra recipient address');
  const amountRaw = BigInt(parseOctRaw(amountWoct, false));
  if (amountRaw <= 0n) throw new Error('bridge amount must be greater than zero');

  const snapshot = await fetchEthereumFundingSnapshot({ address: addr, rpcUrl });
  const { bridge } = snapshot;
  if (bridge.paused) throw new Error('the ethereum mainnet octra bridge is currently paused');
  if (amountRaw > BigInt(bridge.cap_per_tx_raw)) {
    throw new Error(`amount ${formatOctRaw(amountRaw)} wOCT exceeds per-transaction bridge cap (${bridge.cap_per_tx_woct} wOCT)`);
  }
  if (amountRaw > BigInt(bridge.daily_remaining_raw)) {
    throw new Error(`amount ${formatOctRaw(amountRaw)} wOCT exceeds remaining daily bridge cap (${bridge.daily_remaining_woct} wOCT)`);
  }
  if (BigInt(snapshot.woct_raw) < amountRaw) {
    throw new Error(`insufficient wOCT on ethereum (${snapshot.woct_balance} wOCT available, need ${formatOctRaw(amountRaw)} wOCT)`);
  }
  if (BigInt(snapshot.eth_raw) <= 0n) {
    throw new Error('no ETH available on ethereum mainnet for gas');
  }

  const data = encodeBurnToOctra(recipient, amountRaw);
  const prepared = await prepareChainTxProposal({
    walletMeta: { chain: 'evm', address: addr, rpc_url: rpcUrl },
    to: OCTRA_BRIDGE_CONTRACTS.ethereum_bridge_address,
    amount: '0',
    data
  });
  if (prepared.chain !== 'evm' || Number(prepared.chain_id) !== OCTRA_BRIDGE_CONTRACTS.ethereum_chain_id) {
    throw new Error('prepared bridge transaction did not target ethereum mainnet');
  }
  if (String(prepared.to || '').toLowerCase() !== OCTRA_BRIDGE_CONTRACTS.ethereum_bridge_address.toLowerCase()) {
    throw new Error('prepared bridge transaction target mismatch');
  }
  if (prepared.gas_estimated === false) {
    throw new Error('ethereum gas estimation failed for burnToOctra, refusing fallback gas limit');
  }
  const gasLim = BigInt(prepared.gas_limit || '0');
  const maxFeeWei = BigInt(prepared.max_fee_wei || '0');
  const prioFeeWei = BigInt(prepared.max_priority_fee_wei || '0');
  if (gasLim < 21000n || gasLim > MAX_BRIDGE_GAS_LIMIT) {
    throw new Error('estimated ethereum gas limit is outside the safe bridge range (21,000 to 1,000,000)');
  }
  if (maxFeeWei <= 0n || maxFeeWei < prioFeeWei) {
    throw new Error('invalid ethereum gas fee quote from RPC');
  }
  const estMaxFeeWei = gasLim * maxFeeWei;
  if (estMaxFeeWei > MAX_BRIDGE_FEE_WEI) {
    throw new Error('estimated ethereum gas fee exceeds the 0.5 ETH local safety cap');
  }
  if (estMaxFeeWei > BigInt(snapshot.eth_raw)) {
    throw new Error(
      `insufficient ETH for estimated gas (${snapshot.eth_balance} ETH available, max fee ~${formatDecimalUnits(estMaxFeeWei, 18)} ETH)`
    );
  }
  return {
    ok: true,
    snapshot,
    octra_recipient: recipient,
    woct_amount: formatOctRaw(amountRaw),
    woct_raw: amountRaw.toString(),
    bridge_contract: OCTRA_BRIDGE_CONTRACTS.ethereum_bridge_address,
    woct_contract: OCTRA_BRIDGE_CONTRACTS.woct_address,
    prepared
  };
}

export async function signAndBroadcastWoctBridge({ priv32, prepared, expectedRecipient = '', expectedWoctRaw = '', onSigned = null } = {}) {
  if (!Buffer.isBuffer(priv32) || priv32.length !== 32) {
    throw new Error('valid 32-byte ethereum signing key required');
  }
  if (!prepared || prepared.family !== 'evm' || prepared.chain !== 'evm' || Number(prepared.chain_id) !== 1) {
    throw new Error('bridge broadcast requires a prepared ethereum mainnet transaction');
  }
  if (prepared.simulation_ok !== true) {
    throw new Error('bridge simulation did not pass, refusing to sign');
  }
  if (prepared.gas_estimated !== true) {
    throw new Error('bridge gas estimation did not succeed, refusing to sign');
  }
  if (!expectedRecipient || !CIRCLE_RE.test(String(expectedRecipient).trim())) {
    throw new Error('expected octra recipient is required before signing');
  }
  if (!expectedWoctRaw || BigInt(String(expectedWoctRaw)) <= 0n) {
    throw new Error('expected wOCT raw amount is required before signing');
  }
  if (String(prepared.to || '').toLowerCase() !== OCTRA_BRIDGE_CONTRACTS.ethereum_bridge_address.toLowerCase()) {
    throw new Error('bridge contract address mismatch, refusing to sign');
  }
  if (String(prepared.amount_raw || '0') !== '0') {
    throw new Error('burnToOctra must send 0 ETH value, refusing to sign');
  }
  const gasLim = BigInt(prepared.gas_limit || '0');
  const maxFeeWei = BigInt(prepared.max_fee_wei || '0');
  const prioFeeWei = BigInt(prepared.max_priority_fee_wei || '0');
  if (gasLim < 21000n || gasLim > MAX_BRIDGE_GAS_LIMIT || maxFeeWei <= 0n || maxFeeWei < prioFeeWei) {
    throw new Error('bridge transaction gas parameters are outside safe bounds, refusing to sign');
  }
  if (gasLim * maxFeeWei > MAX_BRIDGE_FEE_WEI) {
    throw new Error('bridge transaction gas fee exceeds 0.5 ETH local cap, refusing to sign');
  }
  const decoded = decodeBurnToOctra(prepared.data);
  if (decoded.octraRecipient !== String(expectedRecipient).trim()) {
    throw new Error('decoded bridge recipient mismatch, refusing to sign');
  }
  if (decoded.amountRaw !== String(expectedWoctRaw)) {
    throw new Error('decoded bridge amount mismatch, refusing to sign');
  }
  const secretJson = JSON.stringify({ private_key_hex: '0x' + priv32.toString('hex') });
  return signAndBroadcastChainTx({ walletSecretValue: secretJson, prepared, onSigned });
}

export function buildPreCirclePrompt({
  networkId = 'mainnet',
  octraAddress = '',
  minOct = '2',
  recommendedOct = '5',
  evmSummary = '',
  question = ''
} = {}) {
  const cleanQuestion = assertSafeOnboardingQuestion(
    String(question || 'Walk me through funding my pending Octra wallet or bridging wOCT from Ethereum to OCT.').trim().slice(0, 2000)
  );
  const docsRef = buildOctraDocsReference({ networkId });
  const lines = [
    'You are helping a user complete Octra CLI onboarding BEFORE their Circle is deployed.',
    'Keep your reply short, clear, and practical (numbered steps on separate lines, no semicolons).',
    'Never ask the user to paste a private key, seed phrase, or password into chat.',
    'You cannot sign or broadcast transactions here. Explain exact actions the user can run in Octra CLI or https://bridge.octra.org/.',
    '',
    '## Current onboarding state (public info only)',
    `- network: ${networkId}`,
    ...(octraAddress ? [`- pending octra wallet: ${octraAddress}`] : []),
    `- funding target: at least ${minOct} OCT (${recommendedOct} OCT recommended)`,
    ...(evmSummary ? [`- checked ethereum wallet: ${evmSummary}`] : []),
    '',
    docsRef,
    '',
    '## User question',
    cleanQuestion
  ];
  return lines.join('\n');
}

function parseJsonAgentReply(agentId, raw) {
  const s = String(raw || '').trim();
  if (!s) return { text: '', isError: false };
  if (agentId === 'claude' || agentId === 'agy') {
    try {
      const parsed = JSON.parse(s);
      const isError = Boolean(parsed?.is_error);
      if (typeof parsed?.result === 'string' && parsed.result.trim()) return { text: parsed.result.trim(), isError };
      if (typeof parsed?.response === 'string' && parsed.response.trim()) return { text: parsed.response.trim(), isError };
      if (typeof parsed?.text === 'string' && parsed.text.trim()) return { text: parsed.text.trim(), isError };
      if (isError) return { text: '', isError: true };
    } catch {}
  }
  return { text: s, isError: false };
}

function terminateChildTree(child, sig) {
  if (!child || !child.pid) return;
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, sig);
    else child.kill(sig);
  } catch {
    try { child.kill(sig); } catch {}
  }
}

export async function runPreCircleAgentHelp({
  agentId,
  networkId = 'mainnet',
  octraAddress = '',
  minOct = '2',
  recommendedOct = '5',
  evmSummary = '',
  question = '',
  timeoutMs = 90000,
  signal = null,
  spawnFn = null
} = {}) {
  const id = String(agentId || '').trim().toLowerCase();
  if (!['claude', 'codex', 'kimi', 'agy'].includes(id)) {
    return { ok: false, error: 'unsupported onboarding agent: ' + id };
  }
  if (signal?.aborted) return { ok: false, error: 'cancelled' };
  const promptText = buildPreCirclePrompt({ networkId, octraAddress, minOct, recommendedOct, evmSummary, question });
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-onboard-'));
  try { fs.chmodSync(emptyDir, 0o700); } catch {}
  const model = getAgentModel(id);
  const mArgs = modelCliArgs(id, model);
  let cmd = id;
  let args = [];
  if (id === 'claude') {
    args = [...mArgs, '--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--output-format', 'json', '-p', promptText];
  } else if (id === 'codex') {
    args = ['exec', '--skip-git-repo-check', ...mArgs, promptText];
  } else if (id === 'kimi') {
    args = [...mArgs, '-p', promptText];
  } else if (id === 'agy') {
    args = [...mArgs, '--output-format', 'json', '-p', promptText];
  }

  const env = childEnvironment();
  for (const key of Object.keys(env)) {
    if (/^OCTRA_/i.test(key)) delete env[key];
  }

  let activeChild = null;
  const cleanupDir = () => {
    try { fs.rmSync(emptyDir, { recursive: true, force: true }); } catch {}
  };
  const onExitCleanup = () => {
    terminateChildTree(activeChild, 'SIGKILL');
    cleanupDir();
  };
  const onProcSignal = sig => {
    terminateChildTree(activeChild, 'SIGKILL');
    cleanupDir();
    const list = process.listeners(sig);
    if (list.every(fn => fn[SIGNAL_CLEANUP]) && list[list.length - 1] === onProcSignal) {
      process.exit(sig === 'SIGINT' ? 130 : sig === 'SIGHUP' ? 129 : 143);
    }
  };
  onProcSignal[SIGNAL_CLEANUP] = true;
  const watchedSignals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  process.once('exit', onExitCleanup);
  for (const s of watchedSignals) process.prependListener(s, onProcSignal);

  try {
    const run = spawnFn || ((bin, argv, opts) => new Promise((resolve, reject) => {
      const child = spawn(bin, argv, { ...opts, detached: process.platform !== 'win32' });
      activeChild = child;
      const stdoutChunks = [];
      const stderrChunks = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let exitCode = null;
      let exitSignal = null;
      let killTimer = null;
      let pipeDrainTimer = null;
      let killFallbackTimer = null;

      const clearTimers = () => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (pipeDrainTimer) clearTimeout(pipeDrainTimer);
        if (killFallbackTimer) clearTimeout(killFallbackTimer);
        if (signal) signal.removeEventListener('abort', onAbort);
        activeChild = null;
      };

      const finish = (code, sig) => {
        if (settled) return;
        settled = true;
        terminateChildTree(child, 'SIGKILL');
        clearTimers();
        if (aborted) return reject(new Error('cancelled'));
        if (timedOut) return reject(new Error(agentDisplayName(id) + ' timed out during onboarding help'));
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        resolve({ code, signal: sig || null, stdout, stderr });
      };

      const stopChild = reason => {
        if (reason === 'timeout') timedOut = true;
        if (reason === 'abort') aborted = true;
        terminateChildTree(child, 'SIGTERM');
        if (!killTimer) {
          killTimer = setTimeout(() => {
            terminateChildTree(child, 'SIGKILL');
            if (!killFallbackTimer && !settled) {
              killFallbackTimer = setTimeout(() => {
                try { child.stdout?.destroy(); } catch {}
                try { child.stderr?.destroy(); } catch {}
                finish(exitCode, exitSignal || 'SIGKILL');
              }, 250);
              killFallbackTimer.unref?.();
            }
          }, Math.min(KILL_GRACE_MS, Math.max(150, Math.floor(timeoutMs / 2))));
          killTimer.unref?.();
        }
      };

      const onAbort = () => stopChild('abort');
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => stopChild('timeout'), timeoutMs);
      timer.unref?.();

      child.stdout?.on('data', chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        if (stdoutBytes >= MAX_AGENT_OUTPUT_BYTES) return;
        const take = buf.subarray(0, MAX_AGENT_OUTPUT_BYTES - stdoutBytes);
        stdoutBytes += take.length;
        stdoutChunks.push(take);
      });
      child.stderr?.on('data', chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
        if (stderrBytes >= MAX_AGENT_OUTPUT_BYTES) return;
        const take = buf.subarray(0, MAX_AGENT_OUTPUT_BYTES - stderrBytes);
        stderrBytes += take.length;
        stderrChunks.push(take);
      });
      child.on('error', err => {
        if (settled) return;
        settled = true;
        clearTimers();
        reject(err);
      });
      child.on('exit', (code, sig) => {
        exitCode = code;
        exitSignal = sig || null;
        terminateChildTree(child, 'SIGKILL');
        if (!settled && !pipeDrainTimer) {
          pipeDrainTimer = setTimeout(() => {
            try { child.stdout?.destroy(); } catch {}
            try { child.stderr?.destroy(); } catch {}
            finish(exitCode, exitSignal);
          }, (timedOut || aborted) ? 150 : 500);
          pipeDrainTimer.unref?.();
        }
      });
      child.on('close', (code, sig) => finish(code, sig));
    }));

    const res = await run(cmd, args, {
      cwd: emptyDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const parsed = parseJsonAgentReply(id, res.stdout);
    const exitSignal = res.signal || null;
    if (exitSignal) {
      return { ok: false, error: agentDisplayName(id) + ' terminated by signal ' + exitSignal };
    }
    if (res.code !== 0 || parsed.isError) {
      const detail = (res.stderr || '').trim() || parsed.text || (agentDisplayName(id) + ' exited with code ' + res.code);
      return { ok: false, error: detail };
    }
    return {
      ok: true,
      agent: id,
      model,
      sandboxed: adapterAccessPolicy(id).circleOnlySupported,
      text: parsed.text || '(empty reply)'
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    process.off('exit', onExitCleanup);
    for (const s of watchedSignals) process.off(s, onProcSignal);
    activeChild = null;
    cleanupDir();
  }
}
