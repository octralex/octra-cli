import { AGENT_IDS } from './agent-names.js';
import { validateComputeSpec } from './compute.js';
import { CIRCLE_RE, ensure } from './crypto-kdf.js';
import { ValidationError } from './errors.js';
import { isLoopbackUrl, normalizeLocalBaseUrl } from './ssrf.js';
export const SETTINGS_SCHEMA = 'octra-settings/1';
export const DEFAULT_SETTINGS = Object.freeze({
  session_ttl_sec: 1800,
  mouse: false,
  show_overview: true,
  default_network: 'mainnet',
  default_agent: '',
  ephemeral_chat: false,
  agent_models: Object.freeze({}),
  docs_circle_id: '',
  local_model: null,
  compute_model: null
});
export const SETTING_KEYS = Object.freeze(Object.keys(DEFAULT_SETTINGS));
const [AGENT_ID_RE, PROTO_KEYS] = [/^[a-z][a-z0-9_-]{1,23}$/, new Set(['__proto__', 'constructor', 'prototype'])];
const FORBIDDEN_NORM = new Set(
  'password privatekey privb64 seed mnemonic enckeyb64 ownertoken foldergrant allowunrestricted autoapprove'.split(' ')
);
const isPlainObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
export function cleanModelId(model) {
  const m = String(model || '').trim();
  if (m && (m.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(m))) throw new ValidationError(`invalid model id: ${m}`);
  return m;
}
export function validateLocalModelConfig(spec = {}) {
  const [url, allowInsecure] = [normalizeLocalBaseUrl(spec.url), Boolean(spec.allow_insecure)];
  if (url.startsWith('http://') && !isLoopbackUrl(url) && !allowInsecure)
    throw new ValidationError('non-loopback http:// endpoints require https:// or --allow-insecure');
  const model = String(spec.model || '').trim();
  if (!model || model.length > 160) throw new ValidationError('local model name required (e.g. qwen3:8b or gemma3:4b)');
  const [label, tokenSecret, rounds] = [
    `${spec.label || model}`.trim().slice(0, 48),
    String(spec.token_secret || '').trim(),
    spec.max_tool_rounds ?? ''
  ];
  const maxToolRounds = rounds === '' ? 8 : Number(rounds);
  if (!Number.isInteger(maxToolRounds) || maxToolRounds < 0 || maxToolRounds > 16)
    throw new ValidationError('max_tool_rounds must be an integer between 0 and 16');
  const config = { url, model, label, max_tool_rounds: maxToolRounds };
  if (spec.context_window !== undefined && spec.context_window !== null && spec.context_window !== '') {
    const cw = Number(spec.context_window);
    if (!Number.isInteger(cw) || cw < 4096 || cw > 10000000)
      throw new ValidationError('context_window must be an integer between 4096 and 10000000');
    config.context_window = cw;
  }
  if (tokenSecret) config.token_secret = tokenSecret;
  if (allowInsecure) config.allow_insecure = true;
  return config;
}
export function assertNoForbiddenKeys(value, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) return void value.forEach(item => assertNoForbiddenKeys(item, seen));
  for (const key of Object.getOwnPropertyNames(value)) {
    const lower = key.toLowerCase();
    if (PROTO_KEYS.has(lower) || FORBIDDEN_NORM.has(lower.replace(/[^a-z0-9]/g, '')))
      throw new ValidationError(`forbidden key "${key}" is not allowed in settings`);
    assertNoForbiddenKeys(value[key], seen);
  }
}
export function validateSettingValue(key, value) {
  assertNoForbiddenKeys(value);
  if (key === 'session_ttl_sec') {
    ensure(
      typeof value === 'number' && Number.isInteger(value) && value >= 60 && value <= 86400,
      'session_ttl_sec must be an integer 60..86400'
    );
    return value;
  }
  if (['mouse', 'show_overview', 'ephemeral_chat'].includes(key))
    return (ensure(typeof value === 'boolean', `${key} must be a boolean`), value);
  if (key === 'default_network')
    return (ensure(value === 'devnet' || value === 'mainnet', 'default_network must be "devnet" or "mainnet"'), value);
  if (key === 'default_agent') {
    ensure(typeof value === 'string', 'default_agent must be a string');
    const id = value.trim().toLowerCase();
    ensure(!id || AGENT_IDS.includes(id) || id === 'local' || AGENT_ID_RE.test(id), `invalid default_agent: ${value}`);
    return id;
  }
  if (key === 'docs_circle_id') {
    ensure(typeof value === 'string', 'docs_circle_id must be a string');
    const id = value.trim();
    return (ensure(!id || CIRCLE_RE.test(id), `invalid docs_circle_id: ${value}`), id);
  }
  if (key === 'agent_models') {
    ensure(isPlainObject(value), 'agent_models must be a JSON object');
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      ensure(AGENT_ID_RE.test(k.toLowerCase()), `invalid agent id in agent_models: ${k}`);
      ensure(typeof v === 'string', `agent_models.${k} must be a string`);
      const m = cleanModelId(v);
      if (m) out[k.toLowerCase()] = m;
    }
    return out;
  }
  if (key === 'local_model')
    return value === null || value === ''
      ? null
      : (ensure(isPlainObject(value), 'local_model must be an object or null'), validateLocalModelConfig(value));
  if (key === 'compute_model') {
    if (value === null || value === '') return null;
    ensure(isPlainObject(value), 'compute_model must be an object or null');
    const [spec, tpl] = [validateComputeSpec(value), typeof value.params_template === 'string' ? value.params_template : ''];
    ensure(tpl.length <= 4096, 'compute_model.params_template exceeds 4096 chars');
    return tpl ? { ...spec, params_template: tpl } : spec;
  }
  throw new ValidationError(`unknown setting key: ${key}`);
}
export function validateSettingsDoc(raw, { strict = false } = {}) {
  ensure(isPlainObject(raw), 'settings must be a JSON object');
  assertNoForbiddenKeys(raw);
  if (raw.schema !== undefined) ensure(raw.schema === SETTINGS_SCHEMA, `unsupported settings schema: ${raw.schema}`);
  const [settings, extras, warnings] = [{ ...DEFAULT_SETTINGS, agent_models: {} }, {}, []];
  for (const key of Object.keys(raw)) {
    if (key === 'schema') continue;
    if (SETTING_KEYS.includes(key)) settings[key] = validateSettingValue(key, raw[key]);
    else if (strict) throw new ValidationError(`unknown setting key: ${key}`);
    else {
      extras[key] = raw[key];
      warnings.push(`preserving unknown setting key "${key}"`);
    }
  }
  return { settings, extras, warnings };
}
export function parseSettingCliValue(key, raw) {
  ensure(SETTING_KEYS.includes(key), `unknown setting key: ${key}`);
  if (key === 'session_ttl_sec') {
    ensure(/^\d+$/.test(String(raw).trim()), 'session_ttl_sec must be an integer 60..86400');
    return validateSettingValue(key, Number(raw));
  }
  if (['mouse', 'show_overview', 'ephemeral_chat'].includes(key)) {
    const s = String(raw).trim().toLowerCase();
    if (['true', '1', 'on', 'yes'].includes(s)) return true;
    if (['false', '0', 'off', 'no'].includes(s)) return false;
    throw new ValidationError(`${key} expects true or false`);
  }
  if (['agent_models', 'local_model', 'compute_model'].includes(key)) {
    const s = String(raw).trim();
    if (['null', 'none', 'clear', ''].includes(s.toLowerCase())) return key === 'agent_models' ? {} : null;
    try {
      return validateSettingValue(key, JSON.parse(s));
    } catch (err) {
      if (err instanceof ValidationError) throw err;
      throw new ValidationError(`${key} requires valid JSON`, { cause: err });
    }
  }
  const s = String(raw ?? '').trim();
  return validateSettingValue(key, ['none', 'clear'].includes(s.toLowerCase()) ? '' : s);
}
function parseEnvBool(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const s = String(raw).trim().toLowerCase();
  return ['1', 'true', 'on', 'yes'].includes(s) ? true : ['0', 'false', 'off', 'no'].includes(s) ? false : fallback;
}
export function resolveEffectiveSettings(stored = DEFAULT_SETTINGS, { cli = {}, env = {}, workspace = {} } = {}) {
  const base = { ...DEFAULT_SETTINGS, ...stored, agent_models: { ...(stored?.agent_models || {}) } };
  const ttlRaw = cli.ttl !== undefined && cli.ttl !== '' ? cli.ttl : env.OCTRA_TTL;
  const session_ttl_sec =
    ttlRaw !== undefined && ttlRaw !== '' ? parseSettingCliValue('session_ttl_sec', ttlRaw) : base.session_ttl_sec;
  const mouse = parseEnvBool(env.OCTRA_MOUSE, base.mouse);
  const netRaw = String(cli.network || env.OCTRA_NETWORK || workspace?.network || base.default_network)
    .trim()
    .toLowerCase();
  const default_network = netRaw === 'mainnet' || netRaw === 'devnet' ? netRaw : base.default_network;
  const default_agent = String(workspace?.active_agent || base.default_agent || '').trim();
  const docsRaw = String(env.OCTRA_DOCS_CIRCLE || '').trim();
  const docs_circle_id = CIRCLE_RE.test(docsRaw) ? docsRaw : base.docs_circle_id;
  const agent_models = { ...base.agent_models };
  if (cli.agent && cli.model) agent_models[String(cli.agent).toLowerCase()] = cleanModelId(cli.model);
  return { ...base, session_ttl_sec, mouse, default_network, default_agent, docs_circle_id, agent_models };
}
