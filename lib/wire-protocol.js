import { isDeepStrictEqual } from 'node:util';
import { ensure } from './crypto-kdf.js';
import { parseJson, ProtocolError, toWireError, ValidationError } from './errors.js';
export const SESSION_PROTOCOL = 4;
export const LEGACY_LOCK_PROTOCOL = 2;
export const LEGACY_V3_PROTOCOL = 3;
export const MAX_FRAME_BYTES = 36 * 1024 * 1024;
const [MAX_TEXT, MAX_LARGE_TEXT, MAX_SIGN_TEXT] = [512 * 1024, 3 * 1024 * 1024, 16 * 1024];
const REQUEST_KEYS = ['v', 'req_id', 'op', 'session_id', 'owner_token', 'params', 'progress'];
const PROGRESS_STAGES = ['context', 'chunk', 'handoff'];
const isPlainObject = v => Boolean(v) && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype;
const isText = (v, max = MAX_TEXT) => typeof v === 'string' && v.length <= max;
const isCount = v => Number.isSafeInteger(v) && v >= 1 && v <= 128;
const shown = v => (typeof v === 'string' || typeof v === 'number' ? JSON.stringify(v) : typeof v);
const TYPES = {
  str: isText,
  largeStr: v => isText(v, MAX_LARGE_TEXT),
  signStr: v => isText(v, MAX_SIGN_TEXT) && v.length > 0,
  nonEmptyStr: v => isText(v) && v.trim().length > 0,
  shortStr: v => isText(v, 256),
  nullableStr: v => v === null || isText(v),
  bool: v => typeof v === 'boolean',
  posInt: v => Number.isSafeInteger(v) && v > 0,
  nonNegInt: v => Number.isSafeInteger(v) && v >= 0,
  nullableInt: v => v === null || Number.isSafeInteger(v),
  nullableNum: v => v === null || Number.isFinite(v),
  arr: v => Array.isArray(v) && v.length <= 4096,
  tokenArr: v => Array.isArray(v) && v.length <= 64 && v.every(item => isText(item, 256)),
  rpcParams: v => Array.isArray(v) && v.length <= 256 && Buffer.byteLength(JSON.stringify(v), 'utf8') <= 65536,
  obj: isPlainObject,
  nullableObj: v => v === null || isPlainObject(v),
  strOrArr: v => isText(v) || (Array.isArray(v) && v.length <= 512 && v.every(item => isText(item))),
  strOrNum: v => isText(v, 128) || Number.isFinite(v)
};
const camelCase = name => name.replace(/_([a-z0-9])/g, (match, letter) => letter.toUpperCase());
const bothCases = fields => `${fields} ${camelCase(fields)}`;
function op({ auth, allowProgress = false, forbidden = [] }, ...fields) {
  const params = {};
  for (const field of ['callerScope:shortStr', ...fields].join(' ').split(' ')) {
    const [, key, type, mark] = /^(\w+):(\w+)(!?)$/.exec(field) || [];
    if (!Object.hasOwn(TYPES, type)) throw new ProtocolError(`unknown schema type in "${field}"`);
    params[key] = { type, required: mark === '!', check: TYPES[type] };
  }
  const aliases = Object.keys(params)
    .map(key => [key, camelCase(key)])
    .filter(([key, alias]) => alias !== key && Object.hasOwn(params, alias));
  return Object.freeze({ auth, allowProgress, forbidden, params: Object.freeze(params), aliases });
}
const shared = (...fields) => op({ auth: 'shared' }, ...fields);
const owner = (...fields) => op({ auth: 'owner' }, ...fields);
const NAMED_WALLET = 'name:nonEmptyStr! chain:nonEmptyStr! description:str rpcUrl:str tags:strOrArr overwrite:bool';
export const OP_SCHEMAS = Object.freeze({
  ping: op({ auth: 'public' }, 'passive:bool'),
  lock: owner(),
  status: shared(),
  balance: shared(),
  circle_info: owner('circleId:nonEmptyStr!'),
  circle_view: owner('circleId:nonEmptyStr! method:nonEmptyStr! params:arr'),
  workspace_record: op(
    { auth: 'owner', allowProgress: true },
    'action:nonEmptyStr! address:str hash:str id:strOrNum source:largeStr max_writes:posInt options:obj'
  ),
  ctx_list: shared('page:posInt limit:posInt includeArchived:bool strict:bool'),
  ctx_get: shared('slot:nonEmptyStr!'),
  ctx_raw: owner('slot:nonEmptyStr!'),
  ctx_put: shared(
    'slot:nonEmptyStr! title:str body:largeStr summary:str tags:strOrArr agent:shortStr expectedRev:nullableInt pin:bool archive:bool returnPending:bool'
  ),
  cron_record_run: owner('job:obj! status:shortStr agent:shortStr'),
  handoff_list: shared('status:shortStr toAgent:shortStr page:posInt limit:posInt strict:bool'),
  handoff_get: shared('hid:posInt! includeNotes:bool'),
  handoff_create: shared(
    'title:nonEmptyStr! summary:str body:str fromAgent:shortStr toAgent:shortStr nextSteps:strOrArr refs:strOrArr',
    'ctxCid:nonNegInt priority:shortStr isPrivate:bool',
    bothCases('ctx_slot:nullableStr ctx_slots:strOrArr')
  ),
  handoff_claim: shared('hid:posInt! lease:posInt agent:shortStr note:str'),
  handoff_note: shared('hid:posInt! body:str! agent:shortStr refs:strOrArr'),
  handoff_status: shared('hid:posInt! status:nonEmptyStr! agent:shortStr summary:str body:str refs:strOrArr'),
  member_list: owner('page:posInt limit:posInt'),
  member_add: owner('addr:nonEmptyStr! role:nonNegInt encPubkey:str label:shortStr'),
  profile_update: owner('profile:obj!'),
  sync_keys: op({ auth: 'owner', forbidden: ['password'] }, 'epoch:posInt enc_key_b64:nonEmptyStr'),
  secret_list: shared('page:posInt limit:posInt includeArchived:bool kind:shortStr'),
  secret_get: shared('name:nonEmptyStr! callerRole:shortStr'),
  secret_put: shared(
    'name:nonEmptyStr! value:str! kind:shortStr policy:shortStr tags:strOrArr description:str env:nullableObj',
    'extra:nullableObj chain:str address:str rpcUrl:str expectedRev:nullableInt archive:bool'
  ),
  wallet_list: shared(),
  wallet_balance: shared('name:shortStr'),
  wallet_tokens: shared('name:shortStr tokens:tokenArr'),
  wallet_history: shared('name:shortStr limit:posInt'),
  encrypted_balance: owner(),
  stealth_scan: owner(bothCases('from_epoch:nonNegInt before_id:nonNegInt'), 'limit:posInt'),
  chat_clear: owner('agent:shortStr'),
  wallet_create: owner(NAMED_WALLET),
  wallet_import: owner(NAMED_WALLET, 'secretInput:nonEmptyStr!'),
  wallet_add_watch: owner(NAMED_WALLET, 'address:nonEmptyStr!'),
  chain_call: shared('chain:shortStr wallet:shortStr method:nonEmptyStr! params:rpcParams agent:bool', bothCases('rpc_url:str')),
  wallet_propose_tx: shared(
    'name:shortStr to:str amount:strOrNum data:str method:shortStr params:arr agent:shortStr reason:str',
    bothCases('tx_b64:str max_fee_gwei:nullableNum max_priority_gwei:nullableNum gas_limit:nullableInt')
  ),
  wallet_propose_sign: shared('name:shortStr message:signStr! agent:shortStr reason:str'),
  wallet_propose_privacy: shared(
    'op:nonEmptyStr! amount:strOrNum to:shortStr output_id:nonNegInt from_epoch:nonNegInt refresh:bool agent:shortStr reason:str'
  ),
  privacy_exec: owner('op:nonEmptyStr! amount:strOrNum to:shortStr output_id:nonNegInt from_epoch:nonNegInt refresh:bool'),
  compute_propose: shared(
    'method:str params:arr label:shortStr agent:shortStr reason:str',
    bothCases('circle_id:str method_name:str params_json:str expected_validator_set_hash:str'),
    bothCases('graph_root:str model_root:str program_root:str executor_root:str'),
    bothCases('unit_price:strOrNum fee_cap:strOrNum max_quote:strOrNum fuel_limit:strOrNum'),
    bothCases('guest_bytes:strOrNum memory_bytes:strOrNum max_output_bytes:strOrNum')
  ),
  compute_model_get: owner(),
  wallet_proposals: shared('status:shortStr passive:bool'),
  intent_run: shared('text:str intent:str agent:shortStr'),
  wallet_approve: owner('id:posInt!'),
  wallet_reject: owner('id:posInt! reason:str'),
  docs_query: shared('action:shortStr query:str page:str limit:posInt max_chars:posInt'),
  withdraw: owner('to:nonEmptyStr! amount:strOrNum! isRaw:bool')
});
const requireProtocol = (ok, message) => ensure(ok, message, ProtocolError);
const requireValid = (ok, message) => ensure(ok, message, ValidationError);
function requireShape(value, keys, label) {
  requireProtocol(isPlainObject(value), `${label} must be a JSON object`);
  for (const key of Object.keys(value)) requireProtocol(keys.includes(key), `unexpected ${label} key "${key}"`);
}
export const isValidReqId = v => (isText(v, 128) && v.length > 0) || TYPES.nonNegInt(v);
export function encodeFrame(payload) {
  const json = JSON.stringify(payload);
  const bytes = Buffer.byteLength(json, 'utf8');
  requireProtocol(bytes <= MAX_FRAME_BYTES, `wire frame exceeds ${MAX_FRAME_BYTES} byte limit (${bytes} bytes)`);
  return json + '\n';
}
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true });
export function decodeFrameLine(lineBuf) {
  const buf = Buffer.isBuffer(lineBuf) || lineBuf instanceof Uint8Array ? lineBuf : Buffer.from(String(lineBuf), 'utf8');
  requireProtocol(buf.length <= MAX_FRAME_BYTES, `wire frame exceeds ${MAX_FRAME_BYTES} byte limit`);
  let text;
  try {
    text = UTF8_STRICT.decode(buf);
  } catch (err) {
    throw new ProtocolError('malformed UTF-8 in wire frame', { cause: err });
  }
  const parsed = parseJson(text, 'malformed wire JSON frame');
  requireProtocol(isPlainObject(parsed), 'wire frame must be a JSON object');
  return parsed;
}
function fillAliases(name, aliases, params) {
  for (const [key, alias] of aliases) {
    if (!Object.hasOwn(params, alias)) continue;
    const agrees = !Object.hasOwn(params, key) || isDeepStrictEqual(params[key], params[alias]);
    requireValid(agrees, `conflicting values for "${name}.${key}" and "${name}.${alias}"`);
    params[key] = params[alias];
  }
}
export function validateOpParams(name, params) {
  const schema = Object.hasOwn(OP_SCHEMAS, name) ? OP_SCHEMAS[name] : null;
  requireProtocol(schema, `unknown session op: ${shown(name)}`);
  requireValid(isPlainObject(params), `params for "${name}" must be a plain object`);
  const clean = {};
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    requireValid(!schema.forbidden.includes(key), `forbidden field "${key}" on "${name}"`);
    requireValid(Object.hasOwn(schema.params, key), `unexpected parameter "${key}" for "${name}"`);
    requireValid(schema.params[key].check(value), `invalid value for "${name}.${key}"`);
    clean[key] = value;
  }
  for (const [k, { required }] of Object.entries(schema.params))
    requireValid(!required || Object.hasOwn(clean, k), `missing required parameter "${name}.${k}"`);
  fillAliases(name, schema.aliases, clean);
  return { schema, params: clean };
}
export function validateRequestEnvelope(raw) {
  requireShape(raw, REQUEST_KEYS, 'request envelope');
  const { v, req_id, session_id = null, owner_token, progress = false } = raw;
  requireProtocol(v === SESSION_PROTOCOL, `protocol version mismatch: expected ${SESSION_PROTOCOL}, got ${shown(v)}`);
  requireProtocol(isValidReqId(req_id), 'invalid request req_id');
  requireProtocol(typeof raw.op === 'string', `unknown session op: ${shown(raw.op)}`);
  requireValid(session_id === null || isText(session_id, 128), 'invalid session_id');
  requireValid(owner_token === undefined || (isText(owner_token, 512) && owner_token.length > 0), 'invalid owner_token');
  const { schema, params } = validateOpParams(raw.op, raw.params === undefined ? {} : raw.params);
  requireValid(typeof progress === 'boolean', 'progress must be boolean');
  requireValid(!progress || schema.allowProgress, `progress streaming not supported on "${raw.op}"`);
  return { v, req_id, op: raw.op, session_id, owner_token, progress, params, schema };
}
export function buildRequestEnvelope({ req_id, op: name, session_id = null, owner_token, params = {}, progress = false }) {
  const env = { v: SESSION_PROTOCOL, req_id, op: name, session_id, params };
  if (owner_token !== undefined) env.owner_token = owner_token;
  if (progress) env.progress = true;
  validateRequestEnvelope(env);
  return env;
}
export function buildLegacyPingEnvelope(reqId) {
  requireValid(isValidReqId(reqId), 'invalid req_id');
  return { id: reqId, v: LEGACY_LOCK_PROTOCOL, op: 'ping', params: { passive: true } };
}
export function buildLegacyLockEnvelope(reqId, auth = null) {
  requireValid(isValidReqId(reqId), 'invalid req_id');
  const params = {};
  if (auth && typeof auth === 'object') {
    if (auth.session_id !== undefined && auth.session_id !== null) {
      requireValid(isText(auth.session_id, 128), 'invalid session_id');
      params.session_id = auth.session_id;
    }
    if (auth.owner_token !== undefined && auth.owner_token !== null && auth.owner_token !== '') {
      requireValid(isText(auth.owner_token, 512), 'invalid owner_token');
      params.owner_token = auth.owner_token;
    }
  }
  return { id: reqId, v: LEGACY_LOCK_PROTOCOL, op: 'lock', params };
}
export function buildLegacyV3PingEnvelope(reqId) {
  requireValid(isValidReqId(reqId), 'invalid req_id');
  return { v: LEGACY_V3_PROTOCOL, req_id: reqId, op: 'ping', session_id: null, params: { passive: true } };
}
export function buildLegacyV3LockEnvelope(reqId, auth = null) {
  requireValid(isValidReqId(reqId), 'invalid req_id');
  const env = { v: LEGACY_V3_PROTOCOL, req_id: reqId, op: 'lock', session_id: null, params: {} };
  if (auth && typeof auth === 'object') {
    if (auth.session_id !== undefined && auth.session_id !== null) {
      requireValid(isText(auth.session_id, 128), 'invalid session_id');
      env.session_id = auth.session_id;
    }
    if (auth.owner_token !== undefined && auth.owner_token !== null && auth.owner_token !== '') {
      requireValid(isText(auth.owner_token, 512), 'invalid owner_token');
      env.owner_token = auth.owner_token;
    }
  }
  return env;
}
export const isLegacyV3Response = (raw, expectedReqId) =>
  isPlainObject(raw) && raw.v === LEGACY_V3_PROTOCOL && raw.req_id === expectedReqId;
export const isLegacyLockResponse = (raw, expectedReqId) =>
  isPlainObject(raw) && (raw.id === expectedReqId || raw.req_id === expectedReqId) && raw.ok === true;
export const buildOkResponse = (reqId, result) => ({ v: SESSION_PROTOCOL, req_id: reqId, ok: true, result });
export const buildErrorResponse = (reqId, err) => ({ v: SESSION_PROTOCOL, req_id: reqId, ok: false, error: toWireError(err) });
export const buildProgressFrame = (reqId, progress) => ({ v: SESSION_PROTOCOL, req_id: reqId, progress });
export function validateResponseEnvelope(raw, expectedReqId, { allowProgress = false } = {}) {
  requireProtocol(isPlainObject(raw), 'response envelope must be a JSON object');
  const mismatch = `daemon protocol mismatch: expected ${SESSION_PROTOCOL}, got ${shown(raw.v)}. restart octra unlock`;
  requireProtocol(raw.v === SESSION_PROTOCOL, mismatch);
  requireProtocol(raw.req_id === expectedReqId, 'mismatched response req_id');
  if (Object.hasOwn(raw, 'progress')) {
    const { progress } = raw;
    requireProtocol(allowProgress, 'unexpected progress frame');
    requireShape(raw, ['v', 'req_id', 'progress'], 'progress envelope');
    requireShape(progress, ['confirmed', 'stage', 'part', 'total'], 'progress payload');
    const counted = [progress.confirmed, progress.part, progress.total].every(isCount) && progress.part <= progress.total;
    requireProtocol(counted && PROGRESS_STAGES.includes(progress.stage), 'invalid progress counters');
    return { kind: 'progress', progress };
  }
  requireProtocol(typeof raw.ok === 'boolean', 'response envelope missing boolean ok field');
  if (raw.ok) {
    requireShape(raw, ['v', 'req_id', 'ok', 'result'], 'ok response');
    return { kind: 'ok', result: raw.result };
  }
  requireShape(raw, ['v', 'req_id', 'ok', 'error'], 'error response');
  requireShape(raw.error, ['code', 'message', 'tx_hash', 'state'], 'error object');
  const { code, message, tx_hash, state } = raw.error;
  const validMeta = (tx_hash === undefined || isText(tx_hash, 128)) && (state === undefined || isText(state, 32));
  requireProtocol(typeof code === 'string' && typeof message === 'string' && validMeta, 'malformed error response object');
  return { kind: 'error', error: { code, message, ...(tx_hash && { tx_hash }), ...(state && { state }) } };
}
export class FrameLineReader {
  constructor(maxBytes = MAX_FRAME_BYTES, onBufferDelta = null) {
    Object.assign(this, { maxBytes, _onBufferDelta: onBufferDelta, _chunks: [], _small: [], _bufferedBytes: 0 });
  }
  _adjust(delta) {
    if (delta && this._onBufferDelta) this._onBufferDelta(delta);
  }
  reset() {
    const [chunks, small, prev] = [this._chunks, this._small, this._bufferedBytes];
    [this._chunks, this._small, this._bufferedBytes] = [[], [], 0];
    this._adjust(-prev);
    return { chunks: small.length ? [...chunks, ...small] : chunks, bytes: prev };
  }
  _hold(part) {
    if (!part.length) return;
    if (this._bufferedBytes + part.length > this.maxBytes) {
      this.reset();
      throw new ProtocolError(`wire frame exceeds ${this.maxBytes} byte limit`);
    }
    this._bufferedBytes += part.length;
    this._adjust(part.length);
    const flush = () => (this._chunks.push(Buffer.concat(this._small)), (this._small = []));
    if (part.length >= 65536) {
      if (this._small.length) flush();
      this._chunks.push(part);
    } else if (this._small.push(part) >= 64) flush();
  }
  push(chunk, maxLines = Infinity) {
    const [buf, lines] = [Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'), []];
    let offset = 0;
    for (let end = buf.indexOf(0x0a); end !== -1; end = buf.indexOf(0x0a, offset)) {
      if (lines.length >= maxLines) return (this.reset(), requireProtocol(false, 'too many pipelined requests'));
      if (end > offset) this._hold(buf.subarray(offset, end));
      const { chunks: held, bytes } = this.reset();
      if (held.length) {
        const line = held.length > 1 ? Buffer.concat(held, bytes) : held[0];
        if (line.length) lines.push(line);
      }
      offset = end + 1;
    }
    if (offset < buf.length) this._hold(buf.subarray(offset));
    return lines;
  }
}
