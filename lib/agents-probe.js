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
const kimiSkills = path.join(os.homedir(), '.kimi-code', 'skills');
const KIMI_USER_SKILL = path.join(kimiSkills, 'octra', 'SKILL.md');
const KIMI_LEGACY_SKILL_DIRS = ['octracloud', 'octra-cloud'].map(dir => path.join(kimiSkills, dir));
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
  function result(authenticated, detail, wired, wire_mode = 'mcp') {
    return { id, label, installed: true, bin, authenticated, wired, wire_mode, detail };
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
    return result(authenticated, authenticated ? text.split('\n')[0].trim() : 'not signed in', wired);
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
    return result(
      authenticated,
      authenticated ? `${model} (oauth)` : 'not signed in',
      fs.existsSync(KIMI_USER_SKILL),
      'skill+cli'
    );
  }
  throw new ValidationError(`unsupported agent: ${id}`);
}
export const inspectAllAgents = () => AGENT_IDS.map(inspectAgent);
function removeIntegrations(id) {
  const scope = id === 'claude' ? ['-s', 'user'] : [];
  for (const name of ['octra-cloud', 'octracloud', MCP_SERVER_NAME]) runCapture(id, ['mcp', 'remove', ...scope, name], 6000);
  return scope;
}
const clearLegacySkills = () => KIMI_LEGACY_SKILL_DIRS.forEach(dir => removeIfExists(dir, { recursive: true }));
function wireAgentIntegration(rawId, cloudCliPath = DEFAULT_CLI) {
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
    clearLegacySkills();
    writeAtomic(
      KIMI_USER_SKILL,
      fs.readFileSync(path.join(REPO_SKILLS_DIR, 'octra', 'SKILL.md'), 'utf8').replaceAll('__CLOUD_CLI__', cli)
    );
    return { ok: true, id, mode: 'skill+cli', detail: `installed kimi skill at ${KIMI_USER_SKILL}` };
  }
  throw new ValidationError(`unsupported agent: ${id}`);
}
export function unwireAgentIntegration(rawId) {
  const id = resolveAgentId(rawId);
  if (id === 'kimi')
    return (
      clearLegacySkills(),
      removeIfExists(path.dirname(KIMI_USER_SKILL), { recursive: true }),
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
