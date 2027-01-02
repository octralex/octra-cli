import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AGENT_IDS } from './agent-names.js';
import { INLINE_CONTEXT_BODY_LIMIT, MAX_INLINE_CONTEXT_CIPHERTEXT, splitUtf8ByByteBudget, STATUS_NAMES } from './client-base.js';
import { toArray } from './client-contexts.js';
import { computeSecretTag, computeSlotTag, encryptE2E3, encryptJsonE2E3, normalizeSlotName, recordAad } from './crypto-e2e.js';
import { ensure, sha256Hex } from './crypto-kdf.js';
import { ProtocolError, RpcError, ValidationError } from './errors.js';
import { checkFee, estimateCircleCallWork } from './rpc-signer.js';
import { LOCAL_CAPS, MAX_LOCAL_CONTEXT_BODY_BYTES } from './local-store-format.js';
import { AGENTS_PLAYBOOK_SLOT } from './playbook.js';
export const MAX_GRAD_KV_BYTES = Math.floor(32 * 1024 * 1024 * 0.85);
const [MAX_CTX_PAYLOAD, MAX_BLOB_ID, KV_OVERHEAD] = [24576, 0xffffffff, 256];
const DUMMY_CIRCLE = 'oct' + '1'.repeat(44);
const isNonEmptySecret = s => !s.archived || String(s.value || '').trim() || Object.keys(s.env || {}).length > 0;
export function rewritePlaybookBody(slot, body, sourceWorkspaceId, circleId, privacyClass = '') {
  let text = String(body ?? '');
  if (slot !== AGENTS_PLAYBOOK_SLOT) return text;
  if (sourceWorkspaceId && circleId) text = text.split(sourceWorkspaceId).join(circleId);
  if (privacyClass) {
    const cls = String(privacyClass).trim().toLowerCase();
    const re = /^(- (?:circle privacy:|network:[^\r\n|]*\|[ \t]*circle privacy:)[ \t]+)local(?:[ \t]*\([^)\r\n]*\))?([ \t]*)$/gim;
    text = text.replace(re, (_, p, t) => `${p}${cls} (encrypted contents)${t}`);
  }
  return text;
}
function expectedNotesFor(h, ownerAddr, startedAtMs) {
  const notes = toArray(h.timeline).map(n => ({ ...n }));
  if (h.status_code === 1 && Number(h.lease_until_ms || 0) > startedAtMs) {
    const body = `released active local lease held by ${h.claimer || 'unknown'} during upgrade to circle`;
    const created_at = new Date(startedAtMs).toISOString();
    notes.push({ kind: '', agent: 'system', body, refs: [], author: ownerAddr, created: startedAtMs, created_at });
  }
  return notes;
}
export async function snapshotLocalWorkspace(localClient, { startedAtMs = Date.now() } = {}) {
  const s = localClient._ensureFresh();
  const contexts = [...s.contexts].sort((a, b) => a.cid - b.cid).map(c => ({ ...c, tags: toArray(c.tags) }));
  const addNotes = h => ({ ...h, expected_notes: expectedNotesFor(h, localClient.signer.address, startedAtMs) });
  const handoffs = [...s.handoffs].sort((a, b) => a.hid - b.hid).map(addNotes);
  const secrets = [];
  for (const meta of [...s.secrets].sort((a, b) => a.sid - b.sid)) {
    const full = await localClient.getSecret(meta.sid, { callerRole: 'owner' });
    if (full && isNonEmptySecret(full)) secrets.push(full);
  }
  const head = { workspace_id: localClient.workspaceId, write_seq: localClient._envelope.write_seq };
  return { ...head, meta: { ...s.meta }, profile: { ...(s.profile || {}) }, contexts, handoffs, secrets };
}
const normNote = n => ({ kind: n.kind || '', agent: n.agent || '', body: String(n.body || ''), refs: toArray(n.refs) });
const normResult = r =>
  r && (r.summary || r.body || toArray(r.refs).length)
    ? { agent: r.agent || '', summary: String(r.summary || ''), body: String(r.body || ''), refs: toArray(r.refs) }
    : null;
const finalStatusName = code => (code === 2 ? 'done' : code === 3 ? 'cancelled' : 'open');
function normContext(c, sourceWorkspaceId, circleId, privacyClass = '') {
  const body = rewritePlaybookBody(c.slot, c.body, sourceWorkspaceId, circleId, privacyClass);
  const head = { slot: normalizeSlotName(c.slot), title: c.title || c.slot, summary: String(c.summary || ''), body };
  const flags = { tags: toArray(c.tags), pinned: Boolean(c.pinned), archived: Boolean(c.archived), agent: c.agent || '' };
  return { ...head, sha256: sha256Hex(body), ...flags };
}
function normHandoff(h, idx) {
  const notes = Array.isArray(h.expected_notes) ? h.expected_notes : toArray(h.timeline);
  const code = Number(h.status_code ?? STATUS_NAMES.indexOf(h.status));
  const head = { idx, from_agent: h.from_agent || '', to_agent: h.to_agent || 'any', title: String(h.title || '') };
  const body = { summary: String(h.summary || ''), body: String(h.body || ''), next_steps: toArray(h.next_steps) };
  const lists = { refs: toArray(h.refs), ctx_slots: toArray(h.ctx_slots), private: Boolean(h.private) };
  const tail = { priority_code: Number(h.priority_code ?? 1), status: finalStatusName(code), timeline: notes.map(normNote) };
  return { ...head, ...body, ...lists, ...tail, result: normResult(h.result) };
}
function normSecret(s) {
  const head = { name: normalizeSlotName(s.name), kind: s.kind, policy: s.policy, archived: Boolean(s.archived) };
  const meta = { description: String(s.description || ''), tags: toArray(s.tags), chain: String(s.chain || '') };
  const net = { address: String(s.address || ''), rpc_url: String(s.rpc_url || '') };
  return { ...head, ...meta, ...net, value: String(s.value ?? ''), env: s.env ?? null, extra: s.extra ?? null };
}
function canonJson(v) {
  if (Array.isArray(v)) return v.map(canonJson);
  if (!v || typeof v !== 'object') return v;
  return Object.fromEntries(
    Object.keys(v)
      .sort()
      .filter(k => v[k] !== undefined)
      .map(k => [k, canonJson(v[k])])
  );
}
function normMeta(m) {
  return { name: String(m?.name || ''), description: String(m?.description || '') };
}
function normProfile(p, fallbackLabel = 'owner') {
  const { updated_at: _u, ...rest } = p && typeof p === 'object' && !Array.isArray(p) ? p : {};
  const label = String(rest.label || fallbackLabel || 'owner');
  const agents = Array.isArray(rest.agents) ? rest.agents : AGENT_IDS;
  return canonJson({ ...rest, label, agents });
}
export function computeWorkspaceLogicalDigest(snapshot, { circleId = '', sourceWorkspaceId = '', privacyClass = '' } = {}) {
  const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const bySlot = (a, b) => cmpStr(a.slot, b.slot);
  const byName = (a, b) => cmpStr(a.name, b.name);
  const meta = normMeta(snapshot.meta);
  const profile = normProfile(snapshot.profile, snapshot.meta?.handle || 'owner');
  const contexts = [...snapshot.contexts].map(c => normContext(c, sourceWorkspaceId, circleId, privacyClass)).sort(bySlot);
  const handoffs = [...snapshot.handoffs].sort((a, b) => Number(a.hid) - Number(b.hid)).map((h, i) => normHandoff(h, i + 1));
  const secrets = [...snapshot.secrets].filter(isNonEmptySecret).map(normSecret).sort(byName);
  const counts = { contexts: contexts.length, handoffs: handoffs.length, secrets: secrets.length };
  return { digest: sha256Hex(JSON.stringify({ meta, profile, contexts, handoffs, secrets })), counts };
}
export function preflightGraduation(snapshot, { circleId = '', includeOwnerWrap = false, localVault = false } = {}) {
  const targetId = circleId || DUMMY_CIRCLE;
  const [encKey, slotKey, ownerKey] = [crypto.randomBytes(32), crypto.randomBytes(32), crypto.randomBytes(32)];
  let [kvBytes, ctxTxs, hfTxs, secTxs] = [0, 0, 0, 0];
  const txPlan = [];
  const addTx = (method, payloadBytes, kvDelta, entryDelta = 2) => txPlan.push({ method, payloadBytes, kvDelta, entryDelta });
  try {
    const seal = (kind, data, scope = '', key = encKey) => encryptJsonE2E3(key, 1, data, recordAad(targetId, 1, kind, scope));
    const metaDoc = {
      name: snapshot.meta.name,
      description: snapshot.meta.description || '',
      created_at: snapshot.meta.created_at
    };
    const metaEnv = seal('meta', metaDoc);
    ensure(metaEnv.length <= 2048, `workspace metadata exceeds 2048 bytes (${metaEnv.length})`);
    const baseProf =
      snapshot.profile && typeof snapshot.profile === 'object' && !Array.isArray(snapshot.profile) ? snapshot.profile : {};
    const profDoc = {
      agents: AGENT_IDS,
      ...baseProf,
      label: baseProf.label || snapshot.meta.handle || 'owner',
      updated_at: new Date().toISOString()
    };
    const profEnv = seal('profile', profDoc, snapshot.meta.owner);
    ensure(profEnv.length <= 2048, `owner profile exceeds 2048 bytes (${profEnv.length})`);
    kvBytes += metaEnv.length + profEnv.length + KV_OVERHEAD * 2;
    for (const c of snapshot.contexts) {
      const body = rewritePlaybookBody(c.slot, c.body, snapshot.workspace_id, targetId);
      const bytes = Buffer.byteLength(body, 'utf8');
      ensure(bytes <= MAX_LOCAL_CONTEXT_BODY_BYTES, `context "${c.slot}" exceeds 2 MiB limit`);
      const slotTag = computeSlotTag(slotKey, c.slot);
      const cA = { slot: c.slot, title: c.title || c.slot, summary: c.summary || '', tags: toArray(c.tags) };
      const cB = { agent: c.agent || '', body, blob_ids: [], sha256: sha256Hex(body), bytes };
      const doc = { ...cA, ...cB, updated_at: c.updated_at || new Date().toISOString() };
      const inlineEnv = bytes <= INLINE_CONTEXT_BODY_LIMIT ? seal('ctx', doc, slotTag) : '';
      const inline = Boolean(inlineEnv) && inlineEnv.length <= (bytes < 3 ? MAX_CTX_PAYLOAD : MAX_INLINE_CONTEXT_CIPHERTEXT);
      if (inline) {
        kvBytes += inlineEnv.length + KV_OVERHEAD;
        addTx('put_context', inlineEnv.length + 192, inlineEnv.length + KV_OVERHEAD, 3);
        ctxTxs += 1;
        continue;
      }
      const [chunks, blobAad] = [splitUtf8ByByteBudget(body), recordAad(targetId, 1, 'blob')];
      for (const chunk of chunks) {
        const sealed = encryptE2E3(encKey, 1, chunk, blobAad);
        ensure(sealed.length >= 48 && sealed.length <= 49152, `context "${c.slot}" chunk exceeds 48 KiB limit`);
        kvBytes += sealed.length + KV_OVERHEAD;
        addTx('put_blob', sealed.length + 96, sealed.length + KV_OVERHEAD, 2);
      }
      const idxEnv = seal('ctx', { ...doc, body: '', blob_ids: Array(chunks.length).fill(MAX_BLOB_ID) }, slotTag);
      ensure(idxEnv.length <= MAX_CTX_PAYLOAD, `context "${c.slot}" metadata exceeds ${MAX_CTX_PAYLOAD} bytes`);
      kvBytes += idxEnv.length + KV_OVERHEAD;
      addTx('put_context', idxEnv.length + 192, idxEnv.length + KV_OVERHEAD, 3);
      ctxTxs += chunks.length + 1;
    }
    for (let i = 0; i < snapshot.handoffs.length; i++) {
      const [h, targetHid] = [snapshot.handoffs[i], String(i + 1)];
      const head = { author: h.author || snapshot.meta.owner, from_agent: h.from_agent, to_agent: h.to_agent, title: h.title };
      const body = { summary: h.summary, body: h.body, next_steps: toArray(h.next_steps), refs: toArray(h.refs) };
      const payload = seal('handoff', {
        ...head,
        ...body,
        ctx_slots: toArray(h.ctx_slots),
        ...(h.private && { private: true }),
        created_at: h.created_at
      });
      ensure(payload.length <= LOCAL_CAPS.handoff, `handoff #${h.hid} payload exceeds ${LOCAL_CAPS.handoff} bytes`);
      const hRes = normResult(h.result);
      let rLen = 0;
      if (hRes) {
        const rEnv = seal(
          'handoff_result',
          { ...hRes, completed_at: h.result?.completed_at || new Date().toISOString() },
          targetHid
        );
        ensure(rEnv.length <= LOCAL_CAPS.handoffResult, `handoff #${h.hid} result exceeds ${LOCAL_CAPS.handoffResult} bytes`);
        rLen = rEnv.length;
        kvBytes += rLen;
      }
      const openResBytes = h.status_code < 2 ? rLen : 0;
      kvBytes += payload.length + KV_OVERHEAD;
      addTx('import_handoff', payload.length + openResBytes + 256, payload.length + openResBytes + KV_OVERHEAD, 3);
      hfTxs += 1;
      for (const n of h.expected_notes || []) {
        const nHead = { agent: n.agent || 'cli', body: String(n.body || ''), ...(n.kind === 'claim' && { kind: 'claim' }) };
        const nProv = { refs: toArray(n.refs), source_author: n.author || snapshot.meta.owner, source_created: n.created ?? 0 };
        const nEnv = seal(
          'handoff_note',
          { ...nHead, ...nProv, created_at: n.created_at || new Date().toISOString() },
          targetHid
        );
        ensure(nEnv.length <= LOCAL_CAPS.handoffNote, `handoff #${h.hid} note exceeds ${LOCAL_CAPS.handoffNote} bytes`);
        kvBytes += nEnv.length + KV_OVERHEAD;
        addTx('add_handoff_note', nEnv.length + 128, nEnv.length + KV_OVERHEAD, 2);
        hfTxs += 1;
      }
      if (h.status_code === 2 || h.status_code === 3) {
        addTx('update_handoff_status', rLen + 128, rLen + KV_OVERHEAD, 2);
        hfTxs += 1;
      }
    }
    for (const sec of snapshot.secrets) {
      const [tag, updated_at] = [computeSecretTag(slotKey, sec.name), sec.updated_at || new Date().toISOString()];
      const mA = { name: sec.name, description: sec.description || '', tags: toArray(sec.tags), chain: sec.chain || '' };
      const mB = { address: sec.address || '', rpc_url: sec.rpc_url || '', has_signer: Boolean(sec.has_signer) };
      const mC = { env_keys: Object.keys(sec.env || {}), archived: Boolean(sec.archived), updated_at };
      const mEnv = seal('owner_meta_v2', { ...mA, ...mB, ...mC }, `${tag}:0:0:1`, ownerKey);
      ensure(mEnv.length <= LOCAL_CAPS.secretMeta, `secret "${sec.name}" metadata exceeds ${LOCAL_CAPS.secretMeta} bytes`);
      const vObj = { value: String(sec.value ?? ''), env: sec.env ?? null, extra: sec.extra ?? null, updated_at };
      const vEnv = seal('owner_value_v2', { ...vObj, meta_hash: sha256Hex(mEnv) }, `${tag}:0:0:1`, ownerKey);
      ensure(vEnv.length <= LOCAL_CAPS.secretValue, `secret "${sec.name}" payload exceeds ${LOCAL_CAPS.secretValue} bytes`);
      kvBytes += mEnv.length + vEnv.length + KV_OVERHEAD;
      addTx('put_secret', mEnv.length + vEnv.length + 256, mEnv.length + vEnv.length + KV_OVERHEAD, 3);
      secTxs += 1;
    }
    const overMsg = `workspace size (${kvBytes} bytes) exceeds 85% Circle limit (${MAX_GRAD_KV_BYTES})`;
    ensure(kvBytes <= MAX_GRAD_KV_BYTES, overMsg, ValidationError);
    const [setup_txs, copy_txs] = [2 + (includeOwnerWrap ? 1 : 0) + (localVault ? 0 : 1), ctxTxs + hfTxs + secTxs];
    const counts = { contexts: snapshot.contexts.length, handoffs: snapshot.handoffs.length, secrets: snapshot.secrets.length };
    const breakdown = { contexts: ctxTxs, handoffs: hfTxs, secrets: secTxs };
    const cap = { ok: true, estimated_kv_bytes: kvBytes, max_kv_bytes: MAX_GRAD_KV_BYTES };
    return { ...cap, setup_txs, copy_txs, total_txs: setup_txs + copy_txs, breakdown, counts, tx_plan: txPlan };
  } finally {
    encKey.fill(0);
    slotKey.fill(0);
    ownerKey.fill(0);
  }
}
export async function copyWorkspaceToCircle({
  snapshot,
  circleClient,
  privacyClass = '',
  onProgress = null,
  onWriteConfirmed = null,
  contextBlobs = null,
  onContextStart = null,
  onContextBlobConfirmed = null,
  onContextDone = null
}) {
  const [cidMap, stats] = [new Map(), { contexts: 0, handoffs: 0, secrets: 0, skipped: 0 }];
  const cls = privacyClass || circleClient.privacyClass || '';
  const writeDone = () => onWriteConfirmed?.();
  for (const c of snapshot.contexts) {
    const expected = normContext(c, snapshot.workspace_id, circleClient.circleId, cls);
    const existing = await circleClient.getContext(c.slot, { cidFallback: false });
    if (existing) {
      const ok = isDeepStrictEqual(normContext(existing, '', ''), expected);
      ensure(ok, `graduation conflict on context "${c.slot}"`, ProtocolError);
      cidMap.set(c.cid, existing.cid);
      stats.skipped += 1;
      await onContextDone?.(expected.slot);
      continue;
    }
    onProgress?.(`copying context ${c.slot}`);
    const savedBlobs = Array.isArray(contextBlobs)
      ? contextBlobs.find(e => e?.slot === expected.slot)
      : contextBlobs?.[expected.slot];
    const existingBlobIds =
      savedBlobs?.sha256 === expected.sha256 && Array.isArray(savedBlobs.blob_ids) ? savedBlobs.blob_ids : null;
    await onContextStart?.({ slot: expected.slot, sha256: expected.sha256 });
    const req = {
      ...c,
      body: expected.body,
      pin: Boolean(c.pinned),
      archive: Boolean(c.archived),
      expectedRev: 0,
      existingBlobIds,
      onBlobConfirmed: info => onContextBlobConfirmed?.(expected.slot, info)
    };
    const saved = await circleClient.putContext(req);
    await onContextDone?.(expected.slot);
    await writeDone();
    cidMap.set(c.cid, saved.cid);
    stats.contexts += 1;
  }
  for (let i = 0; i < snapshot.handoffs.length; i++) {
    const [h, targetHid] = [snapshot.handoffs[i], i + 1];
    const [mappedCid, expectedNotes] = [h.ctx_cid ? cidMap.get(h.ctx_cid) || 0 : 0, h.expected_notes || []];
    const [expectedNorm, existing] = [normHandoff(h, targetHid), await circleClient.getHandoff(targetHid, true, true)];
    if (existing) {
      const exNorm = normHandoff(existing, targetHid);
      const bFields = ['from_agent', 'to_agent', 'title', 'summary', 'body', 'priority_code', 'private'];
      const listsOk = ['next_steps', 'refs', 'ctx_slots'].every(k => isDeepStrictEqual(toArray(existing[k]), toArray(h[k])));
      const headOk = bFields.every(k => exNorm[k] === expectedNorm[k]) && listsOk && Number(existing.ctx_cid || 0) === mappedCid;
      ensure(headOk, `graduation conflict on handoff #${targetHid}`, ProtocolError);
      const exNotes = toArray(existing.timeline).map(normNote);
      const preOk =
        exNotes.length <= expectedNotes.length && exNotes.every((n, j) => isDeepStrictEqual(n, normNote(expectedNotes[j])));
      ensure(preOk, `graduation timeline conflict on handoff #${targetHid}`, ProtocolError);
      if (existing.status_code >= 2) {
        const rOk = isDeepStrictEqual(normResult(existing.result), expectedNorm.result);
        const cOk = existing.status_code === h.status_code && exNotes.length === expectedNotes.length && rOk;
        ensure(cOk, `graduation status conflict on handoff #${targetHid}`, ProtocolError);
        stats.skipped += 1;
        continue;
      }
      if (h.status_code < 2)
        ensure(
          isDeepStrictEqual(normResult(existing.result), expectedNorm.result),
          `graduation result conflict on handoff #${targetHid}`,
          ProtocolError
        );
      for (const note of expectedNotes.slice(exNotes.length))
        await (await circleClient._writeHandoffNote(targetHid, note, note), writeDone());
    } else {
      onProgress?.(`copying handoff #${targetHid}`);
      const st = { statusCode: 0, priorityCode: h.priority_code, ctxCid: mappedCid, leaseUntil: 0 };
      const who = { author: h.author, claimer: '', fromAgent: h.from_agent, toAgent: h.to_agent };
      const meta = { nextSteps: h.next_steps, ctxSlots: h.ctx_slots, isPrivate: h.private, createdAt: h.created_at };
      const openRes =
        h.status_code < 2 && expectedNorm.result
          ? { ...expectedNorm.result, completed_at: h.result?.completed_at || new Date().toISOString() }
          : null;
      await circleClient.importHandoff({ ...h, ...st, ...who, ...meta, expectedHid: targetHid, result: openRes });
      await writeDone();
      for (const note of expectedNotes) await (await circleClient._writeHandoffNote(targetHid, note, note), writeDone());
    }
    if (h.status_code === 2 || h.status_code === 3) {
      await circleClient.updateHandoffStatus(targetHid, STATUS_NAMES[h.status_code], normResult(h.result) || {});
      await writeDone();
    }
    stats.handoffs += 1;
  }
  for (const sec of snapshot.secrets) {
    const existing = await circleClient.getSecret(sec.name, { callerRole: 'owner', sidFallback: false });
    if (existing) {
      ensure(
        isDeepStrictEqual(normSecret(existing), normSecret(sec)),
        `graduation conflict on secret "${sec.name}"`,
        ProtocolError
      );
      stats.skipped += 1;
      continue;
    }
    onProgress?.(`copying secret ${sec.name}`);
    await circleClient.putSecret({ ...sec, rpcUrl: sec.rpc_url, archive: Boolean(sec.archived), expectedRev: 0 });
    await writeDone();
    stats.secrets += 1;
  }
  return { stats, cidMap };
}
export async function readCircleWorkspaceSnapshot(circleClient, expectedHandoffs) {
  const [status, memRes] = await Promise.all([circleClient.getStatus({ includeEncrypted: false }), circleClient.listMembers()]);
  const ownerAddr = circleClient.signer?.address || status?.address || '';
  const ownerMem = (memRes?.members || []).find(m => m.addr === ownerAddr);
  const meta = status?.info && !status.info.locked ? status.info : {};
  const profile = ownerMem?.profile && !ownerMem.profile.locked ? ownerMem.profile : {};
  const contexts = (await circleClient._collectContexts({ includeArchived: true, strict: true })).items;
  const hc = status?.meta?.handoff_count;
  if (typeof hc === 'number')
    ensure(hc === expectedHandoffs, `unexpected handoff count (${hc} != ${expectedHandoffs})`, ProtocolError);
  const [handoffs, secrets] = [[], []];
  for (let hid = 1; hid <= expectedHandoffs; hid++) {
    const h = await circleClient.getHandoff(hid, true, true);
    handoffs.push((ensure(h, `missing graduated handoff #${hid}`, ProtocolError), h));
  }
  for (const head of (await circleClient._collectSecrets({ includeArchived: true, strict: true })).items) {
    const full = await circleClient.getSecret(head.sid, { callerRole: 'owner' });
    secrets.push((ensure(full, `missing graduated secret #${head.sid}`, ProtocolError), full));
  }
  return { meta, profile, contexts, handoffs, secrets };
}
export async function estimateCopyFeesRaw(rpc, baseCallRaw, txPlan = []) {
  if (!txPlan.length) return 0n;
  const [ceilDiv, maxBig] = [(n, d) => (n + d - 1n) / d, (a, b) => (a > b ? a : b)];
  const isOpening = (await rpc.runtimeVersion())?.tx_signing?.mode === 'opening';
  let [baseWant, perRaw, cap, limit] = [BigInt(baseCallRaw || 10000), 1000n, 0n, 0n];
  if (isOpening) {
    const reply = await rpc.call('octra_recommendedFee', ['circle_call']);
    const q = reply?.result;
    if (reply?.error || !q || typeof q !== 'object')
      throw new RpcError(`octra_recommendedFee(circle_call) failed: ${JSON.stringify(reply?.error || reply)}`);
    const minimum = BigInt(q.minimum || 0);
    baseWant = maxBig(BigInt(q.recommended || minimum), minimum);
    [perRaw, cap, limit] = [BigInt(q.work_per_raw || 1000), BigInt(q.work_cap || 0), BigInt(q.limit || 0)];
  }
  let [total, kvEntries, kvBytes] = [0n, 16, 8192];
  for (const tx of txPlan) {
    const work = estimateCircleCallWork(tx.method, { kv_entries: kvEntries, kv_bytes: kvBytes }, tx.payloadBytes);
    let fee = !isOpening
      ? maxBig(baseWant, ceilDiv(work, 1000n))
      : maxBig(baseWant, perRaw > 0n ? ceilDiv(cap > 0n && work > cap ? cap : work, perRaw) : 2000n);
    if (isOpening && limit > 0n && fee > limit) fee = limit;
    total += BigInt(checkFee('circle_call', fee.toString()));
    kvEntries += tx.entryDelta || 2;
    kvBytes += tx.kvDelta || 0;
  }
  return total;
}
