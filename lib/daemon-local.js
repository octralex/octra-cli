import { AuthError, ValidationError } from './errors.js';
import { isLocalWorkspaceId } from './local-store-format.js';
export async function createSessionClient(sessionPayload) {
  if (sessionPayload?.workspace_mode === 'local' || isLocalWorkspaceId(sessionPayload?.workspace_id)) {
    const { LocalWorkspaceClient } = await import('./local-client.js');
    return LocalWorkspaceClient.fromSessionState(sessionPayload);
  }
  const { AgentCloudClient } = await import('./node-client.js');
  return AgentCloudClient.fromSessionState(sessionPayload);
}
export function daemonWorkspaceIdentity(client, sessionId) {
  const isLocal = client?.workspaceMode === 'local' || isLocalWorkspaceId(client?.workspaceId);
  const workspace_mode = isLocal ? 'local' : 'circle';
  const workspace_id = isLocal ? client.workspaceId : client.circleId;
  const shard_chain = isLocal
    ? []
    : Array.isArray(client?.shardChain) && client.shardChain.length
      ? client.shardChain
      : client?.circleId
        ? [client.circleId]
        : [];
  const root_circle_id = isLocal ? null : shard_chain[0] || client?.circleId || null;
  return {
    session_id: sessionId,
    workspace_mode,
    workspace_id,
    circle_id: isLocal ? null : client.circleId,
    ...(root_circle_id && { root_circle_id }),
    ...(shard_chain.length && { shard_chain }),
    network: client.network || '',
    rpc_url: client.rpcUrl || '',
    address: client.signer.address
  };
}
export function matchesWorkspaceId(session, wantId) {
  if (!session || !wantId) return false;
  if (session.workspace_id === wantId || session.circle_id === wantId || session.root_circle_id === wantId) return true;
  return Array.isArray(session.shard_chain) && session.shard_chain.includes(wantId);
}
export function assertCircleOnlyOp(client, label = 'this operation') {
  if (client?.workspaceMode === 'local' || isLocalWorkspaceId(client?.workspaceId))
    throw new ValidationError(`${label} requires an encrypted onchain Circle. run "octra backup"`);
}
export function matchesWorkspace(session, client) {
  if (!session || !client?.signer) return false;
  const cLocal = client.workspaceMode === 'local' || isLocalWorkspaceId(client.workspaceId);
  const sLocal = session.workspace_mode === 'local' || isLocalWorkspaceId(session.workspace_id);
  if (cLocal !== sLocal) return false;
  const cId = cLocal ? client.workspaceId : client.circleId;
  const sId = sLocal ? session.workspace_id : session.workspace_id || session.circle_id || '';
  if (!cId || !sId || sId !== cId || session.address !== client.signer.address) return false;
  return cLocal ? (session.rpc_url || '') === (client.rpcUrl || '') : session.rpc_url === client.rpcUrl;
}
export function matchesSession(a, b) {
  if (!a || !b) return false;
  if (b.session_id && a.session_id !== b.session_id) return false;
  const aLocal = a.workspace_mode === 'local' || isLocalWorkspaceId(a.workspace_id);
  const bLocal = b.workspace_mode === 'local' || isLocalWorkspaceId(b.workspace_id);
  if (aLocal !== bLocal) return false;
  const aId = aLocal ? a.workspace_id : a.workspace_id || a.circle_id || '';
  const bId = bLocal ? b.workspace_id : b.workspace_id || b.circle_id || '';
  if (!aId || !bId || aId !== bId || !a.address || a.address !== b.address) return false;
  return aLocal ? (a.rpc_url || '') === (b.rpc_url || '') : Boolean(a.rpc_url) && a.rpc_url === b.rpc_url;
}
export function resolveEnvWorkspacePin(env = process.env) {
  const vals = [
    ['OCTRA_WORKSPACE', String(env.OCTRA_WORKSPACE || '').trim()],
    ['OCTRA_CIRCLE', String(env.OCTRA_CIRCLE || '').trim()],
    ['OCTRA_CLOUD_CIRCLE', String(env.OCTRA_CLOUD_CIRCLE || '').trim()]
  ].filter(([, v]) => v);
  if (new Set(vals.map(([, v]) => v)).size > 1)
    throw new AuthError(`conflicting workspace environment variables: ${vals.map(([k, v]) => `${k}=${v}`).join(' vs ')}`);
  return vals[0]?.[1] || '';
}
const SAFE_PRIVACY_RESULT_KEYS = [
  'ok',
  'op',
  'wallet',
  'tx_hash',
  'key_switch_tx',
  'epoch',
  'ou',
  'state',
  'scanned',
  'refreshed'
];
export function filterProposals(proposalsMap, status, owner) {
  const want = String(status || 'all').toLowerCase();
  const list = [...proposalsMap.values()]
    .reverse()
    .filter(p => (want === 'all' || p.status === want) && (owner || !(p.kind === 'privacy' && p.owner_originated)));
  return { total: list.length, proposals: list.map(p => redactProposal(p, owner)) };
}
export function redactProposal(p, owner) {
  if (owner || p?.kind !== 'privacy') return p;
  if (p.owner_originated) {
    const { id, kind, status, wallet, chain, created_at, executed_at, rejected_at } = p;
    const base = { id, kind, status, wallet, chain, created_at };
    if (executed_at) base.executed_at = executed_at;
    if (rejected_at) base.rejected_at = rejected_at;
    return {
      ...base,
      reason: '',
      prepared: { op: 'privacy', encrypted_balance: 'owner_only', pvac_key_status: 'owner_only' },
      result: p.result ? { ok: Boolean(p.result.ok), ...(p.result.state && { state: p.result.state }) } : null,
      error: p.error ? 'privacy operation failed (see owner session for details)' : null
    };
  }
  const out = { ...p };
  if (p.prepared) out.prepared = { ...p.prepared, encrypted_balance: 'owner_only', pvac_key_status: 'checked on owner review' };
  if (p.result && typeof p.result === 'object') {
    const safe = {};
    for (const k of SAFE_PRIVACY_RESULT_KEYS) if (p.result[k] !== undefined) safe[k] = p.result[k];
    if (Array.isArray(p.result.claimed)) safe.claimed_count = p.result.claimed.length;
    out.result = safe;
  }
  if (p.error) out.error = 'privacy operation failed (see owner session for details)';
  return out;
}
