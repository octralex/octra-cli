import { childEnvironment, agentEnvironment, resolveExecutable, runProcess } from './process-env.js';
import fs from 'node:fs';
import path from 'node:path';
import { ensure } from './crypto-kdf.js';
import { errorMessage, ValidationError } from './errors.js';
import { writeAtomic, removeIfExists } from './fs-safe.js';
import { cleanModelId } from './models.js';
import { isLoopbackUrl, normalizeLocalBaseUrl } from './ssrf.js';
import { getStateDir } from './session.js';
const RESERVED =
  'local claude claude-code codex codex-cli kimi kimi-cli kimi-code agy antigravity gemini onchain any octra owner shell all private ollama';
const RESERVED_IDS = new Set(RESERVED.split(' '));
const [CUSTOM_ID_RE, CTRL_WS] = [/^[a-z][a-z0-9_-]{1,23}$/, /[\s\x00-\x1f\x7f]/];
export const customAgentsDir = () => path.join(getStateDir(), 'agents');
export function validateCustomAgentManifest(raw) {
  ensure(raw && typeof raw === 'object' && !Array.isArray(raw), 'custom agent manifest must be a JSON object');
  const field = (key, fallback = '') => String(raw[key] || fallback).trim();
  const id = field('id').toLowerCase();
  ensure(CUSTOM_ID_RE.test(id), 'agent id must be 2-24 lowercase letters, digits, - or _');
  ensure(!RESERVED_IDS.has(id), `agent id "${id}" is reserved`);
  const [name, type] = [field('name', id).slice(0, 32), field('type', 'cli').toLowerCase()];
  ensure(['cli', 'openai'].includes(type), 'agent type must be "cli" or "openai"');
  const command = field('command');
  let url = field('url');
  if (type === 'cli') {
    ensure(command, 'cli agent requires a "command" binary name or path');
    ensure(!command.startsWith('-') && !CTRL_WS.test(command), 'invalid cli agent command');
  } else {
    ensure(url, 'openai agent requires a "url" endpoint');
    url = normalizeLocalBaseUrl(url);
    const okProto = !url.startsWith('http://') || isLoopbackUrl(url) || raw.allow_insecure;
    ensure(okProto, 'openai agent non-loopback http:// endpoints require https:// or allow_insecure');
  }
  const args = Array.isArray(raw.args) ? raw.args.map(String) : ['{{prompt}}'];
  ensure(!args.some(a => a.includes('\0')), 'agent arguments must not contain NUL bytes');
  const rawCw = raw.context_window === undefined || raw.context_window === null ? 128000 : Number(raw.context_window);
  const okCw = Number.isFinite(rawCw) && rawCw >= 4096 && rawCw <= 10000000;
  ensure(okCw, 'context_window must be a finite number between 4096 and 10000000');
  const info = { id, name, type, args, context_window: Math.floor(rawCw), mcp: raw.mcp !== false };
  if (command) info.command = command;
  if (url) info.url = url;
  if (raw.allow_insecure) info.allow_insecure = true;
  const [modelFlag, defModel] = [field('model_flag'), field('default_model')];
  if (modelFlag) {
    ensure(!CTRL_WS.test(modelFlag), 'invalid model_flag');
    info.model_flag = modelFlag;
  }
  if (defModel) {
    ensure(!defModel.startsWith('-') && !CTRL_WS.test(defModel), 'invalid default_model');
    info.default_model = defModel;
  }
  if (Array.isArray(raw.interactive_args) && raw.interactive_args.length) {
    const iArgs = raw.interactive_args.map(String);
    ensure(!iArgs.some(a => a.includes('\0')), 'agent interactive_args must not contain NUL bytes');
    info.interactive_args = iArgs;
  }
  const actions = Array.isArray(raw.menu_actions) ? raw.menu_actions.filter(x => x?.label && x.prompt).slice(0, 12) : [];
  if (actions.length)
    info.menu_actions = actions.map(x => ({ label: String(x.label).trim().slice(0, 36), prompt: String(x.prompt).trim() }));
  return info;
}
export function loadCustomAgents({ onWarning = null } = {}) {
  const dir = customAgentsDir();
  if (!fs.existsSync(dir)) return [];
  const list = [];
  for (const file of fs.readdirSync(dir).sort()) {
    if (!file.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      const valid = validateCustomAgentManifest(parsed);
      if (file !== `${valid.id}.json`) throw new ValidationError(`manifest filename ${file} must match id "${valid.id}"`);
      if (!list.some(a => a.id === valid.id)) list.push(valid);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      const msg = `skipping invalid custom agent manifest ${file}: ${errorMessage(err)}`;
      if (typeof onWarning === 'function') onWarning(msg, file, err);
      else process.stderr.write(`warning: ${msg}\n`);
    }
  }
  return list;
}
export function saveCustomAgent(manifest) {
  const valid = validateCustomAgentManifest(manifest);
  const file = path.join(customAgentsDir(), `${valid.id}.json`);
  return (writeAtomic(file, JSON.stringify(valid, null, 2) + '\n'), { manifest: valid, path: file });
}
export const removeCustomAgent = id => {
  const clean = `${id || ''}`.trim().toLowerCase();
  return CUSTOM_ID_RE.test(clean) && removeIfExists(path.join(customAgentsDir(), `${clean}.json`));
};
export function inspectCustomAgent(manifest) {
  const { id, name: label, url, command, default_model } = manifest;
  const base = { id, label, custom: true, manifest, detail: default_model || (manifest.type === 'openai' ? url : command) };
  if (manifest.type === 'openai') return { ...base, installed: true, authenticated: true, wired: true, bin: url };
  const bin = resolveExecutable(command, childEnvironment());
  return { ...base, installed: !!bin, authenticated: !!bin, wired: !!bin && manifest.mcp, bin };
}
export async function runCustomCliAgent(manifest, opts) {
  const { prompt = '', briefing = '', model = '', sockPath = '', workspaceId = '', circleId = '' } = opts;
  const { cwd = process.cwd(), printMode = true, signal = null, onChild = null } = opts;
  if (manifest?.type !== 'cli' || !manifest.command) throw new ValidationError('custom CLI agent manifest required');
  const fullPrompt = briefing ? `${briefing}\n## Task\n${prompt}` : prompt;
  const templateArgs = !printMode && manifest.interactive_args?.length ? manifest.interactive_args : manifest.args;
  const argv = [];
  const safeModel = model && model !== 'default' ? cleanModelId(model) : '';
  if (manifest.model_flag && safeModel) argv.push(manifest.model_flag, safeModel);
  let usedPlaceholder = false;
  for (const a of templateArgs) {
    if (a.includes('{{prompt}}')) usedPlaceholder = true;
    argv.push(a.replace(/\{\{(prompt|briefing)\}\}/g, (_, k) => (k === 'prompt' ? fullPrompt : briefing)));
  }
  if (!usedPlaceholder && fullPrompt) argv.push(fullPrompt);
  const env = agentEnvironment(manifest.id, sockPath, workspaceId || circleId, circleId);
  return runProcess(manifest.command, argv, { cwd, env, signal, printMode, onChild });
}
export function buildCustomAgentInitPrompt({ cliPath = 'octra' } = {}) {
  const manifest = { id: '<short-lowercase-id>', name: '<display name>', type: 'cli', command: '<your-cli-binary>' };
  const args = ['<non-interactive-flag>', '{{prompt}}'];
  const flags = { args, model_flag: '--model', default_model: '<fastest-model-id>', context_window: 200000, mcp: true };
  const prompt = 'list open handoffs assigned to me, claim one, execute it, and mark done.';
  const menu_actions = [{ label: 'claim next handoff', prompt }];
  const sample = JSON.stringify({ ...manifest, ...flags, menu_actions });
  return `register yourself as a custom agent inside octra cli:
1. create a JSON manifest at ${customAgentsDir()}/<your-id>.json with permissions 0600:
${sample}
2. if your runtime supports MCP, register stdio MCP server "octra" running: ${cliPath} mcp-server
octra sets OCTRA_SOCK and OCTRA_CIRCLE when launching you. never store passwords or keys in config files.
3. run "octra agent ls" or press r in octra to verify your harness appears in the agents tab and the @ menu.`;
}
