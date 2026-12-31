import { childEnvironment } from './process-env.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { AgentCloudClient } from './client.mjs';
import { CIRCLE_RE, openVaultV2 } from './crypto.mjs';
import { resolveNetwork } from './networks.mjs';
import { getStateDir } from './session.mjs';

export const RECOVERY_FILE_SCHEMA = 'octra-workspace-recovery';
export const RECOVERY_FILE_VERSION = 1;

export function buildRecoveryRecord({
  network = 'devnet',
  rpcUrl = '',
  circleId = '',
  privacyClass = '',
  handle = 'owner',
  owner = '',
  cloudName = '',
  vaultV2 = ''
}) {
  if (!CIRCLE_RE.test(circleId || '')) throw new Error('valid circle ID required for recovery file');
  const net = resolveNetwork({ network, rpcUrl });
  const rec = {
    schema: RECOVERY_FILE_SCHEMA,
    version: RECOVERY_FILE_VERSION,
    exported_at: new Date().toISOString(),
    network: net.id,
    ...(net.custom_rpc && rpcUrl ? { rpc_url: rpcUrl } : {}),
    circle_id: circleId,
    ...(privacyClass ? { privacy_class: String(privacyClass).trim().toLowerCase() } : {}),
    handle: String(handle || 'owner').trim(),
    ...(owner && CIRCLE_RE.test(owner) ? { owner } : {}),
    ...(cloudName ? { workspace_name: String(cloudName).trim() } : {}),
    ...(vaultV2 ? { vault_v2: String(vaultV2).trim() } : {})
  };
  return rec;
}

export function parseRecoveryFile(rawInput) {
  let obj;
  try {
    obj = typeof rawInput === 'string' ? JSON.parse(rawInput) : rawInput;
  } catch {
    throw new Error('recovery file is not valid JSON');
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('recovery file must be a JSON object');
  }
  if (obj.schema !== RECOVERY_FILE_SCHEMA) {
    throw new Error(`unexpected recovery file schema (expected ${RECOVERY_FILE_SCHEMA})`);
  }
  if (Number(obj.version) !== RECOVERY_FILE_VERSION) {
    throw new Error(`unsupported recovery file version: ${obj.version}`);
  }
  if (!CIRCLE_RE.test(obj.circle_id || '')) {
    throw new Error('recovery file has an invalid circle ID');
  }
  const network = String(obj.network || '').trim().toLowerCase();
  if (!['devnet', 'mainnet', 'custom'].includes(network)) {
    throw new Error(`recovery file has an unsupported network: ${obj.network}`);
  }
  if (obj.owner && !CIRCLE_RE.test(obj.owner)) {
    throw new Error('recovery file has an invalid owner address');
  }
  const vaultV2 = String(obj.vault_v2 || '').trim();
  if (vaultV2 && !vaultV2.startsWith('V2:')) {
    throw new Error('recovery file has an invalid encrypted vault format');
  }
  if ('password' in obj || 'private_key' in obj || 'seed' in obj) {
    throw new Error('recovery file must not contain plaintext passwords or private keys');
  }
  return {
    schema: RECOVERY_FILE_SCHEMA,
    version: RECOVERY_FILE_VERSION,
    exported_at: String(obj.exported_at || ''),
    network,
    rpc_url: String(obj.rpc_url || ''),
    circle_id: obj.circle_id,
    privacy_class: String(obj.privacy_class || ''),
    handle: String(obj.handle || 'owner'),
    owner: String(obj.owner || ''),
    workspace_name: String(obj.workspace_name || ''),
    vault_v2: vaultV2
  };
}

export function defaultRecoveryPath(network, circleId) {
  const safeNet = String(network || 'devnet').replace(/[^a-z0-9_-]/gi, '');
  const tag = String(circleId || 'workspace').slice(0, 14).replace(/[^a-zA-Z0-9_-]/g, '');
  return path.join(getStateDir(), `recovery-${safeNet}-${tag}.octra.json`);
}

export function writeRecoveryFile(filePath, record) {
  const parsed = parseRecoveryFile(record);
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
  fs.writeFileSync(abs, JSON.stringify(parsed, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(abs, 0o600); } catch {}
  return abs;
}

export function readRecoveryFile(filePath) {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) throw new Error(`recovery file not found: ${abs}`);
  return parseRecoveryFile(fs.readFileSync(abs, 'utf8'));
}

export async function verifyRecoveryRestore({
  record,
  recovery,
  password,
  rpcUrl = '',
  expectedCircleId = '',
  expectedOwner = '',
  unlockFn = null
}) {
  const parsed = parseRecoveryFile(record || recovery);
  if (!password) throw new Error('workspace password required to verify recovery file');
  let walletFromVault = null;
  if (parsed.vault_v2) {
    walletFromVault = openVaultV2(parsed.vault_v2, password);
    if (parsed.owner && walletFromVault.address !== parsed.owner) {
      throw new Error(`recovery vault wallet (${walletFromVault.address}) does not match expected owner (${parsed.owner})`);
    }
    if (expectedOwner && walletFromVault.address !== expectedOwner) {
      throw new Error(`recovery vault wallet (${walletFromVault.address}) does not match expected wallet (${expectedOwner})`);
    }
  }
  const net = resolveNetwork({ network: parsed.network, rpcUrl: rpcUrl || parsed.rpc_url });
  const unlock = unlockFn || ((params) => AgentCloudClient.unlock(params));
  const client = await unlock({
    rpcUrl: net.rpc_url,
    network: net.id,
    circleId: parsed.circle_id,
    password,
    vaultV2: parsed.vault_v2,
    handle: parsed.handle
  });
  const st = await client.getStatus();
  const actualOwner = client.signer?.address || st?.address || '';
  const actualCircle = client.circleId || parsed.circle_id;
  if (expectedCircleId && actualCircle !== expectedCircleId && parsed.circle_id !== expectedCircleId) {
    throw new Error(`restored circle (${actualCircle}) does not match expected circle (${expectedCircleId})`);
  }
  if (expectedOwner && actualOwner && actualOwner !== expectedOwner) {
    throw new Error(`restored wallet (${actualOwner}) does not match expected wallet (${expectedOwner})`);
  }
  if (parsed.owner && actualOwner && actualOwner !== parsed.owner) {
    throw new Error(`restored wallet (${actualOwner}) does not match recovery file owner (${parsed.owner})`);
  }
  return {
    ok: true,
    network: net.id,
    rpc_url: net.rpc_url,
    circle_id: actualCircle,
    owner: actualOwner,
    handle: client.handle || parsed.handle,
    privacy_class: client.privacyClass || parsed.privacy_class || '',
    workspace_name: st?.info?.name || parsed.workspace_name || '',
    key_epoch: client.keyEpoch || st?.meta?.key_epoch || 1,
    status: st,
    client
  };
}

export function copySingleFieldToClipboard(value, { platform = process.platform } = {}) {
  const text = String(value ?? '');
  if (!text) return { ok: false, error: 'nothing to copy' };
  if (/[\r\n]/.test(text)) return { ok: false, error: 'copy one field at a time (multiline values are not allowed)' };
  return copyTextToClipboard(text, { platform });
}

export function copyTextToClipboard(value, { platform = process.platform, maxBytes = 256 * 1024 } = {}) {
  const text = String(value ?? '');
  if (!text) return { ok: false, error: 'nothing to copy' };
  if (Buffer.byteLength(text, 'utf8') > maxBytes) return { ok: false, error: 'selection exceeds clipboard limit' };
  const candidates = platform === 'darwin'
    ? [['pbcopy', []]]
    : platform === 'win32'
      ? [['clip', []]]
      : [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]];
  for (const [cmd, args] of candidates) {
    const res = spawnSync(cmd, args, { env: childEnvironment(), input: text, encoding: 'utf8', stdio: ['pipe', 'ignore', 'ignore'], timeout: 3000 });
    if (!res.error && res.status === 0) return { ok: true, method: cmd, tool: cmd };
  }
  return { ok: false, error: 'clipboard utility unavailable on this machine' };
}

export function savePasswordToKeychain({
  network = 'devnet',
  circleId = '',
  password = '',
  label = '',
  platform = process.platform,
  runFn = null
} = {}) {
  if (platform !== 'darwin') {
    return { ok: false, error: 'macOS keychain is only available on macOS' };
  }
  const net = String(network || 'devnet').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(net)) {
    return { ok: false, error: 'invalid network identifier' };
  }
  const cid = String(circleId || '').trim();
  if (!CIRCLE_RE.test(cid)) {
    return { ok: false, error: 'valid circle ID required for keychain entry' };
  }
  const pw = String(password ?? '');
  if (!pw || pw.includes('\0')) {
    return { ok: false, error: 'valid workspace password required' };
  }
  if (Buffer.byteLength(pw, 'utf8') > 1024) {
    return { ok: false, error: 'password exceeds keychain entry limit' };
  }
  const service = 'octra-cli';
  const account = `${net}:${cid}`;
  const safeLabel = String(label || `octra-${net}`).replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+/, '').slice(0, 64) || 'octra-workspace';
  const hex = Buffer.from(pw, 'utf8').toString('hex');
  const cmd = `add-generic-password -U -a ${account} -s ${service} -l ${safeLabel} -T "" -X ${hex}\n`;
  const exec = runFn || ((bin, args, opts) => spawnSync(bin, args, opts));
  const res = exec('/usr/bin/security', ['-i'], {
    env: childEnvironment(),
    input: cmd,
    encoding: 'utf8',
    timeout: 60000
  });
  if (!res || res.error || res.status !== 0) {
    let detail = String(res?.stderr || res?.error?.message || '').trim().split('\n')[0];
    if (detail) {
      detail = detail.replaceAll(pw, '[redacted]').replaceAll(hex, '[redacted]').replace(/-X\s+[0-9a-f]+/gi, '-X [redacted]');
    }
    return { ok: false, error: detail || 'macOS keychain write failed' };
  }
  return { ok: true, service, account, label: safeLabel };
}
