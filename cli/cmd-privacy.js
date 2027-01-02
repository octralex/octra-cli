import { CIRCLE_RE } from '../lib/crypto-kdf.js';
import { AuthError, errorMessage, ValidationError } from '../lib/errors.js';
import { formatOctRaw } from '../lib/networks.js';
import { pvacRequirementMessage, scanAllStealthOutputs } from '../lib/octra-privacy.js';
import { withSpinner } from '../lib/portal.js';
import { shutdownPvacWorkers } from '../lib/pvac-wasm.js';
import { Rpc } from '../lib/rpc-core.js';
import { invalid } from '../lib/ui-helpers.js';
import { isPrimaryWalletAlias, normalizeChain } from '../lib/wallets.js';
import * as cli from './parse.js';
export function privacySpin(opts, label, fn) {
  cli.prompts?.spinner?.stop();
  return withSpinner(label, {}, fn, !opts.json && !opts.raw && Boolean(process.stderr.isTTY));
}
async function resolveReviewRecipient(rawTarget, st, callOp) {
  const raw = String(rawTarget || '').trim();
  if (!raw || CIRCLE_RE.test(raw)) return { to: raw, recipient_resolved: '' };
  if (isPrimaryWalletAlias(raw) && st.address)
    return { to: st.address, recipient_resolved: `${raw} -> ${st.address} (wallet:octra)` };
  const list = await callOp('wallet_list').catch(err => ({ error: errorMessage(err) }));
  const hit = (list?.wallets || []).find(
    w => !w.locked && w.name?.toLowerCase() === raw.toLowerCase() && normalizeChain(w.chain).family === 'octra'
  );
  if (hit?.address) return { to: hit.address, recipient_resolved: `${raw} -> ${hit.address} (wallet:${hit.name})` };
  if (st.workspace_mode === 'local' && st.handle && raw.toLowerCase() === String(st.handle).toLowerCase() && st.address)
    return { to: st.address, recipient_resolved: `${raw} -> ${st.address} (member:${st.handle})` };
  if (st.circle_id) {
    const rec = await callOp('circle_view', { circleId: st.circle_id, method: 'get_vault', params: [raw] }).catch(err => ({
      error: errorMessage(err)
    }));
    if (rec?.exists && CIRCLE_RE.test(rec.addr || ''))
      return { to: rec.addr, recipient_resolved: `${raw} -> ${rec.addr} (member:${rec.handle || raw})` };
  }
  throw new ValidationError(`could not resolve octra recipient "${raw}" (provide a valid oct... address, wallet, or handle)`);
}
export async function runOwnerPrivacyExec({ req, opts, callOp, session, review = cli.review }) {
  let execReq = req;
  if (!opts.yes) {
    const [st, enc] = await Promise.all([callOp('status'), callOp('encrypted_balance')]);
    const feeTask = st.rpc_url
      ? new Rpc(st.rpc_url, st.network || '')
          .resolveFee(req.op, req.op === 'claim' ? 3000 : 5000)
          .catch(err => ({ error: errorMessage(err) }))
      : Promise.resolve(null);
    const toTask =
      req.op === 'stealth' && req.to
        ? resolveReviewRecipient(req.to, st, callOp)
        : Promise.resolve({ to: '', recipient_resolved: '' });
    const [feeQuote, resolved] = await Promise.all([feeTask, toTask]);
    const estimated_fee = typeof feeQuote === 'string' ? `~${formatOctRaw(feeQuote)} OCT (${feeQuote} OU)` : 'unavailable';
    const encVal = enc.encrypted_balance ?? null;
    const keySt = !enc.ok ? 'unavailable' : enc.has_pvac_pubkey ? 'registered' : 'will register automatically (key_switch)';
    const bals = {
      public_balance: st.balance ? st.balance + ' OCT' : 'unavailable',
      encrypted_balance: encVal !== null ? encVal + ' OCT' : enc.status
    };
    const toFields = {
      ...(resolved.to && { to: resolved.to }),
      ...(resolved.recipient_resolved && { recipient_resolved: resolved.recipient_resolved })
    };
    const prepared = { ...req, ...toFields, family: 'octra', from: st.address, estimated_fee, ...bals, pvac_key_status: keySt };
    await review({ kind: 'privacy', wallet: 'octra', chain: st.network || 'octra', address: st.address, prepared });
    if (resolved.to) execReq = { ...req, to: resolved.to };
  }
  return privacySpin(opts, 'running PVAC ' + execReq.op, () => session('privacy_exec', execReq, null, 300000));
}
export async function privateBalance(ctx) {
  const { cmd, pos, callOp, session, opts, activeSock, propose, unlockDirect, isAgentSubprocess, client: liveClient } = ctx;
  const fromEpoch = Number(opts['from-epoch'] || 0);
  if (cmd === 'claim' && (opts.scan || (!opts.yes && !opts.propose && !opts.id && !pos[1] && !process.stdin.isTTY))) {
    const scan = ({ fromEpoch: fe, beforeId, limit }) =>
      callOp('stealth_scan', { from_epoch: fe, before_id: beforeId, limit }, c =>
        c.scanStealthOutputs({ fromEpoch: fe, beforeId, limit })
      );
    const res = await scanAllStealthOutputs(scan, { fromEpoch, limit: Number(opts.limit || 100) });
    const tail = res.has_more ? ' (scan incomplete, more outputs remain)' : '';
    const note = res.claimable.length
      ? `found ${res.claimable.length} claimable stealth output(s). run "octra claim --yes" to claim natively` + tail
      : res.has_more
        ? 'scan incomplete, more outputs remain (pass --from-epoch or re-run)'
        : 'no unclaimed stealth outputs found';
    return { ...res, note };
  }
  const rest = pos.slice(1);
  const amount = opts.amount || rest.find(s => /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(s)) || '';
  const to = opts.to || (cmd === 'stealth' ? rest.find(s => s !== amount) || '' : '');
  const rawId = cmd === 'claim' ? (opts.id !== undefined ? String(opts.id) : rest[0] || '').replace(/^#/, '') : '';
  const outputId = rawId ? cli.parsePosIntOpt(rawId, 'output ID') : 0;
  if (cmd !== 'claim' && !amount && !opts.refresh) {
    const [enc, st] = [await callOp('encrypted_balance'), await callOp('status')];
    return { op: cmd, address: st.address, public_balance: st.balance, ...enc, note: pvacRequirementMessage(cmd) };
  }
  const req = {
    op: opts.refresh ? 'key_switch' : cmd,
    ...(amount && { amount }),
    ...(to && { to }),
    ...(outputId && { output_id: outputId }),
    ...(fromEpoch && { from_epoch: fromEpoch }),
    ...(opts.refresh && { refresh: true })
  };
  if (activeSock) {
    if (opts.propose || isAgentSubprocess) return propose('wallet_propose_privacy', req);
    return runOwnerPrivacyExec({ req, opts, callOp, session });
  }
  if (opts.propose) invalid('run octra unlock before queuing a request', AuthError);
  const client = await unlockDirect();
  try {
    const prepared = await client.preparePrivacyAction({ ...req, outputId, fromEpoch });
    if (!opts.yes) await cli.review({ kind: 'privacy', ...prepared });
    const run = spin => client.executePrivacyAction(prepared.prepared, { onStatus: m => m && spin?.update(m) });
    return await privacySpin(opts, 'running PVAC ' + prepared.prepared.op, run);
  } finally {
    if (!liveClient) await shutdownPvacWorkers();
  }
}
