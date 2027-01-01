import crypto from 'node:crypto';
import { canonicalBase64, CIRCLE_RE, deriveAddressFromPub, ensure, verifyEd25519 } from './crypto-kdf.js';
import { CryptoError } from './errors.js';
export const HASH32_RE = /^[0-9a-f]{64}$/;
export const INT64_MAX = 9223372036854775807n;
export const UINT64_MAX = 18446744073709551615n;
export const UINT32_MAX = 4294967295;
export const MAX_WEIGHT_DIGITS = 64;
export const ROOT_FIELDS = ['graph_root', 'model_root', 'program_root', 'executor_root'];
export const LIMIT_FIELDS = ['fuel_limit', 'guest_bytes', 'memory_bytes', 'max_output_bytes'];
export const PRICE_FIELDS = ['unit_price', 'fee_cap'];
const DECIMAL_RE = /^(?:0|[1-9][0-9]*)$/;
const MODEL_LAYOUT =
  'model_epoch:u64 model_state_root:hash graph_root:hash model_root:hash program_root:hash executor_root:hash caller:str';
const INPUT_LAYOUT = 'session_id:hash sequence:u64 input_hash:hash input_bytes:u32 max_output_bytes:u32';
export const INTENT_LAYOUT = `chain_id:str circle_id:str ${MODEL_LAYOUT} caller_public_key:raw ${INPUT_LAYOUT}`;
const REQUEST_LAYOUT =
  'chain_id:str epoch_id:u64 expires_epoch:u64 validator_set_root:hash selection_root:hash circle_id:str state_root:hash ' +
  `${MODEL_LAYOUT} ${INPUT_LAYOUT}`;
const MEMBER_LAYOUT =
  'node_id:str graph_root:hash model_root:hash program_root:hash executor_root:hash evidence_root:hash score:hash';
const WORK_LAYOUT = 'output_hash:hash trace_root:hash output_bytes:u32 steps:u64 operations:u64';
const [VOTE_LAYOUT, CERT_LAYOUT] = [`request_id:hash node_id:str ${WORK_LAYOUT}`, `request_id:hash ${WORK_LAYOUT}`];
const SIGNER_LAYOUT = 'node_id:str weight:weight vote_id:hash';
const WEIGHTED_DOMAINS = ['octra:consensus_validator_set:v2', 'octra:validator_set:weights'];
const MEMBER_DOMAINS = ['octra:consensus_validator_set:v1', 'octra:validator_set:members'];
export const verify = (condition, message) => ensure(condition, message, CryptoError);
export const isRecord = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
export const mapKeys = (keys, read) => Object.fromEntries(keys.map(key => [key, read(key)]));
const layoutKeys = layout => layout.split(' ').map(entry => entry.split(':')[0]);
export const exactFields = (obj, fields) =>
  isRecord(obj) && Object.keys(obj).length === fields.length && fields.every(key => Object.hasOwn(obj, key));
export const parse = {
  u32: (v, name) => (ensure(Number.isInteger(v) && v >= 0 && v <= UINT32_MAX, `${name} must be a uint32 integer`), v),
  u64: (v, name) => {
    const ok = typeof v === 'string' && v.length <= 20 && DECIMAL_RE.test(v) && BigInt(v) <= UINT64_MAX;
    ensure(ok, `${name} must be a uint64 decimal string`);
    return BigInt(v);
  },
  weight(v, name) {
    ensure(typeof v === 'string' && DECIMAL_RE.test(v), `${name} must be a decimal string`);
    ensure(v.length <= MAX_WEIGHT_DIGITS, `${name} exceeds weight digit limit`);
    return BigInt(v);
  },
  integer(v, name) {
    if (typeof v === 'string') return parse.u64(v.trim(), name);
    const ok = (typeof v === 'bigint' || Number.isSafeInteger(v)) && v >= 0 && v <= UINT64_MAX;
    ensure(ok, `${name} must be a non-negative uint64 integer`);
    return BigInt(v);
  },
  base64(v, length, name) {
    const buf = canonicalBase64(v, length);
    ensure(buf, `${name} must be ${length} bytes of canonical base64`);
    return buf;
  }
};
export const encode = {
  u32(value, name) {
    const buf = Buffer.alloc(4);
    buf.writeUInt32BE(parse.u32(value, name));
    return buf;
  },
  u64(value, name) {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64BE(typeof value === 'bigint' ? parse.integer(value, name) : parse.u64(value, name));
    return buf;
  },
  str(value, name) {
    ensure(typeof value === 'string', `${name} must be text`);
    const body = Buffer.from(value, 'utf8');
    return Buffer.concat([encode.u32(body.length, name), body]);
  },
  weight: (value, name) => encode.str(parse.weight(value, name).toString(), name),
  hash(value, name) {
    ensure(typeof value === 'string' && HASH32_RE.test(value), `${name} must be a 32-byte lowercase hex hash`);
    return Buffer.from(value, 'hex');
  },
  raw: value => value
};
export function encodeFields(record, layout) {
  const fields = layout.split(' ').map(entry => entry.split(':'));
  return Buffer.concat(fields.map(([key, type]) => encode[type](record[key], key.replaceAll('_', ' '))));
}
export function computeDomainHash(domain, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  return crypto.createHash('sha256').update(`${domain}\0`, 'utf8').update(body).digest();
}
export const extendDigest = (domain, digest, ...parts) => computeDomainHash(domain, Buffer.concat([digest, ...parts]));
export function resourceComputeInputHash(methodName, paramsJson) {
  const input = Buffer.concat([encode.str(methodName, 'method name'), encode.str(paramsJson, 'params_json')]);
  return computeDomainHash('octra:resource_compute_input', input);
}
export function boundInput({ method_name: method, params_json: params }) {
  const bytes = Buffer.byteLength(method, 'utf8') + Buffer.byteLength(params, 'utf8');
  return { input_hash: resourceComputeInputHash(method, params).toString('hex'), input_bytes: bytes };
}
const LIMIT_RULES = {
  fuel_limit: [v => v > 0 && v <= 2000000000, 'fuel_limit must be 1..2000000000'],
  guest_bytes: [v => v >= 65536 && v <= 67108864 && v % 65536 === 0, 'guest_bytes must be 65536-byte pages up to 67108864'],
  memory_bytes: [v => v > 0 && v <= 2147483648, 'memory_bytes must be 1..2147483648'],
  max_output_bytes: [v => v > 0 && v <= 262144, 'max_output_bytes must be 1..262144']
};
export function checkComputeLimits(record, keys = LIMIT_FIELDS) {
  for (const key of keys) ensure(LIMIT_RULES[key][0](record[key]), `resource compute limit refused: ${LIMIT_RULES[key][1]}`);
}
export function checkComputeFee(price, cap, fuel) {
  const covered = price > 0n && cap > 0n && cap <= INT64_MAX && price * BigInt(fuel) <= cap;
  ensure(covered, 'resource compute fee limit refused: fee_cap must cover unit_price * fuel_limit and fit int64');
}
const REQUEST_STEPS = 'fuel_limit:fuel guest_bytes:guest memory_bytes:memory'.split(' ').map(e => {
  const [k, s] = e.split(':');
  return [k, 'octra:compute_request_' + s];
});
const REQUEST_OPTIONAL = [...REQUEST_STEPS.map(([key]) => key), ...PRICE_FIELDS];
export function resourceComputeRequestHash(request) {
  const missing = isRecord(request) ? REQUEST_OPTIONAL.findIndex(key => !Object.hasOwn(request, key)) : 0;
  const optional = missing < 0 ? REQUEST_OPTIONAL : REQUEST_OPTIONAL.slice(0, missing);
  const known = optional.length !== 4 && exactFields(request, [...layoutKeys(REQUEST_LAYOUT), ...optional]);
  ensure(known, 'resource compute request fields differ');
  const { input_bytes: inputBytes, max_output_bytes: outputBytes, unit_price: price, fee_cap: cap } = request;
  let digest = computeDomainHash('octra:resource_compute_request', encodeFields(request, REQUEST_LAYOUT));
  const [epoch, expires, model] = ['epoch_id', 'expires_epoch', 'model_epoch'].map(key => BigInt(request[key]));
  const sized = inputBytes > 0 && outputBytes > 0 && outputBytes <= 1048576;
  ensure(expires >= epoch && model <= epoch && sized, 'resource compute request interval differs');
  for (const [key, domain] of REQUEST_STEPS.slice(0, optional.length)) {
    digest = extendDigest(domain, digest, encode.u32(request[key], key));
    checkComputeLimits(request, [key]);
  }
  if (optional.length < REQUEST_OPTIONAL.length) return digest;
  checkComputeFee(parse.u64(price, 'unit price'), parse.u64(cap, 'fee cap'), request.fuel_limit);
  return extendDigest('octra:compute_request_fee', digest, encode.u64(price), encode.u64(cap));
}
export function resourceComputeSelectionHash(selection) {
  const offered = isRecord(selection) && Object.hasOwn(selection, 'offer_id');
  const fields = ['challenge', 'members', 'root', 'target_epoch', ...(offered ? ['offer_id'] : [])];
  const members = exactFields(selection, fields) && Array.isArray(selection.members) ? selection.members : [];
  ensure(members.length > 0 && members.length <= 256, 'resource compute selection fields differ');
  const layout = `${offered ? 'offer_id:hash ' : ''}target_epoch:u64 challenge:hash`;
  const parts = [encodeFields(selection, layout), encode.u32(members.length)];
  for (const member of members) {
    const known = exactFields(member, layoutKeys(MEMBER_LAYOUT)) && CIRCLE_RE.test(member.node_id);
    ensure(known, 'resource compute member fields differ');
    parts.push(encodeFields(member, MEMBER_LAYOUT));
  }
  return computeDomainHash('octra:resource_compute_selection', Buffer.concat(parts));
}
export function resourceComputeVoteHash(vote) {
  const known = exactFields(vote, [...layoutKeys(VOTE_LAYOUT), 'signature']) && typeof vote.signature === 'string';
  ensure(known, 'resource compute vote fields differ');
  const payload = encodeFields(vote, VOTE_LAYOUT);
  const worked = ['output_bytes', 'steps', 'operations'].every(key => BigInt(vote[key]) > 0n);
  ensure(worked, 'resource compute vote counters differ');
  return computeDomainHash('octra:resource_compute_vote', payload);
}
export function resourceComputeVoteId(vote) {
  const signature = parse.base64(vote?.signature, 64, 'vote signature');
  return extendDigest('octra:resource_compute_vote_id', resourceComputeVoteHash(vote), signature);
}
export function resourceComputeCertificateHash(certificate) {
  const signers = isRecord(certificate) && Array.isArray(certificate.signers) ? certificate.signers : null;
  ensure(signers?.every(isRecord), 'resource compute certificate signers differ');
  const head = encodeFields(certificate, `${CERT_LAYOUT} signed_weight:weight`);
  const parts = [head, encode.u32(signers.length), ...signers.map(signer => encodeFields(signer, SIGNER_LAYOUT))];
  return computeDomainHash('octra:resource_compute_certificate', Buffer.concat(parts));
}
export function verifyRequestBinding(request, selection, intent, trusted) {
  const same = ['chain_id', 'circle_id', 'model_state_root', 'caller', 'session_id', ...ROOT_FIELDS, ...LIMIT_FIELDS];
  const [decimals, input] = [['model_epoch', 'sequence', ...PRICE_FIELDS], boundInput(intent)];
  const bound =
    same.every(key => request[key] === intent[key]) &&
    decimals.every(key => request[key] === intent[key].toString()) &&
    BigInt(request.expires_epoch) <= intent.valid_until &&
    Object.keys(input).every(key => request[key] === input[key]) &&
    request.validator_set_root === trusted.validator_set_hash;
  verify(bound, 'resource compute request binding differs');
  const root = resourceComputeSelectionHash(selection).toString('hex');
  const chosen = selection.root === root && request.selection_root === root;
  verify(chosen && selection.target_epoch === request.epoch_id, 'resource compute selection root differs');
  const selected = new Set();
  for (const member of selection.members) {
    const matches = ROOT_FIELDS.every(key => member[key] === intent[key]);
    const eligible = matches && trusted.validators.has(member.node_id) && !selected.has(member.node_id);
    verify(eligible, 'resource compute selected member differs');
    selected.add(member.node_id);
  }
  return selected;
}
const faultFloor = count => Math.floor(Math.max(0, count - 1) / 3);
const totalWeight = validators => [...validators.values()].reduce((sum, v) => sum + v.weight, 0n);
export const weightFloor = validators => (totalWeight(validators) * 2n) / 3n + 1n;
const sortedByAddress = validators => [...validators.values()].sort((a, b) => (a.address < b.address ? -1 : 1));
export function resourceComputeValidatorMap(proof) {
  const rows = isRecord(proof) && Array.isArray(proof.validators) ? proof.validators : [];
  ensure(rows.length > 0 && rows.length <= 256, 'validator set proof differs');
  const [fields, map] = [proof.weighted ? ['address', 'pubkey', 'weight'] : ['address', 'pubkey'], new Map()];
  const seenKeys = new Set();
  for (const row of rows) {
    ensure(exactFields(row, fields) && typeof row.address === 'string', 'validator set row differs');
    const { address, pubkey } = row;
    const pubRaw = parse.base64(pubkey, 32, 'validator pubkey');
    const weight = proof.weighted ? parse.weight(row.weight, 'validator weight') : 1n;
    const unique = !map.has(address) && !seenKeys.has(pubkey);
    const authentic = weight > 0n && deriveAddressFromPub(pubRaw) === address;
    ensure(unique && authentic, 'validator set identity differs');
    seenKeys.add(pubkey);
    map.set(address, { address, public_key_b64: pubkey, public_key_raw: pubRaw, weight });
  }
  return map;
}
function encodeAuthors(authors, voters) {
  ensure(exactFields(authors, ['height', 'validators']), 'author proof context differs');
  const height = parse.u64(authors.height, 'author height');
  ensure(height <= INT64_MAX, 'author height exceeds limit');
  const map = resourceComputeValidatorMap({ weighted: true, validators: authors.validators });
  const voterKeys = new Set([...voters.values()].map(v => v.public_key_b64));
  const parts = [encode.str('octra:relief_authors'), encode.u64(height), encode.u32(map.size)];
  for (const { address, public_key_b64: key, public_key_raw: raw, weight } of sortedByAddress(map)) {
    ensure(!voters.has(address) && !voterKeys.has(key), 'author overlaps validator set');
    parts.push(encode.str(address), encode.u32(raw.length), raw, encode.str(weight.toString()));
  }
  return parts;
}
export function resourceComputeValidatorSetPayload(proof, validators = null) {
  const voters = validators || resourceComputeValidatorMap(proof);
  const [n, f, quorum] = ['n', 'f', 'quorum'].map(key => parse.u32(proof[key], `validator set ${key}`));
  const faults = faultFloor(n);
  const consistent = n === voters.size && f === faults && quorum === (n < 4 ? n : n - faults);
  ensure(consistent, 'validator set arithmetic differs');
  const parts = [n, f, quorum].map(count => encode.u32(count));
  if (proof.weighted) {
    const [total, floor] = ['total_weight', 'quorum_weight'].map(key => parse.weight(proof[key], key.replace('_', ' ')));
    ensure(total === totalWeight(voters) && floor === weightFloor(voters), 'validator weight arithmetic differs');
    parts.push(encode.str(total.toString()), encode.str(floor.toString()));
  }
  parts.push(encode.u32(voters.size));
  for (const { address, public_key_raw: raw, weight } of sortedByAddress(voters))
    parts.push(encode.str(address), raw, ...(proof.weighted ? [encode.str(weight.toString())] : []));
  if ((proof.authors ?? null) !== null) {
    ensure(proof.weighted, 'author proof context differs');
    parts.push(...encodeAuthors(proof.authors, voters));
  }
  return Buffer.concat(parts);
}
const validatorSetDomains = proof => (proof.weighted ? WEIGHTED_DOMAINS : MEMBER_DOMAINS);
export function resourceComputeValidatorSetHash(proof, validators = null, domain = null) {
  const payload = resourceComputeValidatorSetPayload(proof, validators);
  return computeDomainHash(domain || validatorSetDomains(proof)[0], payload);
}
export function verifyValidatorSetProof(proof, { expectedChainId = '', expectedValidatorSetHash = '' } = {}) {
  const validators = resourceComputeValidatorMap(proof);
  const payload = resourceComputeValidatorSetPayload(proof, validators);
  const { validator_set_hash: reported, chain_id: chainId } = proof;
  const matches = candidate => computeDomainHash(candidate, payload).toString('hex') === reported;
  const domain = validatorSetDomains(proof).find(matches);
  verify(domain, 'validator set root differs');
  const pinned = !expectedValidatorSetHash || reported === expectedValidatorSetHash;
  verify(pinned, 'validator set root does not match pinned trust anchor');
  verify(typeof chainId === 'string' && chainId, 'validator set proof missing chain_id');
  verify(!expectedChainId || chainId === expectedChainId, 'validator set proof chain_id differs');
  return { validators, validator_set_hash: reported, validator_set_domain: domain, chain_id: chainId };
}
export function verifyCertificateVotes(certificate, requestId, validators, selected) {
  const fields = [...layoutKeys(CERT_LAYOUT), 'root', 'signed_weight', 'signer_count', 'signers', 'votes'];
  const { signers, votes } = exactFields(certificate, fields) ? certificate : {};
  const paired = Array.isArray(signers) && Array.isArray(votes) && signers.length === votes.length;
  const quorate = paired && signers.length >= validators.size - faultFloor(validators.size);
  const counted = quorate && certificate.signer_count === signers.length && certificate.request_id === requestId;
  verify(counted, 'resource compute certificate fields differ');
  let [signedWeight, previous] = [0n, ''];
  for (const [i, vote] of votes.entries()) {
    const voteHash = resourceComputeVoteHash(vote);
    const { node_id: nodeId } = vote;
    const validator = validators.get(nodeId);
    const sameWork = layoutKeys(CERT_LAYOUT).every(key => vote[key] === certificate[key]);
    const eligible = validator && selected.has(nodeId) && nodeId > previous;
    verify(eligible && sameWork, 'resource compute vote binding differs');
    const sig = parse.base64(vote.signature, 64, 'vote signature');
    const signed = verifyEd25519(validator.public_key_b64, voteHash, vote.signature);
    verify(signed, 'resource compute vote signature refused');
    const signer = signers[i];
    verify(exactFields(signer, layoutKeys(SIGNER_LAYOUT)), 'resource compute signer fields differ');
    const voteId = extendDigest('octra:resource_compute_vote_id', voteHash, sig).toString('hex');
    const sameVote = signer.node_id === nodeId && signer.vote_id === voteId;
    const sameWeight = parse.weight(signer.weight, 'signer weight') === validator.weight;
    verify(sameVote && sameWeight, 'resource compute signer binding differs');
    signedWeight += validator.weight;
    previous = nodeId;
  }
  const claimed = parse.weight(certificate.signed_weight, 'signed weight') === signedWeight;
  verify(claimed && signedWeight >= weightFloor(validators), 'resource compute certificate weight differs');
  const root = resourceComputeCertificateHash(certificate).toString('hex');
  verify(certificate.root === root, 'resource compute certificate root differs');
  return signedWeight;
}
