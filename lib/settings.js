import path from 'node:path';
import { errorMessage, ValidationError } from './errors.js';
import { defaultStateDir, ensureDirSecure, readBufferNoFollowIfExists, writeDurable } from './fs-safe.js';
import { withFileLock, withFileLockSync } from './local-store-io.js';
import {
  DEFAULT_SETTINGS,
  parseSettingCliValue,
  resolveEffectiveSettings,
  SETTING_KEYS,
  SETTINGS_SCHEMA
} from './settings-schema.js';
import { validateSettingsDoc, validateSettingValue } from './settings-schema.js';
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true });
const MAX_SETTINGS_BYTES = 1024 * 1024;
export const stateLockPath = (stateDir = defaultStateDir()) => path.join(stateDir, 'state.lock');
export const settingsFilePath = (stateDir = defaultStateDir()) => path.join(stateDir, 'settings.json');
export const withStateLock = (fn, { stateDir = defaultStateDir(), timeoutMs = 5000 } = {}) =>
  withFileLock(stateLockPath(stateDir), fn, { timeoutMs, recoveryHint: 'octra workspace unlock-store --state' });
export const withStateLockSync = (fn, { stateDir = defaultStateDir(), timeoutMs = 5000 } = {}) =>
  withFileLockSync(stateLockPath(stateDir), fn, { timeoutMs, recoveryHint: 'octra workspace unlock-store --state' });
export function readStrictJsonFile(filePath, label = 'state file') {
  const res = readBufferNoFollowIfExists(filePath, { maxBytes: MAX_SETTINGS_BYTES });
  if (!res.exists) return { exists: false, data: null };
  let parsed;
  try {
    parsed = JSON.parse(UTF8_STRICT.decode(res.bytes));
  } catch (err) {
    throw new ValidationError(`corrupt ${label} (${filePath}): ${errorMessage(err)}`, { cause: err });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new ValidationError(`invalid ${label}: expected a JSON object`);
  return { exists: true, data: parsed };
}
function migrateLegacySettingsObj(cfg) {
  const next = { schema: SETTINGS_SCHEMA, ...DEFAULT_SETTINGS, agent_models: {} };
  if (!cfg || typeof cfg !== 'object') return next;
  for (const key of SETTING_KEYS) {
    if (cfg[key] === undefined) continue;
    try {
      next[key] = validateSettingValue(key, cfg[key]);
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
    }
  }
  return next;
}
function readCurrentSettings(stateDir) {
  const existing = readStrictJsonFile(settingsFilePath(stateDir), 'settings.json');
  if (existing.exists) return { exists: true, ...validateSettingsDoc(existing.data, { strict: false }) };
  const legacy = readStrictJsonFile(path.join(stateDir, 'config.json'), 'config.json');
  const parsed = validateSettingsDoc(migrateLegacySettingsObj(legacy.exists ? legacy.data : null), { strict: true });
  return { exists: false, legacyExists: legacy.exists, ...parsed };
}
function writeSettingsPayload(stateDir, settings, extras = {}) {
  ensureDirSecure(stateDir, 0o700);
  writeDurable(
    settingsFilePath(stateDir),
    JSON.stringify({ schema: SETTINGS_SCHEMA, ...settings, ...extras }, null, 2) + '\n',
    0o600
  );
  return settings;
}
export function loadSettings({ stateDir = defaultStateDir(), onWarning = null, migrate = true } = {}) {
  const cur = readCurrentSettings(stateDir);
  for (const w of cur.warnings || []) {
    if (typeof onWarning === 'function') onWarning(w);
    else process.stderr.write(`warning: ${w}\n`);
  }
  if (!cur.exists && migrate && cur.legacyExists) {
    withStateLockSync(
      () => {
        if (!readStrictJsonFile(settingsFilePath(stateDir), 'settings.json').exists) writeSettingsPayload(stateDir, cur.settings);
      },
      { stateDir }
    );
  }
  return cur.settings;
}
export function updateSettings(mutator, { stateDir = defaultStateDir() } = {}) {
  return withStateLockSync(
    () => {
      const { settings: current, extras } = readCurrentSettings(stateDir);
      const draft = mutator({ ...current, agent_models: { ...current.agent_models } }) || current;
      const { settings } = validateSettingsDoc({ ...draft, schema: SETTINGS_SCHEMA }, { strict: true });
      return writeSettingsPayload(stateDir, settings, extras);
    },
    { stateDir }
  );
}
export function setSetting(key, rawValue, { stateDir = defaultStateDir(), fromCli = false } = {}) {
  const val = fromCli ? parseSettingCliValue(key, rawValue) : validateSettingValue(key, rawValue);
  return updateSettings(s => ({ ...s, [key]: val }), { stateDir });
}
export function setAgentModelSetting(agentId, model, { stateDir = defaultStateDir() } = {}) {
  const id = String(agentId || '')
    .trim()
    .toLowerCase();
  return updateSettings(
    s => {
      const map = { ...s.agent_models };
      if (model) map[id] = String(model);
      else delete map[id];
      return { ...s, agent_models: map };
    },
    { stateDir }
  ).agent_models;
}
export const DISPLAY_SETTING_KEYS = Object.freeze([
  'mouse',
  'show_overview',
  'ephemeral_chat',
  'session_ttl_sec',
  'default_network'
]);
export function resetDisplaySettings({ stateDir = defaultStateDir() } = {}) {
  return withStateLockSync(
    () => {
      const { settings, extras } = readCurrentSettings(stateDir);
      const patch = Object.fromEntries(DISPLAY_SETTING_KEYS.map(k => [k, DEFAULT_SETTINGS[k]]));
      return writeSettingsPayload(stateDir, { ...settings, ...patch }, extras);
    },
    { stateDir }
  );
}
export function resetSettings(key = '', { stateDir = defaultStateDir() } = {}) {
  return withStateLockSync(
    () => {
      if (!key) return writeSettingsPayload(stateDir, { ...DEFAULT_SETTINGS, agent_models: {} }, {});
      if (!SETTING_KEYS.includes(key)) throw new ValidationError(`unknown setting key: ${key}`);
      const { settings, extras } = readCurrentSettings(stateDir);
      return writeSettingsPayload(stateDir, { ...settings, [key]: key === 'agent_models' ? {} : DEFAULT_SETTINGS[key] }, extras);
    },
    { stateDir }
  );
}
export const getEffectiveSettings = ({ stateDir = defaultStateDir(), cli = {}, env = process.env, workspace = {} } = {}) =>
  resolveEffectiveSettings(loadSettings({ stateDir }), { cli, env, workspace });
export {
  DEFAULT_SETTINGS,
  parseSettingCliValue,
  resolveEffectiveSettings,
  SETTING_KEYS,
  validateSettingsDoc,
  validateSettingValue
};
