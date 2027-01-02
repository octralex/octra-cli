import { ensureDirSecure, removeIfExists } from './fs-safe.js';
import { AuthError, ValidationError } from './errors.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const SANDBOX_FLAGS = new Set([
  '--tools',
  '--mcp-config',
  '--strict-mcp-config',
  '--allowedtools',
  '--restricted',
  '--settings',
  '--dangerously-skip-permissions',
  '--permission-mode'
]);
export function validateExtraArgs(extraArgs, restricted) {
  if (!restricted || !extraArgs.length) return;
  for (const raw of extraArgs) {
    const flag = String(raw || '')
      .split('=', 1)[0]
      .toLowerCase();
    if (SANDBOX_FLAGS.has(flag)) throw new AuthError(`extraArgs cannot override sandbox flag "${flag}"`);
  }
}
export function isSensitiveRootDir(dirPath) {
  const abs = path.resolve(String(dirPath || ''));
  const home = path.resolve(os.homedir());
  const sensitive = p => p === path.parse(p).root || p === home || p === path.dirname(home);
  if (sensitive(abs)) return true;
  try {
    return sensitive(fs.realpathSync(abs));
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}
export function adapterAccessPolicy(agentId, customAgents = []) {
  const cloud = 'cloud provider';
  function rights(circleOnlySupported, shellDirSupported, folders = false) {
    return { circleOnlySupported, shellDirSupported, readOnlyDirSupported: folders, writeDirSupported: folders };
  }
  const isolated = (providerType, detail, folders = false) => ({ ...rights(true, folders, folders), providerType, detail });
  const shell = (providerType, reason, supported = true) => ({ ...rights(false, supported), providerType, reason });
  if (agentId === 'claude') return isolated(cloud, 'enforced via --tools "" and --strict-mcp-config', true);
  if (agentId === 'local') return isolated('local endpoint', 'enforced by built-in tool loop (octra circle tools only)');
  if (agentId === 'onchain') return isolated('onchain compute (coming soon)', 'prompt only (no local tools)');
  const custom = Array.isArray(customAgents) && customAgents.find(a => a.id === agentId);
  if (custom)
    return (custom.manifest?.type || custom.type) === 'openai'
      ? isolated('compatible endpoint', 'enforced by built-in tool loop (octra circle tools only, cloud scope)')
      : shell('custom CLI runner', 'custom CLI runner cannot confirm that local file and shell tools are off.');
  if (agentId === 'kimi')
    return shell(cloud, 'kimi CLI uses local shell commands to reach octra and cannot enforce circle-only mode.');
  if (['codex', 'agy'].includes(agentId)) {
    const label = agentId === 'agy' ? 'antigravity' : agentId;
    return shell(cloud, label + ' CLI keeps built-in tools enabled and cannot enforce circle-only mode yet.');
  }
  return shell('unknown runner', 'this runner cannot confirm that local file and shell tools are off.', false);
}
export function normalizeFolderGrant(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.path !== 'string' || !raw.path.trim()) throw new ValidationError('folder path required');
  const dir = path.resolve(raw.path.trim());
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new ValidationError('invalid folder: ' + dir);
  const mode = `${raw.mode ?? 'read'}`.trim().toLowerCase();
  if (!['read', 'write', 'shell'].includes(mode)) throw new ValidationError(`unsupported folder access mode "${mode}"`);
  const turns = Math.max(1, Number(raw.turns) || 1);
  const remainingTurns = Math.max(0, Number(raw.remainingTurns ?? turns) || 0);
  const folder = { path: dir, label: String(raw.label || path.basename(dir) || dir), mode, turns, remainingTurns };
  return { ...folder, agent: String(raw.agent || '').trim(), granted_at: raw.granted_at || new Date().toISOString() };
}
export function checkDispatchAccess({
  agentId,
  customAgents = [],
  folderGrant = null,
  allowUnrestricted = false,
  workspaceMode = 'circle'
}) {
  const policy = adapterAccessPolicy(agentId, customAgents);
  const isSubprocess = Boolean(process.env.OCTRA_AGENT || process.env.OCTRA_CLOUD_AGENT);
  const isLocalWorkspace = workspaceMode === 'local' && !isSubprocess;
  const applies = folderGrant && (!folderGrant.agent || folderGrant.agent === agentId);
  const grant = applies && (folderGrant.remainingTurns ?? 1) > 0 ? folderGrant : null;
  const allow = mode => ({ ok: true, mode, cwd: grant?.path || '', policy, grant });
  const reason = policy.reason || policy.providerType + ' does not support local folder access.';
  const deny = (code, suffix = '') => ({ ok: false, blocked: true, code, policy, reason: reason + suffix });
  if (allowUnrestricted && !policy.shellDirSupported) return deny('SHELL_DIR_UNSUPPORTED');
  if (!grant) {
    if (policy.circleOnlySupported) return allow('circle-only');
    if (allowUnrestricted) return allow('unrestricted');
    if (isLocalWorkspace && policy.shellDirSupported) return allow('local-workspace');
    return deny('CIRCLE_ONLY_UNSUPPORTED', ' no prompt or workspace data was sent.');
  }
  const { mode } = grant;
  if (!['read', 'write', 'shell'].includes(mode) || typeof grant.path !== 'string' || !grant.path.trim())
    return deny('INVALID_FOLDER_GRANT');
  if ((mode === 'read' && policy.readOnlyDirSupported) || (mode === 'write' && policy.writeDirSupported))
    return allow('folder-' + mode);
  if (mode === 'shell' || allowUnrestricted)
    return policy.shellDirSupported ? allow('folder-shell') : deny('SHELL_DIR_UNSUPPORTED');
  const code = mode === 'read' ? 'READ_ONLY_DIR_UNSUPPORTED' : 'WRITE_DIR_UNSUPPORTED';
  return deny(code, ' switch to @claude for restricted access.');
}
export function createIsolatedEmptyCwd(prefix = 'octra-circle-only-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    ensureDirSecure(dir);
  } catch (err) {
    removeIfExists(dir, { recursive: true });
    throw err;
  }
  return { dir, cleanup: () => removeIfExists(dir, { recursive: true }) };
}
export function describeAccessScope(options) {
  const res = checkDispatchAccess(options);
  if (!res.ok) return 'circle-only unverified';
  if (res.mode === 'circle-only') return 'circle only';
  if (res.mode === 'local-workspace') return 'local workspace';
  if (res.mode === 'unrestricted') return 'local tools allowed';
  const name = res.grant?.label || 'folder';
  const tag = res.mode === 'folder-read' && res.grant.remainingTurns === 1 ? 'read once' : res.mode.slice(7);
  return `${name} / ${tag}`;
}
