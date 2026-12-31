import { childEnvironment } from './process-env.mjs';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getStateDir } from './session.mjs';

const RESERVED_IDS = new Set(['local', 'claude', 'codex', 'kimi', 'agy', 'antigravity', 'gemini', 'onchain', 'any', 'octra', 'owner', 'shell', 'all']);
const CUSTOM_ID_RE = /^[a-z][a-z0-9_-]{1,23}$/;

export function customAgentsDir() {
  return path.join(getStateDir(), 'agents');
}

export function validateCustomAgentManifest(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('custom agent manifest must be a JSON object');
  const id = String(raw.id || '').trim().toLowerCase();
  if (!CUSTOM_ID_RE.test(id)) throw new Error('agent id must be 2-24 lowercase letters, digits, - or _');
  if (RESERVED_IDS.has(id)) throw new Error(`agent id "${id}" is reserved`);
  const name = String(raw.name || id).trim().slice(0, 32);
  const type = String(raw.type || 'cli').trim().toLowerCase();
  if (!['cli', 'openai'].includes(type)) throw new Error('agent type must be "cli" or "openai"');
  const command = String(raw.command || '').trim();
  const url = String(raw.url || '').trim();
  if (type === 'cli' && !command) throw new Error('cli agent requires a "command" binary name or path');
  if (type === 'openai' && !url) throw new Error('openai agent requires a "url" endpoint');
  const args = Array.isArray(raw.args) ? raw.args.map(String) : ['{{prompt}}'];
  const interactiveArgs = Array.isArray(raw.interactive_args) ? raw.interactive_args.map(String) : [];
  const modelFlag = String(raw.model_flag || '').trim();
  const defaultModel = String(raw.default_model || '').trim();
  const contextWindow = raw.context_window ? Math.max(4096, Number(raw.context_window) || 128000) : 128000;
  const menuActions = Array.isArray(raw.menu_actions)
    ? raw.menu_actions
      .filter(x => x && x.label && x.prompt)
      .slice(0, 12)
      .map(x => ({ label: String(x.label).trim().slice(0, 36), prompt: String(x.prompt).trim() }))
    : [];
  return {
    id,
    name,
    type,
    ...(command ? { command } : {}),
    ...(url ? { url } : {}),
    args,
    ...(interactiveArgs.length ? { interactive_args: interactiveArgs } : {}),
    ...(modelFlag ? { model_flag: modelFlag } : {}),
    ...(defaultModel ? { default_model: defaultModel } : {}),
    context_window: contextWindow,
    mcp: raw.mcp !== false,
    ...(menuActions.length ? { menu_actions: menuActions } : {})
  };
}

export function loadCustomAgents() {
  const dir = customAgentsDir();
  if (!fs.existsSync(dir)) return [];
  const list = [];
  for (const file of fs.readdirSync(dir).sort()) {
    if (!file.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      const valid = validateCustomAgentManifest(parsed);
      if (!list.some(a => a.id === valid.id)) list.push(valid);
    } catch {}
  }
  return list;
}

export function saveCustomAgent(manifest) {
  const valid = validateCustomAgentManifest(manifest);
  const dir = customAgentsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${valid.id}.json`);
  fs.writeFileSync(file, JSON.stringify(valid, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
  return { manifest: valid, path: file };
}

export function removeCustomAgent(id) {
  const clean = String(id || '').trim().toLowerCase();
  if (!CUSTOM_ID_RE.test(clean)) return false;
  const file = path.join(customAgentsDir(), `${clean}.json`);
  if (!fs.existsSync(file)) return false;
  fs.unlinkSync(file);
  return true;
}

export function inspectCustomAgent(manifest) {
  if (manifest.type === 'openai') {
    return {
      id: manifest.id,
      label: manifest.name,
      custom: true,
      manifest,
      installed: true,
      authenticated: true,
      wired: true,
      bin: manifest.url,
      detail: manifest.default_model || manifest.url
    };
  }
  const which = spawnSync('which', [manifest.command], { env: childEnvironment(), encoding: 'utf8', timeout: 3000 });
  const installed = which.status === 0 || fs.existsSync(manifest.command);
  const bin = installed ? (which.stdout?.trim() || manifest.command) : null;
  return {
    id: manifest.id,
    label: manifest.name,
    custom: true,
    manifest,
    installed,
    authenticated: installed,
    wired: installed && manifest.mcp,
    bin,
    detail: manifest.default_model || manifest.command
  };
}

export async function runCustomCliAgent(manifest, {
  prompt = '',
  briefing = '',
  model = '',
  sockPath = '',
  circleId = '',
  cwd = process.cwd(),
  printMode = true,
  signal = null
}) {
  const fullPrompt = briefing ? `${briefing}\n## Task\n${prompt}` : prompt;
  const templateArgs = (!printMode && manifest.interactive_args?.length) ? manifest.interactive_args : manifest.args;
  const argv = [];
  if (manifest.model_flag && model && model !== 'default') {
    argv.push(manifest.model_flag, model);
  }
  let usedPlaceholder = false;
  for (const a of templateArgs) {
    if (a.includes('{{prompt}}')) {
      usedPlaceholder = true;
      argv.push(a.replaceAll('{{prompt}}', fullPrompt));
    } else if (a.includes('{{briefing}}')) {
      argv.push(a.replaceAll('{{briefing}}', briefing));
    } else {
      argv.push(a);
    }
  }
  if (!usedPlaceholder && fullPrompt) argv.push(fullPrompt);

  const env = {
    ...childEnvironment(),
    OCTRA_SOCK: sockPath,
    OCTRA_AGENT: manifest.id,
    OCTRA_CIRCLE: circleId,
    OCTRA_CLOUD_SOCK: sockPath,
    OCTRA_CLOUD_AGENT: manifest.id,
    OCTRA_CLOUD_CIRCLE: circleId
  };

  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(manifest.command, argv, {
      cwd,
      ...(signal ? { signal } : {}),
      env,
      stdio: printMode ? ['ignore', 'pipe', 'pipe'] : 'inherit'
    });
    let stdout = '';
    let stderr = '';
    if (printMode) {
      child.stdout.setEncoding('utf8').on('data', d => { stdout += d; });
      child.stderr.setEncoding('utf8').on('data', d => { stderr += d; });
    }
    child.on('error', reject);
    child.on('close', code => resolve({ code: code ?? 0, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

export function buildCustomAgentInitPrompt({ cliPath = 'octra' } = {}) {
  const dir = customAgentsDir();
  return [
    'register yourself as a custom agent inside octra cli:',
    '',
    `1. create a JSON manifest at ${dir}/<your-id>.json with permissions 0600:`,
    '   {',
    '     "id": "<short-lowercase-id>",',
    '     "name": "<display name>",',
    '     "type": "cli",',
    '     "command": "<your-cli-binary>",',
    '     "args": ["<non-interactive-flag>", "{{prompt}}"],',
    '     "model_flag": "--model",',
    '     "default_model": "<fastest-model-id>",',
    '     "context_window": 200000,',
    '     "mcp": true,',
    '     "menu_actions": [',
    '       { "label": "claim next handoff", "prompt": "list open handoffs assigned to me, claim one, execute it, and mark done." }',
    '     ]',
    '   }',
    `2. if your runtime supports MCP, register stdio MCP server "octra" running: ${cliPath} mcp-server`,
    '   (octra sets OCTRA_SOCK and OCTRA_CIRCLE in your process env when launching you; never store passwords or keys in config files).',
    '3. run "octra agent ls" or press r in octra to verify your harness appears in 3 agents and @<your-id>.'
  ].join('\n');
}
