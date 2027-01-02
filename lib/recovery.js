import { childEnvironment } from './process-env.js';
import { spawnSync } from 'node:child_process';
import { readBufferNoFollow, writeAtomic } from './fs-safe.js';
import { AuthError, CryptoError, ValidationError, IoError, parseJson } from './errors.js';
import path from 'node:path';
import { AgentCloudClient } from './node-client.js';
import { CIRCLE_RE, inspectWrapKdf, openVaultV2Async, sha256Hex } from './crypto-kdf.js';
import { decodeStrictUtf8, LOCAL_RECOVERY_SCHEMA, parseLocalRecoveryRecord } from './local-store-format.js';
import { LocalWorkspaceClient } from './local-client.js';
import { resolveNetwork } from './networks.js';
import { assertSafeRpcEndpoint } from './ssrf.js';
import { getStateDir } from './session-state.js';
export const RECOVERY_FILE_SCHEMA = 'octra-workspace-recovery';
export const RECOVERY_FILE_VERSION = 1;
const format = { schema: RECOVERY_FILE_SCHEMA, version: RECOVERY_FILE_VERSION };
const trimmed = value => String(value || '').trim();
export function buildRecoveryRecord(options) {
  const { network = 'devnet', rpcUrl = '', circleId, privacyClass, handle, owner, cloudName, vaultV2 } = options;
  if (!CIRCLE_RE.test(circleId || '')) throw new ValidationError('valid circle ID required for recovery file');
  const net = resolveNetwork({ network, rpcUrl });
  const exported_at = new Date().toISOString();
  const info = { ...format, exported_at, network: net.id, circle_id: circleId, handle: trimmed(handle || 'owner') };
  if (net.custom_rpc && rpcUrl) info.rpc_url = rpcUrl;
  if (privacyClass) info.privacy_class = trimmed(privacyClass).toLowerCase();
  if (owner && CIRCLE_RE.test(owner)) info.owner = owner;
  if (cloudName) info.workspace_name = trimmed(cloudName);
  if (vaultV2) info.vault_v2 = trimmed(vaultV2);
  return info;
}
const secretKey = /^(?:password|passphrase|priv|private_?key|seed|mnemonic|seed_?phrase|secret_?key|slot_?key)$/i;
export function parseRecoveryFile(rawInput) {
  const obj = typeof rawInput === 'string' ? parseJson(rawInput, 'recovery file is not valid JSON', ValidationError) : rawInput;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new ValidationError('recovery file must be a JSON object');
  if (obj.schema === LOCAL_RECOVERY_SCHEMA) return parseLocalRecoveryRecord(obj);
  if (obj.schema !== format.schema) throw new ValidationError('unexpected recovery file schema');
  if (Number(obj.version) !== format.version) throw new ValidationError('unsupported recovery file version');
  if (!CIRCLE_RE.test(obj.circle_id || '')) throw new ValidationError('recovery file has an invalid circle ID');
  const network = trimmed(obj.network).toLowerCase();
  if (!['devnet', 'mainnet', 'custom'].includes(network)) throw new ValidationError('unsupported recovery network');
  if (obj.owner && !CIRCLE_RE.test(obj.owner)) throw new ValidationError('recovery file has an invalid owner address');
  const vaultV2 = trimmed(obj.vault_v2);
  if (vaultV2 && (!vaultV2.startsWith('V2:') || inspectWrapKdf(vaultV2) === 'unknown'))
    throw new ValidationError('recovery file has an invalid encrypted vault format');
  if (Object.keys(obj).some(k => secretKey.test(k))) throw new ValidationError('recovery file contains plaintext secrets');
  const data = { ...format, network, circle_id: obj.circle_id, handle: String(obj.handle || 'owner'), vault_v2: vaultV2 };
  for (const key of ['exported_at', 'rpc_url', 'privacy_class', 'owner', 'workspace_name']) data[key] = String(obj[key] || '');
  if (data.rpc_url) data.rpc_url = assertSafeRpcEndpoint(data.rpc_url);
  return data;
}
export function defaultRecoveryPath(network, circleId) {
  const safeNet = String(network || 'devnet').replace(/[^a-z0-9_-]/gi, '');
  const raw = String(circleId || 'workspace').replace(/[^a-zA-Z0-9_-]/g, '') || 'workspace';
  const tag = raw.length > 64 ? `${raw.slice(0, 14)}-${sha256Hex(raw).slice(0, 16)}` : raw;
  return path.join(getStateDir(), `recovery-${safeNet}-${tag}.octra.json`);
}
export function writeRecoveryFile(filePath, record) {
  const parsed = parseRecoveryFile(record);
  const abs = path.resolve(filePath);
  try {
    writeAtomic(abs, JSON.stringify(parsed, null, 2) + '\n', 0o600, { secureParent: false });
  } catch (cause) {
    throw new IoError('failed to write recovery file: ' + abs, { cause });
  }
  return abs;
}
export function readRecoveryFile(filePath) {
  const abs = path.resolve(filePath);
  let bytes;
  try {
    bytes = readBufferNoFollow(abs, { maxBytes: 68 * 1024 * 1024 }).bytes;
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.cause?.code === 'ENOENT')
      throw new IoError('recovery file not found: ' + abs, { cause: err });
    throw err;
  }
  const text = decodeStrictUtf8(bytes, 'recovery file');
  const parsed = parseJson(text, 'recovery file is not valid JSON', CryptoError);
  return parseRecoveryFile(parsed);
}
export async function verifyRecoveryRestore(options) {
  const { record, recovery, password, rpcUrl, allowCustomRpc = false, expectedCircleId, expectedOwner, ownerAddress } = options;
  const { unlockFn } = options;
  const parsed = parseRecoveryFile(record || recovery);
  if (parsed.schema === LOCAL_RECOVERY_SCHEMA) return LocalWorkspaceClient.verifyLocalRecovery({ record: parsed, password });
  if (!password) throw new AuthError('workspace password required to verify recovery file');
  let walletFromVault = null;
  if (parsed.vault_v2) {
    try {
      walletFromVault = await openVaultV2Async(parsed.vault_v2, password);
    } catch (cause) {
      throw new AuthError('wrong password or invalid recovery vault', { cause });
    }
    const { address } = walletFromVault;
    if (parsed.owner && address !== parsed.owner) throw new AuthError('recovery vault does not match expected owner');
    if (expectedOwner && address !== expectedOwner) throw new AuthError('recovery vault does not match expected wallet');
  }
  let net;
  try {
    net = resolveNetwork({ network: parsed.network, rpcUrl: rpcUrl || parsed.rpc_url });
  } catch (cause) {
    throw new ValidationError('invalid recovery network', { cause });
  }
  if (!rpcUrl && parsed.rpc_url && net.custom_rpc && !allowCustomRpc) {
    throw new ValidationError(
      `recovery file specifies custom RPC ${parsed.rpc_url}. review and pass rpcUrl explicitly to confirm`
    );
  }
  const unlock = unlockFn || (params => AgentCloudClient.unlock(params));
  const target = { rpcUrl: net.rpc_url, network: net.id, circleId: parsed.circle_id };
  const auth = {
    ...(walletFromVault && { wallet: walletFromVault }),
    vaultV2: parsed.vault_v2,
    ...(ownerAddress && { ownerAddress })
  };
  const client = await unlock({ ...target, password, ...auth, handle: parsed.handle });
  const st = await client.getStatus();
  const [actualOwner, actualCircle] = [client.signer?.address || st?.address || '', client.circleId || st?.circle_id || ''];
  const chain = Array.isArray(client.shardChain) ? client.shardChain : null;
  const validChain =
    actualCircle === parsed.circle_id || (chain && chain[0] === parsed.circle_id && chain.at(-1) === actualCircle);
  if (!validChain) throw new AuthError('restored circle does not match recovery file');
  if (expectedCircleId && actualCircle !== expectedCircleId && parsed.circle_id !== expectedCircleId)
    throw new AuthError(`restored circle (${actualCircle}) does not match expected circle (${expectedCircleId})`);
  if (walletFromVault && actualOwner !== walletFromVault.address) throw new AuthError('restored wallet does not match vault');
  if (expectedOwner && actualOwner !== expectedOwner) throw new AuthError('restored wallet does not match expected wallet');
  if (parsed.owner && actualOwner !== parsed.owner) throw new AuthError('restored wallet does not match recovery file owner');
  const identity = { network: net.id, rpc_url: net.rpc_url, circle_id: actualCircle, owner: actualOwner };
  const [handle, privacy_error] = [client.handle || parsed.handle, client.privacyError || st?.privacy_error || ''];
  const privacy_class = privacy_error ? '' : client.privacyClass || st?.privacy_class || '';
  const workspace_name = st?.info?.name || parsed.workspace_name || '',
    key_epoch = client.keyEpoch || st?.meta?.key_epoch || 1;
  const summary = { handle, privacy_class, ...(privacy_error && { privacy_error }), workspace_name, key_epoch };
  return { ok: true, ...identity, ...summary, status: st, client };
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
  const linux = ['wl-copy', 'xclip -selection clipboard', 'xsel --clipboard --input'];
  const candidates = platform === 'darwin' ? ['pbcopy'] : platform === 'win32' ? ['clip'] : linux;
  for (const item of candidates) {
    const [cmd, ...args] = item.split(' ');
    const opts = { env: childEnvironment(), input: text, encoding: 'utf8', stdio: ['pipe', 'ignore', 'ignore'], timeout: 3000 };
    const res = spawnSync(cmd, args, opts);
    if (!res.error && res.status === 0) return { ok: true, method: cmd, tool: cmd };
  }
  return { ok: false, error: 'clipboard utility unavailable on this machine' };
}
export function savePasswordToKeychain(options = {}) {
  const { network = 'devnet', circleId, password, label, platform = process.platform, runFn } = options;
  if (platform !== 'darwin') return { ok: false, error: 'macOS keychain is only available on macOS' };
  const net = `${network || 'devnet'}`.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,23}$/.test(net)) return { ok: false, error: 'invalid network identifier' };
  const cid = String(circleId || '').trim();
  if (!CIRCLE_RE.test(cid)) return { ok: false, error: 'valid circle ID required for keychain entry' };
  const pw = String(password ?? '');
  if (!pw || pw.includes('\0')) return { ok: false, error: 'valid workspace password required' };
  if (Buffer.byteLength(pw, 'utf8') > 1024) return { ok: false, error: 'password exceeds keychain entry limit' };
  const [service, account] = ['octra-cli', `${net}:${cid}`];
  const rawLabel = String(label || `octra-${net}`).replace(/[^a-zA-Z0-9._-]/g, '-');
  const [safeLabel, bytes] = [rawLabel.replace(/^-+/, '').slice(0, 64) || 'octra-workspace', Buffer.from(pw, 'utf8')];
  let hex;
  try {
    hex = bytes.toString('hex');
  } finally {
    bytes.fill(0);
  }
  const cmd = `add-generic-password -U -a ${account} -s ${service} -l ${safeLabel} -T "" -X ${hex}\n`;
  const exec = runFn || spawnSync;
  const res = exec('/usr/bin/security', ['-i'], { env: childEnvironment(), input: cmd, encoding: 'utf8', timeout: 60000 });
  if (!res || res.error || res.status !== 0) {
    let detail = `${res?.stderr || res?.error?.message || ''}`.trim().split('\n')[0];
    if (detail)
      detail = detail
        .replaceAll(pw, '[redacted]')
        .replaceAll(hex, '[redacted]')
        .replace(/-X\s+[0-9a-f]+/gi, '-X [redacted]');
    return { ok: false, error: detail || 'macOS keychain write failed' };
  }
  return { ok: true, service, account, label: safeLabel };
}
