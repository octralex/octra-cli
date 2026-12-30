import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function isSensitiveRootDir(dirPath) {
  const abs = path.resolve(String(dirPath || ''));
  const home = path.resolve(os.homedir());
  return abs === '/' || abs === home || abs === path.dirname(home);
}

export function adapterAccessPolicy(agentId, customAgents = []) {
  if (agentId === 'claude') {
    return {
      circleOnlySupported: true,
      readOnlyDirSupported: true,
      writeDirSupported: true,
      shellDirSupported: true,
      providerType: 'cloud provider',
      detail: 'enforced via --tools "" and --strict-mcp-config'
    };
  }
  if (agentId === 'local') {
    return {
      circleOnlySupported: true,
      readOnlyDirSupported: false,
      writeDirSupported: false,
      shellDirSupported: false,
      providerType: 'local endpoint',
      detail: 'enforced by built-in tool loop (Octra Circle tools only)'
    };
  }
  if (agentId === 'onchain') {
    return {
      circleOnlySupported: true,
      readOnlyDirSupported: false,
      writeDirSupported: false,
      shellDirSupported: false,
      providerType: 'onchain compute (coming soon)',
      detail: 'prompt only (no local tools)'
    };
  }
  const custom = Array.isArray(customAgents) ? customAgents.find(a => a.id === agentId) : null;
  if (custom) {
    const type = custom.manifest?.type || custom.type || 'cli';
    if (type === 'openai') {
      return {
        circleOnlySupported: true,
        readOnlyDirSupported: false,
        writeDirSupported: false,
        shellDirSupported: false,
        providerType: 'compatible endpoint',
        detail: 'enforced by built-in tool loop (Octra Circle tools only, cloud scope)'
      };
    }
    return {
      circleOnlySupported: false,
      readOnlyDirSupported: false,
      writeDirSupported: false,
      shellDirSupported: true,
      providerType: 'custom CLI runner',
      reason: 'Custom CLI runner cannot confirm that local file and shell tools are off.'
    };
  }
  if (agentId === 'codex') {
    return {
      circleOnlySupported: false,
      readOnlyDirSupported: false,
      writeDirSupported: false,
      shellDirSupported: true,
      providerType: 'cloud provider',
      reason: 'Codex CLI keeps built-in shell and patch tools enabled and cannot enforce Circle-only mode yet.'
    };
  }
  if (agentId === 'agy') {
    return {
      circleOnlySupported: false,
      readOnlyDirSupported: false,
      writeDirSupported: false,
      shellDirSupported: true,
      providerType: 'cloud provider',
      reason: 'Antigravity CLI keeps built-in file and shell tools enabled and cannot enforce Circle-only mode yet.'
    };
  }
  if (agentId === 'kimi') {
    return {
      circleOnlySupported: false,
      readOnlyDirSupported: false,
      writeDirSupported: false,
      shellDirSupported: true,
      providerType: 'cloud provider',
      reason: 'Kimi CLI uses local shell commands to reach Octra and cannot enforce Circle-only mode.'
    };
  }
  return {
    circleOnlySupported: false,
    readOnlyDirSupported: false,
    writeDirSupported: false,
    shellDirSupported: false,
    providerType: 'unknown runner',
    reason: 'This runner cannot confirm that local file and shell tools are off.'
  };
}

export function normalizeFolderGrant(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const dir = path.resolve(String(raw.path || '').trim());
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`folder not found or not a directory: ${raw.path || ''}`);
  }
  const mode = String(raw.mode || 'read').trim().toLowerCase();
  if (!['read', 'write', 'shell'].includes(mode)) {
    throw new Error(`unsupported folder access mode "${raw.mode}" (expected read, write, or shell)`);
  }
  const turns = raw.turns === undefined || raw.turns === null ? 1 : Math.max(1, Number(raw.turns) || 1);
  return {
    path: dir,
    label: String(raw.label || path.basename(dir) || dir),
    mode,
    turns,
    remainingTurns: raw.remainingTurns === undefined ? turns : Math.max(0, Number(raw.remainingTurns) || 0),
    agent: String(raw.agent || '').trim(),
    granted_at: raw.granted_at || new Date().toISOString()
  };
}

export function checkDispatchAccess({ agentId, customAgents = [], folderGrant = null, allowUnrestricted = false }) {
  const policy = adapterAccessPolicy(agentId, customAgents);
  const activeGrant = folderGrant && (!folderGrant.agent || folderGrant.agent === agentId) && (folderGrant.remainingTurns ?? 1) > 0
    ? folderGrant
    : null;
  if (activeGrant) {
    if (activeGrant.mode === 'read') {
      if (policy.readOnlyDirSupported) {
        return { ok: true, mode: 'folder-read', cwd: activeGrant.path, policy, grant: activeGrant };
      }
      if (!allowUnrestricted) {
        return {
          ok: false,
          blocked: true,
          code: 'READ_ONLY_DIR_UNSUPPORTED',
          policy,
          reason: `${policy.reason} Enforced read-only folder access is currently available on Claude Code; for this runner, explicitly grant shell access or switch to @claude.`
        };
      }
      return { ok: true, mode: 'folder-shell', cwd: activeGrant.path, policy, grant: activeGrant };
    }
    if (activeGrant.mode === 'write') {
      if (policy.writeDirSupported) {
        return { ok: true, mode: 'folder-write', cwd: activeGrant.path, policy, grant: activeGrant };
      }
      if (!allowUnrestricted) {
        return {
          ok: false,
          blocked: true,
          code: 'WRITE_DIR_UNSUPPORTED',
          policy,
          reason: `${policy.reason} Explicitly grant shell access or switch to @claude.`
        };
      }
      return { ok: true, mode: 'folder-shell', cwd: activeGrant.path, policy, grant: activeGrant };
    }
    return { ok: true, mode: 'folder-shell', cwd: activeGrant.path, policy, grant: activeGrant };
  }
  if (policy.circleOnlySupported) {
    return { ok: true, mode: 'circle-only', cwd: '', policy, grant: null };
  }
  if (allowUnrestricted) {
    return { ok: true, mode: 'unrestricted', cwd: '', policy, grant: null };
  }
  return {
    ok: false,
    blocked: true,
    code: 'CIRCLE_ONLY_UNSUPPORTED',
    policy,
    reason: `${policy.reason} No prompt or workspace data was sent.`
  };
}

export function createIsolatedEmptyCwd() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-circle-only-'));
  try { fs.chmodSync(dir, 0o700); } catch {}
  return {
    dir,
    cleanup() {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  };
}

export function describeAccessScope({ agentId, customAgents = [], folderGrant = null, allowUnrestricted = false }) {
  const res = checkDispatchAccess({ agentId, customAgents, folderGrant, allowUnrestricted });
  if (!res.ok) return 'Circle-only unverified';
  if (res.mode === 'circle-only') return 'Circle only';
  if (res.mode === 'unrestricted') return 'local tools allowed';
  const name = res.grant?.label || 'folder';
  const tag = res.mode === 'folder-read'
    ? (res.grant?.remainingTurns === 1 ? 'read once' : 'read')
    : res.mode === 'folder-write' ? 'write' : 'shell';
  return `${name} / ${tag}`;
}
