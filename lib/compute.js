import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { boundInput, checkComputeFee, checkComputeLimits, computeDomainHash, encode, encodeFields } from './compute-quorum.js';
import { exactFields, extendDigest, HASH32_RE, INT64_MAX, INTENT_LAYOUT, isRecord, LIMIT_FIELDS } from './compute-quorum.js';
import { mapKeys, parse, PRICE_FIELDS, resourceComputeRequestHash, ROOT_FIELDS, verify } from './compute-quorum.js';
import { verifyCertificateVotes, verifyRequestBinding, verifyValidatorSetProof, weightFloor } from './compute-quorum.js';
import { CIRCLE_RE, deriveAddressFromPub, ensure } from './crypto-kdf.js';
import { errorMessage, OctraError, parseJson, RpcError, ValidationError } from './errors.js';
import { NETWORKS } from './networks.js';
import { requireRpcResult } from './rpc-signer.js';
export { computeDomainHash, HASH32_RE, INT64_MAX, MAX_WEIGHT_DIGITS, UINT32_MAX, UINT64_MAX } from './compute-quorum.js';
export { resourceComputeInputHash, resourceComputeRequestHash, resourceComputeSelectionHash } from './compute-quorum.js';
export { resourceComputeCertificateHash, resourceComputeVoteHash, resourceComputeVoteId } from './compute-quorum.js';
export { resourceComputeValidatorMap, resourceComputeValidatorSetHash } from './compute-quorum.js';
export { resourceComputeValidatorSetPayload, verifyValidatorSetProof } from './compute-quorum.js';
const SCOPE_FIELDS = ['chain_id', 'circle_id', 'model_state_root', 'caller', 'session_id', 'method_name', ...ROOT_FIELDS];
const READ_LAYOUT = 'chain_id:str node_id:str caller:str public_key:raw job_id:hash epoch_id:u64 expires_epoch:u64';
const [MAX_PARAMS_BYTES, TEXT_KEYS] = [65536, ['text', 'output', 'response', 'content', 'reply', 'answer', 'result']];
const COMPUTE_QUOTA = { valid_epochs: 64n, read_ttl_epochs: 16n, fuel_limit: 2000000000, guest_bytes: 67108864 };
const COMPUTE_CAPS = { memory_bytes: 1073741824, max_output_bytes: 65536, unit_price: 1n, fee_cap: 2000000000n };
export const DEFAULT_COMPUTE_LIMITS = Object.freeze({ ...COMPUTE_QUOTA, ...COMPUTE_CAPS });
const sizedText = (text, max) => text.length > 0 && Buffer.byteLength(text, 'utf8') <= max;
const camelKey = key => key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
const wireValues = record =>
  mapKeys(Object.keys(record), key => (typeof record[key] === 'bigint' ? `${record[key]}` : record[key]));
function pub32FromInput(value) {
  if (!(value instanceof Uint8Array)) return parse.base64(value, 32, 'caller_public_key');
  ensure(value.length === 32, 'caller_public_key must be 32 bytes');
  return Buffer.from(value);
}
function paramsText(raw) {
  const text = raw.paramsJson ?? raw.params_json ?? JSON.stringify(raw.params ?? []);
  const sized = typeof text === 'string' && Buffer.byteLength(text, 'utf8') <= MAX_PARAMS_BYTES;
  ensure(sized, `compute params_json must be JSON text up to ${MAX_PARAMS_BYTES} bytes`);
  parseJson(text, 'invalid compute params_json', ValidationError);
  return text;
}
export function normalizeComputeIntent(raw) {
  ensure(isRecord(raw), 'compute intent required');
  const limit = key => raw[key] ?? DEFAULT_COMPUTE_LIMITS[key];
  const [modelEpoch, callerPub32] = [parse.integer(raw.model_epoch, 'model_epoch'), pub32FromInput(raw.caller_public_key)];
  const scope = mapKeys(SCOPE_FIELDS, key => String(raw[key] || ''));
  const prices = mapKeys(PRICE_FIELDS, key => parse.integer(limit(key), key));
  const limits = mapKeys(LIMIT_FIELDS, key => parse.u32(Number(limit(key)), key));
  const caller = { caller_public_key: callerPub32, caller_public_key_b64: callerPub32.toString('base64') };
  const validUntil = parse.integer(raw.valid_until ?? modelEpoch + DEFAULT_COMPUTE_LIMITS.valid_epochs, 'valid_until');
  const tail = { model_epoch: modelEpoch, sequence: parse.integer(raw.sequence ?? 0n, 'sequence'), valid_until: validUntil };
  return { ...scope, ...prices, ...limits, ...caller, ...tail, params_json: paramsText(raw) };
}
export function resourceComputeIntentHash(rawIntent) {
  const intent = normalizeComputeIntent(rawIntent);
  const { unit_price: price, fee_cap: cap, fuel_limit: fuel, valid_until: until } = intent;
  checkComputeLimits(intent);
  checkComputeFee(price, cap, fuel);
  ensure(until >= intent.model_epoch && until <= INT64_MAX, 'resource compute expiry refused');
  for (const key of ['chain_id', 'circle_id', 'caller', 'method_name'])
    ensure(sizedText(intent[key], key === 'method_name' ? 64 : 128), `resource compute ${key} refused`);
  const record = { ...intent, ...boundInput(intent) };
  const steps = [
    ['expiry', encode.u64(until)],
    ['fuel', encode.u32(fuel)],
    ['guest', encode.u32(intent.guest_bytes)],
    ['memory', encode.u32(intent.memory_bytes)],
    ['fee', encode.u64(price), encode.u64(cap)]
  ];
  return steps.reduce(
    (digest, [name, ...parts]) => extendDigest(`octra:compute_intent_${name}`, digest, ...parts),
    computeDomainHash('octra:resource_compute_intent', encodeFields(record, INTENT_LAYOUT))
  );
}
export function buildSignedResourceComputeParams(rawIntent, signer) {
  const [caller, publicKey] = [rawIntent.caller || signer.address, rawIntent.caller_public_key || signer.pubB64];
  const intent = normalizeComputeIntent({ ...rawIntent, caller, caller_public_key: publicKey });
  const digest = resourceComputeIntentHash(intent);
  const { chain_id: _chainId, caller_public_key_b64: callerPubB64, ...signedFields } = intent;
  const signature = crypto.sign(null, digest, signer.key).toString('base64');
  const params = { ...wireValues(signedFields), caller_public_key: callerPubB64, caller_signature: signature };
  return { intent, digest: digest.toString('hex'), params };
}
function normalizeComputeRead(raw, signer = null) {
  ensure(isRecord(raw), 'compute read required');
  return {
    ...mapKeys(['chain_id', 'node_id', 'job_id'], key => String(raw[key] || '')),
    caller: String(raw.caller || signer?.address || ''),
    ...mapKeys(['epoch_id', 'expires_epoch'], key => parse.integer(raw[key], key)),
    public_key: pub32FromInput(raw.public_key || raw.caller_public_key || signer?.pubB64)
  };
}
export function computeReadHash(rawRead) {
  const read = normalizeComputeRead(rawRead);
  const { epoch_id: from, expires_epoch: until } = read;
  const bound = sizedText(read.chain_id, 128) && sizedText(read.node_id, 128);
  const owned = read.caller === deriveAddressFromPub(read.public_key);
  const timely = until <= INT64_MAX && until >= from && until - from <= DEFAULT_COMPUTE_LIMITS.read_ttl_epochs;
  ensure(bound && owned && timely, 'compute read scope refused');
  return computeDomainHash('octra:compute_read', encodeFields(read, READ_LAYOUT));
}
export function buildSignedComputeRead(rawRead, signer) {
  const { public_key: pub32, ...fields } = normalizeComputeRead(rawRead, signer);
  const digest = computeReadHash({ ...fields, public_key: pub32 });
  const signature = crypto.sign(null, digest, signer.key).toString('base64');
  return { ...wireValues(fields), caller_public_key: pub32.toString('base64'), caller_signature: signature };
}
export function validateComputeSpec(spec) {
  ensure(isRecord(spec), 'compute model specification required');
  const read = key => spec[key] ?? spec[camelKey(key)];
  const text = (...keys) => String(keys.flatMap(key => [spec[key], spec[camelKey(key)]]).find(Boolean) || '').trim();
  const [circleId, methodName] = [text('circle_id'), text('method_name', 'method')];
  ensure(CIRCLE_RE.test(circleId), 'valid circle ID (oct...) required');
  ensure(sizedText(methodName, 64), 'compute method name (1..64 bytes) required');
  const roots = mapKeys(ROOT_FIELDS, key => text(key));
  for (const key of ROOT_FIELDS) ensure(HASH32_RE.test(roots[key]), `valid 64-char lowercase hex ${key} required`);
  const limits = mapKeys(LIMIT_FIELDS, key => parse.u32(Number(read(key) ?? DEFAULT_COMPUTE_LIMITS[key]), key));
  checkComputeLimits(limits);
  const price = parse.integer(read('unit_price') ?? DEFAULT_COMPUTE_LIMITS.unit_price, 'unit_price');
  const maxQuote = price * BigInt(limits.fuel_limit);
  const feeCap = parse.integer(read('fee_cap') ?? maxQuote, 'fee_cap');
  checkComputeFee(price, feeCap, limits.fuel_limit);
  const head = { circle_id: circleId, method_name: methodName, params_json: paramsText(spec), ...roots };
  const fees = { unit_price: price.toString(), fee_cap: feeCap.toString(), ...limits, max_quote: maxQuote.toString() };
  return { ...head, ...fees, label: text('label', 'name'), expected_validator_set_hash: text('expected_validator_set_hash') };
}
export function parseComputeModelConfig(raw, onInvalid = null) {
  if (!raw || typeof raw !== 'object') return null;
  try {
    const template = typeof raw.params_template === 'string' ? raw.params_template : '';
    return { ...validateComputeSpec(raw), params_template: template };
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    onInvalid?.(errorMessage(err));
    return null;
  }
}
export function buildModelPromptParams(promptText, template = '') {
  const text = String(promptText ?? '');
  if (typeof template !== 'string' || !template.includes('{{prompt}}')) return JSON.stringify([text]);
  const filled = template.replaceAll('{{prompt}}', () => JSON.stringify(text).slice(1, -1));
  parseJson(filled, 'invalid compute params template', ValidationError);
  return filled;
}
function parseJsonOutput(text) {
  try {
    return { value: JSON.parse(text), error: '' };
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    return { value: null, error: errorMessage(err) };
  }
}
function outputText({ value, error }, raw) {
  if (error) return raw.trim();
  if (typeof value === 'string') return value;
  const choice = value?.choices?.[0]?.message?.content ?? value?.choices?.[0]?.text;
  const direct = isRecord(value) ? [...TEXT_KEYS.map(key => value[key]), choice] : [];
  return direct.find(v => typeof v === 'string' && v.trim()) || JSON.stringify(value, null, 2);
}
export const extractComputeText = outputJson =>
  typeof outputJson === 'string' ? outputText(parseJsonOutput(outputJson), outputJson) : String(outputJson ?? '');
export function verifyResourceComputeFinished(response, proof, rawIntent, { expectedValidatorSetHash, trusted = null } = {}) {
  verify(HASH32_RE.test(expectedValidatorSetHash || ''), 'trusted validator set hash required');
  const intent = normalizeComputeIntent(rawIntent);
  const { request, selection, certificate, output_json: outputJson, quote } = isRecord(response) ? response : {};
  const complete = request && selection && certificate && typeof outputJson === 'string';
  verify(complete && response.status === 'finished', 'resource compute response differs');
  const verifiedSet = trusted || verifyValidatorSetProof(proof, { expectedChainId: intent.chain_id, expectedValidatorSetHash });
  verify(
    verifiedSet.validator_set_hash === expectedValidatorSetHash && verifiedSet.chain_id === intent.chain_id,
    'trusted validator set does not match pinned hash or chain_id'
  );
  const { validators, validator_set_hash: hash, validator_set_domain: domain } = verifiedSet;
  const requestId = resourceComputeRequestHash(request).toString('hex');
  const selected = verifyRequestBinding(request, selection, intent, verifiedSet);
  const signedWeight = verifyCertificateVotes(certificate, requestId, validators, selected);
  const output = Buffer.from(outputJson, 'utf8');
  const [fuelUsed, fuelLimit] = [BigInt(certificate.steps), BigInt(intent.fuel_limit)];
  verify(fuelUsed > 0n && fuelUsed <= fuelLimit, 'resource compute fuel exceeds signed limit');
  const outputHash = computeDomainHash('octra:resource_compute_output', output).toString('hex');
  const sized = certificate.output_bytes === output.length && output.length <= intent.max_output_bytes;
  verify(sized && certificate.output_hash === outputHash, 'resource compute output binding differs');
  const [used, unused] = [fuelUsed, fuelLimit - fuelUsed].map(fuel => (intent.unit_price * fuel).toString());
  const settled = exactFields(quote, ['used', 'unused']) && quote.used === used && quote.unused === unused;
  verify(settled, 'resource compute quote differs');
  const parsed = parseJsonOutput(outputJson);
  const price = mapKeys(PRICE_FIELDS, key => intent[key].toString());
  const { root, offer_id = null, target_epoch, members } = selection;
  const certBase = mapKeys(['root', 'signer_count', 'steps', 'operations', 'output_bytes'], key => certificate[key]);
  const [sw, wf] = [signedWeight.toString(), weightFloor(validators).toString()];
  const cert = { ...certBase, selected_count: selected.size, signed_weight: sw, weight_floor: wf };
  const head = { ok: true, verified: true, request_id: requestId, circle_id: intent.circle_id, method_name: intent.method_name };
  const outErr = parsed.error ? { parsed_output_error: parsed.error } : {};
  const out = { output_json: outputJson, parsed_output: parsed.value, ...outErr, text: outputText(parsed, outputJson) };
  const q = { ...price, fuel_limit: intent.fuel_limit, fuel_used: certificate.steps, used, unused };
  const sel = { root, offer_id, target_epoch, member_count: members.length };
  return { ...head, ...out, quote: q, certificate: cert, selection: sel, validator_set: { hash, domain } };
}
async function fetchNodeHead(rpc, signal = null) {
  const status = requireRpcResult(await rpc.call('node_status', [], 2, signal), 'node_status');
  const epoch = status.head_epoch ?? status.current_epoch ?? status.epoch ?? null;
  const stateRoot = String(status.state_root || '');
  ensure(epoch !== null && HASH32_RE.test(stateRoot), 'node_status missing head_epoch or state_root');
  return { epoch: parse.integer(epoch, 'head_epoch'), stateRoot };
}
function computeReply(reply, method, refuser) {
  const { error, result } = reply || {};
  ensure(error?.code !== -32601, `this RPC endpoint does not expose ${method} (currently available on devnet RPC)`, RpcError);
  if (error) throw new RpcError(`${method} failed: ${error.data || error.message || JSON.stringify(error)}`);
  if (result?.status !== 'refused') return result || {};
  throw new RpcError(`compute job refused: ${result.reason || result.error || `refused by ${refuser}`}`);
}
async function pollDelay(ms, signal) {
  try {
    await sleep(ms, undefined, signal ? { signal } : {});
  } catch (err) {
    throw new OctraError('ERR_ABORTED', 'compute polling aborted', { cause: err, details: errorMessage(err) });
  }
}
export async function runResourceCompute(options = {}) {
  const { rpc, signer, validEpochs = DEFAULT_COMPUTE_LIMITS.valid_epochs, sessionId = '', sequence = 0n } = options;
  const { pollIntervalMs = 500, maxPolls = 240, signal = null, onStatus = null } = options;
  ensure(rpc && signer, 'RPC and signer required for resource compute');
  const spec = validateComputeSpec(options);
  const { expected_validator_set_hash: expectedValidatorSetHash } = spec;
  const pinned = HASH32_RE.test(expectedValidatorSetHash);
  ensure(pinned, 'configure an independently trusted --validator-set-hash before compute');
  const expectedChainId = Object.hasOwn(NETWORKS, rpc.network) && NETWORKS[rpc.network].chain_id;
  ensure(expectedChainId, 'select a supported network before compute');
  await onStatus?.({ phase: 'proof', detail: 'fetching validator set proof' });
  const [head, proofReply] = await Promise.all([fetchNodeHead(rpc, signal), rpc.call('octra_validatorSetProof', [], 2, signal)]);
  const proof = requireRpcResult(proofReply, 'octra_validatorSetProof');
  const pins = { expectedChainId, expectedValidatorSetHash };
  const trusted = verifyValidatorSetProof(proof, pins);
  const { chain_id: chainId, validators } = trusted;
  if (sessionId) ensure(HASH32_RE.test(sessionId), 'invalid compute session_id (expected 64 hex chars)');
  const session = sessionId || crypto.randomBytes(32).toString('hex');
  const validUntil = head.epoch + parse.integer(validEpochs, 'valid_epochs');
  const scope = { chain_id: chainId, model_epoch: head.epoch, model_state_root: head.stateRoot, valid_until: validUntil };
  const { intent, params } = buildSignedResourceComputeParams({ ...spec, ...scope, session_id: session, sequence }, signer);
  await onStatus?.({ phase: 'submit', detail: 'submitting signed compute intent' });
  const reply = await rpc.call('octra_circleComputeSubmit', [params], 1, signal);
  const job = computeReply(reply, 'octra_circleComputeSubmit', 'node');
  if (job.status === 'finished') return verifyResourceComputeFinished(job, proof, intent, { ...pins, trusted });
  const ids = mapKeys(['job_id', 'node_id'], key => String(job[key] || ''));
  const queued = HASH32_RE.test(ids.job_id) && ids.node_id;
  ensure(queued, `unexpected octra_circleComputeSubmit response: ${JSON.stringify(job)}`, RpcError);
  ensure(validators.has(ids.node_id), `compute submit returned untrusted node_id: ${ids.node_id}`, RpcError);
  const statusErrors = [];
  const notifyStatus = async info => {
    try {
      await onStatus?.(info);
    } catch (err) {
      statusErrors.push(errorMessage(err));
    }
  };
  let [cachedRead, readExpires, readAt] = [null, -1n, 0];
  for (let attempt = 1; attempt <= maxPolls; attempt++) {
    await notifyStatus({ phase: 'poll', attempt, ...ids, detail: `waiting for quorum certificate (${attempt})` });
    await pollDelay(pollIntervalMs, signal);
    if (!cachedRead || Date.now() - readAt > 15000) {
      const { epoch } = await fetchNodeHead(rpc, signal);
      ensure(epoch >= head.epoch && epoch <= validUntil, 'node_status head_epoch out of compute job window', RpcError);
      if (!cachedRead || epoch > readExpires) {
        const cap = validUntil + DEFAULT_COMPUTE_LIMITS.read_ttl_epochs;
        const expires = epoch + DEFAULT_COMPUTE_LIMITS.read_ttl_epochs;
        readExpires = expires <= cap ? expires : cap;
        cachedRead = buildSignedComputeRead({ chain_id: chainId, ...ids, epoch_id: epoch, expires_epoch: readExpires }, signer);
      }
      readAt = Date.now();
    }
    const poll = await rpc.call('octra_circleComputeStatus', [cachedRead], 2, signal);
    const state = computeReply(poll, 'octra_circleComputeStatus', 'committee');
    if (state.status === 'waiting') continue;
    const done = state.status === 'finished';
    ensure(done, `unexpected octra_circleComputeStatus response: ${JSON.stringify(state)}`, RpcError);
    await notifyStatus({ phase: 'verify', job_id: ids.job_id, detail: 'verifying validator quorum certificate' });
    const verified = verifyResourceComputeFinished(state, proof, intent, { ...pins, trusted });
    return statusErrors.length ? { ...verified, status_callback_errors: statusErrors } : verified;
  }
  throw new RpcError(`compute job ${ids.job_id.slice(0, 12)} timed out after ${maxPolls} polls`);
}
