import { errorMessage, AuthError, ProtocolError, ValidationError } from './errors.js';
import { readWasmBytes } from './fs-safe.js';
import { fileURLToPath } from 'node:url';
import { loadLocalConfig, saveLocalConfig } from './session-state.js';
import { updateRegistryRollover } from './workspace-registry.js';
const [BUNDLED, DEPLOY_TARGET] = [fileURLToPath(new URL('../dist/agent-cloud.wasm', import.meta.url)), 32 * 1024 * 1024];
export async function circleCapacity(client, pending = 0) {
  if (!Number.isSafeInteger(pending) || pending < 0) throw new ValidationError('invalid write size');
  if (client?.workspaceMode === 'local') return client.circleCapacity(pending);
  const id = client.circleId;
  const infoCall = async () => client.rpc.circleInfo(id, client.signer);
  const [result, live] = await Promise.allSettled([client.rpc.viewJson(id, 'get_meta', [], client.signer), infoCall()]);
  if (result.status === 'rejected') throw result.reason;
  const [meta, info] = [result.value, live.value];
  const privacyError = live.status === 'rejected' ? errorMessage(live.reason) : null;
  if (!meta?.initialized || meta.archived || meta.next_circle) throw new ProtocolError('workspace moved. unlock from the root.');
  const used = Number(meta.kv_bytes ?? NaN);
  if (!Number.isSafeInteger(used) || used < 0) throw new ProtocolError('circle usage is unavailable');
  const reported = Number(info?.limits?.max_stable_bytes ?? info?.max_stable_bytes);
  const known = Number.isSafeInteger(reported) && reported > 0;
  const limit = known ? Math.min(reported, DEPLOY_TARGET) : DEPLOY_TARGET;
  const threshold = Math.floor(limit * 0.85);
  const lower = v => (typeof v === 'string' ? v.trim().toLowerCase() : '');
  const privacy = lower(info?.privacy_class) || null;
  const browser = !info?.browser_mode || lower(info.browser_mode) === 'gateway_allowed';
  const resources = !info?.resource_mode || lower(info.resource_mode) === 'public_resources';
  const owner = meta.owner === client.signer.address && client.rpc._authCircles?.has(id) === false;
  const expandable = privacy === 'public' && browser && resources && owner && !meta.read_only && Number(meta.shard_index) < 64;
  const location = { circle: id, index: Number(meta.shard_index), previous: meta.prev_circle || '' };
  const limit_source = known && reported <= DEPLOY_TARGET ? 'reported' : 'deployment target';
  const usage = { used, pending, limit, limit_source, threshold, needs_space: used + pending > threshold };
  const access = { expandable, read_only: Boolean(meta.read_only), privacy_class: privacy, privacy_error: privacyError || null };
  return { ...location, ...usage, ...access };
}
export function estimatedRecordBytes(text, extra = 0) {
  const bytes = Buffer.byteLength(String(text), 'utf8');
  return 4096 + extra + Math.ceil(bytes * 1.5) + Math.ceil(bytes / 32768) * 256;
}
export async function prepareSpace(client, pending, { expandOnce = false } = {}) {
  const state = await circleCapacity(client, pending);
  if (client?.workspaceMode === 'local') {
    if (state.needs_space) throw new ValidationError('local encrypted store is near its 64 MiB limit');
    return null;
  }
  if (state.read_only) throw new AuthError('circle is read-only. no write submitted.');
  if (!state.needs_space) return null;
  if (!state.expandable) throw new AuthError('space is low. only owners of compatible public circles can expand.');
  if (pending > state.threshold) throw new ValidationError('write is too large for one circle. split this batch before saving.');
  if (expandOnce !== true) throw new AuthError('space is low. authorize one paid rollover with --expand-once.');
  if (!client.password) throw new AuthError('one expansion requires an owner unlock with the workspace password');
  const result = await client.rollover(readWasmBytes(BUNDLED), client.password);
  const after = await circleCapacity(client, pending);
  if (after.previous !== state.circle || after.circle !== result.next_circle || after.index !== state.index + 1)
    throw new ProtocolError('could not verify the new circle link. reopen the original address.');
  updateRegistryRollover(state.circle, after.circle, after.privacy_class || 'public');
  const cfg = loadLocalConfig();
  if (cfg.circle_id === state.circle)
    saveLocalConfig({
      ...cfg,
      workspace_mode: 'circle',
      workspace_id: after.circle,
      circle_id: after.circle,
      privacy_class: after.privacy_class || 'public'
    });
  if (after.needs_space)
    throw new AuthError('one circle was linked. archive completed work to restore free space before writing.');
  return { previous: state.circle, circle: after.circle, index: after.index, moved: result.migrated_handoffs };
}
