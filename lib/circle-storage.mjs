import { fileURLToPath } from 'node:url';
import { loadLocalConfig, saveLocalConfig } from './session.mjs';

const BUNDLED = fileURLToPath(new URL('../dist/agent-cloud.wasm', import.meta.url));
const DEPLOY_TARGET = 32 * 1024 * 1024;

export async function circleCapacity(client, pending = 0) {
  if (!Number.isSafeInteger(pending) || pending < 0) throw new Error('invalid write size');
  const id = client.circleId;
  const [meta, info] = await Promise.all([
    client.rpc.viewJson(id, 'get_meta', [], client.signer),
    client.rpc.circleInfo(id, client.signer).catch(() => null)
  ]);
  if (!meta?.initialized || meta.archived || meta.next_circle) throw new Error('workspace moved. unlock from the original address to continue.');
  const used = Number(meta.kv_bytes);
  if (meta.kv_bytes == null || !Number.isSafeInteger(used) || used < 0) throw new Error('circle usage is unavailable');
  const reported = Number(info?.limits?.max_stable_bytes ?? info?.max_stable_bytes);
  const known = Number.isSafeInteger(reported) && reported > 0;
  const limit = known ? Math.min(reported, DEPLOY_TARGET) : DEPLOY_TARGET;
  const threshold = Math.floor(limit * 0.85);
  const expandable = info?.privacy_class === 'public' && (!info.browser_mode || info.browser_mode === 'gateway_allowed') &&
    (!info.resource_mode || info.resource_mode === 'public_resources') && !client.rpc._authCircles.has(id) &&
    meta.owner === client.signer.address && !meta.read_only && Number(meta.shard_index) < 64;
  return {
    circle: id, index: Number(meta.shard_index), previous: meta.prev_circle || '', used, pending, limit,
    limit_source: known && reported <= DEPLOY_TARGET ? 'reported' : 'deployment target',
    threshold, needs_space: used + pending > threshold, expandable, read_only: Boolean(meta.read_only),
    privacy_class: info?.privacy_class ? String(info.privacy_class).toLowerCase() : (client.privacyClass || '')
  };
}

export function estimatedRecordBytes(text, extra = 0) {
  const bytes = Buffer.byteLength(String(text), 'utf8');
  return 4096 + extra + Math.ceil(bytes * 1.5) + Math.ceil(bytes / 32768) * 256;
}

export async function prepareSpace(client, pending, { expandOnce = false } = {}) {
  const state = await circleCapacity(client, pending);
  if (state.read_only) throw new Error('circle is read-only. no write submitted.');
  if (!state.needs_space) return null;
  if (!state.expandable) throw new Error('space is low. only an owner of a verified public circle with compatible modes can expand.');
  if (pending > state.threshold) throw new Error('write is too large for one circle. split this batch before saving.');
  if (expandOnce !== true) throw new Error('space is low. run octra capacity, then authorize one paid rollover with --expand-once.');
  if (!client.password) throw new Error('one expansion requires an owner unlock with the workspace password');
  const result = await client.rollover(BUNDLED);
  const after = await circleCapacity(client, pending);
  if (after.previous !== state.circle || after.circle !== result.next_circle || after.index !== state.index + 1) throw new Error('could not verify the new circle link. reopen the original address.');
  const cfg = loadLocalConfig();
  const actualPrivacy = after.privacy_class || client.privacyClass || cfg.privacy_class || '';
  if (cfg.circle_id === state.circle) {
    saveLocalConfig({ ...cfg, circle_id: after.circle, ...(actualPrivacy ? { privacy_class: actualPrivacy } : {}) });
  }
  if (after.needs_space) throw new Error('one circle was linked but active work still fills the reserve. archive completed work before another write.');
  return { previous: state.circle, circle: after.circle, index: after.index, moved: result.migrated_handoffs };
}
