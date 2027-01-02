import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { ensure, normalizeWallet, pkcs8FromRawEd25519, sha256Hex } from './crypto-kdf.js';
import { errorMessage, RpcError, ValidationError } from './errors.js';
import {
  checkFee,
  checkSigningNetwork,
  deployPayloadJson,
  deriveCircleId,
  estimateCircleCallWork,
  formatTimestamp,
  normalizePrivacyClass,
  octraTxHash,
  parseWasmUpgradePayload,
  txSigningPayload
} from './rpc-tx.js';
export {
  checkFee,
  checkSigningNetwork,
  deployPayloadJson,
  deriveCircleId,
  estimateCircleCallWork,
  formatTimestamp,
  normalizePrivacyClass,
  octraTxHash,
  parseWasmUpgradePayload,
  txSigningPayload
};
const MAX_FINALITY_POLLS = 110;
let signerFileAdapter = null;
export function registerSignerFileAdapter(adapter) {
  signerFileAdapter = adapter;
}
export function requireRpcResult(reply, label) {
  if (!reply?.error && reply?.result) return reply.result;
  throw new RpcError(`${label} failed: ${JSON.stringify(reply?.error || reply)}`);
}
const PRECONNECT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);
function isDefinitePreConnectError(err) {
  if (err instanceof ValidationError) return true;
  if (err?._noIpFailover || err?.uncertain || err?.state === 'unknown') return false;
  return PRECONNECT_CODES.has(err?.cause?.code || err?.code || '');
}
export class Signer {
  constructor(rpc, wallet) {
    const { address, public_key: pubB64, private_key: privB64 } = normalizeWallet(wallet);
    Object.assign(this, { rpc, address, pubB64, privB64, key: pkcs8FromRawEd25519(privB64) });
    Object.assign(this, { _submitBusy: false, _submitQueues: { high: [], low: [] }, _lastSubmittedNonce: 0 });
  }
  static fromFile(rpc, filePath, account = null) {
    ensure(signerFileAdapter?.readWalletFile, 'Signer.fromFile requires Node file support from lib/rpc.js');
    const [useRpc, usePath] = typeof rpc === 'string' && filePath === undefined ? [null, rpc] : [rpc, filePath];
    return new Signer(useRpc, signerFileAdapter.readWalletFile(usePath, account));
  }
  static fromWalletData(rpc, raw, account = null) {
    ensure(raw && typeof raw === 'object', 'wallet data must be an object');
    const key = String(account ?? '');
    if (!key) return new Signer(rpc, raw);
    ensure(!['__proto__', 'constructor', 'prototype'].includes(key), `invalid account name: ${key}`);
    ensure(Object.hasOwn(raw, key), `account "${key}" not found in wallet file`);
    return new Signer(rpc, raw[key]);
  }
  signCircleAuth(op, circleId, subject = '') {
    const fields = [op, circleId, this.address, subject].map(f => `|${Buffer.byteLength(f, 'utf8')}:${f}`);
    const msg = Buffer.from(`octra_circle_auth_v2${fields.join('')}`, 'utf8');
    return crypto.sign(null, msg, this.key).toString('base64');
  }
  async viewAuthRaw(circleId, method, params = []) {
    const sig = this.signCircleAuth('octra_circle_view', circleId, `${method}|${sha256Hex(JSON.stringify(params))}|0`);
    const args = [circleId, method, params, this.address, this.pubB64, sig, false];
    return this.rpc.call('octra_circleViewAuth', args);
  }
  async infoAuthRaw(circleId) {
    const sig = this.signCircleAuth('octra_circle_info', circleId, '');
    return this.rpc.call('octra_circleInfoAuth', [circleId, this.address, this.pubB64, sig]);
  }
  async balance() {
    return requireRpcResult(await this.rpc.call('octra_balance', [this.address]), 'octra_balance');
  }
  async nextNonce() {
    const { nonce, pending_nonce: pending } = await this.balance();
    const known = [nonce, pending].map(v => Number(v ?? 0));
    ensure(
      known.every(v => Number.isSafeInteger(v) && v >= 0),
      'octra_balance returned an invalid account nonce',
      RpcError
    );
    return Math.max(...known) + 1;
  }
  async _freshNonce() {
    return Math.max(await this.nextNonce(), this._lastSubmittedNonce + 1);
  }
  async _withSubmitLock(priority, run) {
    if (this._submitBusy) await new Promise(resolve => this._submitQueues[priority === 'low' ? 'low' : 'high'].push(resolve));
    this._submitBusy = true;
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      const next = this._submitQueues.high.shift() || this._submitQueues.low.shift();
      if (next) next();
      else this._submitBusy = false;
    };
    try {
      return await run(release);
    } finally {
      release();
    }
  }
  async _callContext(circleId, method, message) {
    const meta = method && method !== 'init' ? await this.rpc.cachedMeta(circleId, this, { allowMissing: true }) : null;
    return { method, meta, payloadBytes: Buffer.byteLength(String(message || ''), 'utf8') };
  }
  _submitFailure(reply, sent = {}) {
    const { error } = reply;
    const code = Number(error.code);
    if (code === 102) this._lastSubmittedNonce = 0;
    const duplicate = code === 106 || /nonce|duplicate|already/i.test(`${error.message || ''} ${error.data || ''}`);
    const uncertain =
      code === 106 ||
      Boolean(reply._retried_http_error) ||
      (reply._retried_relay && (code === 102 || code === -32000 || duplicate));
    if (!uncertain) return { ok: false, stage: 'submit', state: 'failed', error };
    const message = `${error.message || 'submit status uncertain after relay retry'} (check balance or history before resending)`;
    return { ok: false, stage: 'submit', state: 'unknown', ...sent, error: { ...error, message } };
  }
  async _broadcast({ to, amount, op, data, msg, nonce, fee, runtime, onSubmitted, opts }) {
    const useNonce = Number(nonce ?? (await this._freshNonce()));
    const now = Date.now();
    const timestamp = (now % 1000 === 0 ? now + 1 : now) / 1000;
    const tx = { from: this.address, to_: to, amount: String(amount), nonce: useNonce, ou: fee, timestamp, op_type: op };
    if (data) tx.encrypted_data = data;
    if (msg) tx.message = msg;
    await opts?.beforeSubmit?.({ ou: fee });
    const signature = crypto.sign(null, txSigningPayload(tx, runtime), this.key).toString('base64');
    const signedTx = { ...tx, signature, public_key: this.pubB64 };
    const localTxHash = octraTxHash(signedTx);
    const baseSent = { tx_hash: localTxHash, nonce: useNonce, ou: fee, op_type: op };
    const preHook = opts?.onBeforeBroadcast || this.onBeforeBroadcast;
    const method = data && op === 'circle_call' ? { method: data } : {};
    await preHook?.({ ...baseSent, to, ...method, ...(opts?.circleId && { circle_id: opts.circleId }) });
    const notifyUncertain = async () => {
      try {
        await onSubmitted?.({ ...baseSent, to, uncertain: true });
        return '';
      } catch (cbErr) {
        return errorMessage(cbErr);
      }
    };
    const uncertainOutcome = async (message, extra = {}) => {
      const journalErr = await notifyUncertain();
      const j = journalErr ? { journal_error: journalErr } : {};
      return { ok: false, stage: 'submit', state: 'unknown', ...baseSent, ...j, ...extra, error: { code: -32000, message } };
    };
    let reply;
    try {
      reply = await this.rpc.call('octra_submit', [signedTx]);
    } catch (err) {
      if (isDefinitePreConnectError(err)) throw err;
      return uncertainOutcome(`${errorMessage(err)} (submission status uncertain, check balance or history before resending)`);
    }
    if (reply.error) {
      const failed = this._submitFailure(reply, baseSent);
      if (failed.state === 'unknown') {
        const journalErr = await notifyUncertain();
        if (journalErr) failed.journal_error = journalErr;
      }
      return failed;
    }
    const rawResult = reply.result;
    const rawHash = typeof rawResult === 'string' ? rawResult.trim() : String(rawResult?.tx_hash || rawResult?.hash || '').trim();
    const matched = /^[0-9a-f]{64}$/i.test(rawHash) && rawHash.toLowerCase() === localTxHash;
    if (!matched) {
      const why = rawHash ? 'submit reply tx_hash did not match signed transaction' : 'submit reply omitted tx_hash';
      return uncertainOutcome(`${why} (submission status uncertain, check balance or history before resending)`, {
        result: rawResult
      });
    }
    this._lastSubmittedNonce = Math.max(this._lastSubmittedNonce, useNonce);
    const sent = { tx_hash: localTxHash, nonce: useNonce, ou: fee, op_type: op };
    try {
      await onSubmitted?.({ ...sent, to });
      return sent;
    } catch (err) {
      const reason = errorMessage(err);
      if (!opts?.strictJournal) return { ...sent, journal_error: reason };
      const error = { message: 'journal persistence failed after submit: ' + reason };
      return { ok: false, stage: 'journal', state: 'unknown', ...sent, journal_error: reason, error };
    }
  }
  async _awaitFinality(sent) {
    const isCall = sent.op_type === 'circle_call';
    const deadline = Date.now() + (Number(this.rpc._finalityTimeoutMs) || 120000);
    let pollError = '';
    const poll = async method => {
      const rem = deadline - Date.now();
      if (rem <= 0) return null;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(new RpcError('finality poll timed out')), Math.min(8000, rem));
      try {
        const reply = await this.rpc.call(method, [sent.tx_hash], 1, ctrl.signal);
        return reply?.error ? ((pollError = reply.error.message || JSON.stringify(reply.error)), null) : reply?.result;
      } catch (err) {
        return ((pollError = errorMessage(err)), null);
      } finally {
        clearTimeout(timer);
      }
    };
    let [last, receipt] = [{}, null];
    const settled = () =>
      last.status && !['pending', 'not_found'].includes(last.status) && !(isCall && last.status === 'confirmed');
    for (let i = 0; i < MAX_FINALITY_POLLS && !receipt && !settled() && Date.now() < deadline; i++) {
      if (i > 0) {
        const baseWait = i < 3 ? 250 : i < 9 ? 500 : 1000;
        const rem = deadline - Date.now();
        if (rem <= 0) break;
        const wait = rem > baseWait ? baseWait : Math.min(baseWait, Math.max(10, Math.floor(rem / 2)));
        await sleep(wait);
        if (Date.now() >= deadline) break;
      }
      const [txResult, receiptResult] = await Promise.all([poll('octra_transaction'), isCall ? poll('contract_receipt') : null]);
      if (txResult?.status || typeof receiptResult?.success === 'boolean') pollError = '';
      last = txResult || {};
      if (typeof receiptResult?.success === 'boolean') receipt = receiptResult;
    }
    if (receipt && (!last.status || last.status === 'pending'))
      last = { status: receipt.success ? 'confirmed' : 'rejected', epoch: receipt.epoch };
    const base = { ...sent, status: last.status || 'pending', epoch: last.epoch, tx_error: last.error };
    if (!receipt && !settled()) {
      const open = { ...base, ok: false, ...(pollError && { poll_error: pollError }) };
      if (!isCall) return { ...open, state: 'pending' };
      return { ...open, state: 'unknown', receipt_error: 'execution receipt unavailable' };
    }
    const ok = receipt ? receipt.success : last.status === 'confirmed';
    const outcome = { ...base, ok, state: ok ? 'confirmed' : 'failed' };
    if (!receipt) return outcome;
    const events = Array.isArray(receipt.events) ? receipt.events : [];
    const rec = { receipt_success: ok, receipt_return: receipt.return_value, receipt_events: events };
    return { ...outcome, ...rec, receipt_effort: receipt.effort, receipt_error: receipt.error };
  }
  async submit(to, amount, ou, op = 'standard', data, msg, nonce, explicitOu, callCtx, onSubmitted, opts) {
    const [started, needsContext] = [Date.now(), op === 'circle_call' && !explicitOu && !callCtx];
    const [runtime, ctx] = await Promise.all([
      this.rpc.runtimeVersion(),
      needsContext ? this._callContext(to, data, msg) : callCtx
    ]);
    checkSigningNetwork(runtime, this.rpc.network, opts?.expectedNetwork);
    const fee = checkFee(op, explicitOu ? ou : await this.rpc.resolveFee(op, ou, ctx));
    const send = () => this._broadcast({ to, amount, op, data, msg, nonce, fee, runtime, onSubmitted, opts });
    const heldLock = opts?.releaseLock;
    const sent = heldLock ? await send().finally(heldLock) : await this._withSubmitLock(opts?.priority, send);
    const out = sent.stage ? sent : await this._awaitFinality(sent);
    const metaError = needsContext && !out.ok ? this.rpc.metaErrors?.get(to) : '';
    if (metaError) out.fee_note = `fee was estimated without the workspace size: ${metaError}`;
    return { ...out, elapsed_ms: Date.now() - started };
  }
  async transferOct(to, amountRaw, onSubmitted = null, opts = null) {
    return this.submit(to, String(amountRaw), 1000, 'standard', null, null, null, false, null, onSubmitted, opts);
  }
  async circleCall(circleId, method, params = [], ou = 10000, explicitOu = false, onSubmitted, opts) {
    const msg = JSON.stringify(params);
    const args = [circleId, '0', ou, 'circle_call', method, msg, null, explicitOu, null, onSubmitted, opts];
    const res = await this.submit(...args);
    if (res.ok) this.rpc.invalidateMeta(circleId);
    return res;
  }
  _wasmPayload(wasmInput) {
    const useFile = typeof wasmInput === 'string' && signerFileAdapter?.readWasmUpgradePayload;
    return parseWasmUpgradePayload(useFile ? signerFileAdapter.readWasmUpgradePayload(wasmInput) : wasmInput);
  }
  async deployWasmCircle(wasmInput, opts = {}) {
    const { privacyClass = 'scoped', onSubmitted = null, onBeforeBroadcast = null, strictJournal = false } = opts;
    const [{ codeB64, fallbackOu }, cls] = [this._wasmPayload(wasmInput), normalizePrivacyClass(privacyClass)];
    const body = deployPayloadJson(codeB64, { privacyClass: cls });
    return this._withSubmitLock('high', async releaseLock => {
      const nonce = await this._freshNonce();
      const identity = { circle_id: deriveCircleId(this.address, nonce, body), privacy_class: cls };
      const notify = onSubmitted && (i => onSubmitted({ ...i, ...identity }));
      const pre = onBeforeBroadcast || this.onBeforeBroadcast;
      const before = pre && (i => pre({ ...i, ...identity }));
      const req = [identity.circle_id, '0', fallbackOu, 'deploy_circle', null, body, nonce, false, null];
      const submitOpts = { releaseLock, strictJournal, onBeforeBroadcast: before, circleId: identity.circle_id };
      const res = await this.submit(...req, notify, submitOpts);
      if (res.ok && cls !== 'public') this.rpc._authCircles.add(identity.circle_id);
      return { ...res, ...identity };
    });
  }
  async upgradeProgram(circleId, wasmInput) {
    const { codeB64, fallbackOu } = this._wasmPayload(wasmInput);
    return this.submit(circleId, '0', fallbackOu, 'circle_program_update', null, JSON.stringify({ code_b64: codeB64 }));
  }
}
