import { childEnvironment, resolveExecutable, runProcess } from './process-env.js';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_IDS, AGENT_LABELS, agentDisplayName, resolveAgentId } from './agent-names.js';
import { IoError, ValidationError } from './errors.js';
import { removeIfExists, writeAtomic } from './fs-safe.js';
const __dir = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dir, '..');
export const [DEFAULT_CLI, REPO_SKILLS_DIR, MCP_SERVER_NAME] = [
  path.join(ROOT, 'cli', 'cloud.js'),
  path.join(ROOT, 'skills'),
  'octra'
];
const kimiSkillsDir = () => path.join(os.homedir(), '.kimi-code', 'skills');
const kimiUserSkillPath = () => path.join(kimiSkillsDir(), 'octra', 'SKILL.md');
const kimiLegacySkillDirs = () => ['octracloud', 'octra-cloud'].map(dir => path.join(kimiSkillsDir(), dir));
const stripQuotes = s =>
  String(s || '')
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .trim();
function normalizePathSafe(p) {
  const abs = path.resolve(String(p || ''));
  try {
    return fs.realpathSync(abs);
  } catch (err) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(err?.code)) return abs;
    throw err;
  }
}
export function registeredAgentCliPath(id, mcpOutput = '') {
  const text = String(mcpOutput || '');
  if (id === 'codex') {
    const trimmed = text.trim();
    if (trimmed.startsWith('{')) {
      try {
        const args = JSON.parse(trimmed)?.transport?.args;
        if (Array.isArray(args)) {
          const hit = args.find(a => /[/\\]cli[/\\]cloud\.m?js$/i.test(String(a || '')));
          if (hit) return stripQuotes(hit);
          const idx = args.indexOf('mcp-server');
          return idx > 0 ? stripQuotes(args[idx - 1]) : '';
        }
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
      }
    }
    const m = text.match(/^\s*args:\s*(.+)$/im);
    if (!m) return '';
    return stripQuotes(m[1].trim().replace(/\s+mcp-server\s*$/, ''));
  }
  if (id === 'agy') {
    const m = text.match(/^\s*octra\s+\S+\s+\S+\s+(.+)$/im);
    if (!m) return '';
    const beforeSub = m[1]
      .trim()
      .replace(/\s+mcp-server\s*$/, '')
      .trim();
    if (!beforeSub) return '';
    if (beforeSub.startsWith(process.execPath + ' ')) return stripQuotes(beforeSub.slice(process.execPath.length));
    if (beforeSub.startsWith('"') || beforeSub.startsWith("'")) {
      const end = beforeSub.indexOf(beforeSub[0], 1);
      return end > 0 ? stripQuotes(beforeSub.slice(end + 1)) : '';
    }
    const sp = beforeSub.indexOf(' ');
    return sp > 0 ? stripQuotes(beforeSub.slice(sp + 1)) : '';
  }
  if (id === 'kimi') {
    let body = text;
    if (!body) {
      try {
        body = fs.readFileSync(kimiUserSkillPath(), 'utf8');
      } catch (err) {
        if (err?.code === 'ENOENT') return '';
        throw err;
      }
    }
    const m = body.match(/^\s*node\s+(.+?[/\\]cli[/\\]cloud\.m?js)(?:\s|$)/m);
    return m ? stripQuotes(m[1]) : '';
  }
  return '';
}
export function isStaleAgentCliPath(registeredPath, targetCliPath = DEFAULT_CLI) {
  const reg = stripQuotes(registeredPath);
  if (!reg) return true;
  const [regAbs, targetAbs] = [path.resolve(reg), path.resolve(targetCliPath)];
  if (path.basename(regAbs) !== path.basename(targetAbs)) return true;
  if (!fs.existsSync(regAbs)) return true;
  return normalizePathSafe(regAbs) !== normalizePathSafe(targetAbs);
}
const CODEX_MCP_ENV_KEYS = ['OCTRA_HOME', 'OCTRA_SOCK', 'OCTRA_CLOUD_SOCK', 'OCTRA_WORKSPACE', 'OCTRA_CIRCLE'];
export function codexMcpOverrideArgs(cloudCliPath = DEFAULT_CLI, execPath = process.execPath, env = null) {
  const args = [
    '-c',
    'mcp_servers.octra.command=' + JSON.stringify(execPath),
    '-c',
    'mcp_servers.octra.args=' + JSON.stringify([path.resolve(cloudCliPath), 'mcp-server'])
  ];
  if (env && typeof env === 'object') {
    for (const key of CODEX_MCP_ENV_KEYS) {
      const val = env[key];
      if (typeof val === 'string' && val) args.push('-c', `mcp_servers.octra.env.${key}=${JSON.stringify(val)}`);
    }
  }
  return args;
}
export { AGENT_IDS, agentDisplayName, resolveAgentId };
function runCapture(cmd, args, timeoutMs = 8000) {
  const opts = { env: childEnvironment(), encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] };
  const { status, stdout, stderr, error } = spawnSync(cmd, args, opts);
  return { ok: status === 0, status, stdout: stdout?.trim() || '', stderr: stderr?.trim() || '', error: error?.message ?? null };
}
const probe = (status, check = ['mcp', 'get', MCP_SERVER_NAME]) => [status, check];
const [claude, codex] = [probe(['auth', 'status']), probe(['login', 'status'])];
const agy = probe(['login', '--status'], ['mcp', 'list']);
const probes = { claude, codex, kimi: [['provider', 'list']], agy };
function resolveProbe(rawId) {
  const id = resolveAgentId(rawId);
  if (!Object.hasOwn(probes, id)) throw new ValidationError(`unsupported agent: ${id}`);
  return [id, resolveExecutable(id, childEnvironment())];
}
function inspectAgent(rawId) {
  const [id, bin] = resolveProbe(rawId);
  return describeAgent(id, bin, ...(bin ? probes[id].map((args, i) => runCapture(bin, args, i ? 6000 : 8000)) : []));
}
export async function inspectAgentAsync(rawId) {
  const [id, bin] = resolveProbe(rawId);
  const capture = async (args, timeoutMs) => {
    try {
      const { code, stdout, stderr } = await runProcess(bin, args, { timeoutMs });
      return { ok: code === 0, stdout, stderr };
    } catch (err) {
      return { ok: false, stdout: '', stderr: err.message };
    }
  };
  return describeAgent(id, bin, ...(bin ? await Promise.all(probes[id].map((a, i) => capture(a, i ? 6000 : 8000))) : []));
}
export const inspectAllAgentsAsync = () => Promise.all(AGENT_IDS.map(inspectAgentAsync));
function describeAgent(id, bin, st, mcp) {
  const label = AGENT_LABELS[id];
  if (!bin) return { id, label, installed: false, bin: null, authenticated: false, wired: false, detail: 'cli not installed' };
  function result(authenticated, detail, wired, wire_mode = 'mcp', extra = {}) {
    return { id, label, installed: true, bin, authenticated, wired, wire_mode, detail, ...extra };
  }
  const connected = mcp?.ok && /\boctra\b/i.test(mcp.stdout);
  if (id === 'claude') {
    let parsed = null,
      parseError = '';
    try {
      parsed = JSON.parse(st.stdout);
    } catch (err) {
      parseError = 'invalid Claude auth status JSON (' + err.name + ')';
    }
    const authenticated = Boolean(parsed?.loggedIn);
    const plan = parsed?.planTier || parsed?.subscriptionType || parsed?.authMethod || '';
    const detail = authenticated
      ? `${parsed?.authMethod || 'claude.ai'}${plan ? ` (${plan})` : ''}${parsed?.email ? ` · ${parsed.email}` : ''}`
      : parseError || 'not signed in';
    return result(authenticated, detail, connected);
  }
  if (id === 'codex' || id === 'agy') {
    const text = id === 'codex' ? `${st.stdout} ${st.stderr}`.trim() : st.stdout || st.stderr || 'signed in';
    const authenticated = id === 'codex' ? st.ok && /logged in/i.test(text) : st.ok;
    const wired = id === 'agy' ? Boolean(mcp?.ok && /^\s*octra\s+/im.test(mcp.stdout)) : connected;
    const mcpPath = wired ? registeredAgentCliPath(id, mcp?.stdout || '') : '';
    const staleWire = Boolean(wired && isStaleAgentCliPath(mcpPath, DEFAULT_CLI));
    return result(authenticated, authenticated ? text.split('\n')[0].trim() : 'not signed in', wired, 'mcp', {
      mcpPath,
      staleWire
    });
  }
  if (id === 'kimi') {
    const lines = st.stdout.split('\n').map(l => l.trim());
    const hasOauth = lines.some(l => /managed:kimi-code|source=oauth|type=kimi/i.test(l));
    const modelLine = lines.find(l => /^Default model:/i.test(l));
    let hasCred = false;
    try {
      hasCred = fs.readdirSync(path.join(os.homedir(), '.kimi-code', 'oauth')).length > 0;
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(err?.code)) throw err;
    }
    const authenticated = Boolean(st.ok && (hasOauth || hasCred));
    const model = modelLine ? modelLine.replace(/^Default model:\s*/i, '') : 'kimi-code';
    const wired = fs.existsSync(kimiUserSkillPath());
    const mcpPath = wired ? registeredAgentCliPath('kimi') : '';
    const staleWire = Boolean(wired && isStaleAgentCliPath(mcpPath, DEFAULT_CLI));
    return result(authenticated, authenticated ? `${model} (oauth)` : 'not signed in', wired, 'skill+cli', {
      mcpPath,
      staleWire
    });
  }
  throw new ValidationError(`unsupported agent: ${id}`);
}
export const inspectAllAgents = () => AGENT_IDS.map(inspectAgent);
function removeIntegrations(id) {
  const scope = id === 'claude' ? ['-s', 'user'] : [];
  for (const name of ['octra-cloud', 'octracloud', MCP_SERVER_NAME]) runCapture(id, ['mcp', 'remove', ...scope, name], 6000);
  return scope;
}
const clearLegacySkills = () => kimiLegacySkillDirs().forEach(dir => removeIfExists(dir, { recursive: true }));
export function wireAgentIntegration(rawId, cloudCliPath = DEFAULT_CLI) {
  const [id, cli] = [resolveAgentId(rawId), path.resolve(cloudCliPath)];
  if (['claude', 'codex', 'agy'].includes(id)) {
    const scope = removeIntegrations(id);
    const res = runCapture(id, ['mcp', 'add', ...scope, MCP_SERVER_NAME, '--', process.execPath, cli, 'mcp-server'], 8000);
    const label = id === 'agy' ? 'antigravity' : id;
    if (!res.ok) throw new IoError(label + ' mcp add failed: ' + (res.stderr || res.stdout));
    return {
      ok: true,
      id,
      mode: 'mcp',
      detail: `registered ${id === 'claude' ? 'user' : label} mcp server "${MCP_SERVER_NAME}"`
    };
  }
  if (id === 'kimi') {
    const skillPath = kimiUserSkillPath();
    clearLegacySkills();
    writeAtomic(
      skillPath,
      fs.readFileSync(path.join(REPO_SKILLS_DIR, 'octra', 'SKILL.md'), 'utf8').replaceAll('__CLOUD_CLI__', cli)
    );
    return { ok: true, id, mode: 'skill+cli', detail: `installed kimi skill at ${skillPath}` };
  }
  throw new ValidationError(`unsupported agent: ${id}`);
}
export function ensureCurrentAgentIntegration(rawId, cloudCliPath = DEFAULT_CLI, { status = null, bestEffort = false } = {}) {
  const [id, cliPath] = [resolveAgentId(rawId), path.resolve(cloudCliPath)];
  if (!['codex', 'agy', 'kimi'].includes(id)) return { refreshed: false, id, cliPath };
  let previousPath = typeof status?.mcpPath === 'string' && status.mcpPath ? status.mcpPath : '';
  if (!previousPath) {
    if (id === 'kimi') previousPath = registeredAgentCliPath('kimi');
    else if (id === 'codex') {
      const j = runCapture('codex', ['mcp', 'get', MCP_SERVER_NAME, '--json'], 6000);
      const out = j.ok ? j.stdout : runCapture('codex', ['mcp', 'get', MCP_SERVER_NAME], 6000).stdout;
      previousPath = registeredAgentCliPath('codex', out);
    } else if (id === 'agy') {
      previousPath = registeredAgentCliPath('agy', runCapture('agy', ['mcp', 'list'], 6000).stdout);
    }
  }
  if (!isStaleAgentCliPath(previousPath, cliPath)) return { refreshed: false, id, previousPath, cliPath };
  try {
    return { refreshed: true, id, previousPath, cliPath, wired: wireAgentIntegration(id, cliPath) };
  } catch (err) {
    if (!bestEffort) throw err;
    process.stderr.write(`warning: could not refresh ${id} mcp integration: ${err.message}\n`);
    return { refreshed: false, id, previousPath, cliPath, error: err.message };
  }
}
export function unwireAgentIntegration(rawId) {
  const id = resolveAgentId(rawId);
  if (id === 'kimi')
    return (
      clearLegacySkills(),
      removeIfExists(path.dirname(kimiUserSkillPath()), { recursive: true }),
      { ok: true, id, removed: true }
    );
  if (['claude', 'codex', 'agy'].includes(id)) return (removeIntegrations(id), { ok: true, id, removed: true });
  throw new ValidationError('unsupported agent: ' + id);
}
export async function connectAgent(rawId, { forceLogin = false, skipLogin = false, cloudCliPath = DEFAULT_CLI } = {}) {
  const id = resolveAgentId(rawId);
  let status = await inspectAgentAsync(id);
  if (!status.installed) return { ok: false, id, error: `${AGENT_LABELS[id]} (${id}) cli is not installed in PATH`, status };
  if (forceLogin || (!status.authenticated && !skipLogin)) {
    await runProcess(id, id === 'claude' ? ['auth', 'login'] : ['login'], { printMode: false });
    status = await inspectAgentAsync(id);
  }
  if (!status.authenticated) return { ok: false, id, error: `${AGENT_LABELS[id]} subscription is not authenticated`, status };
  const wired = wireAgentIntegration(id, cloudCliPath);
  return { ok: true, id, wired, status: await inspectAgentAsync(id) };
}
