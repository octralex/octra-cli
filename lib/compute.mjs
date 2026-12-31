import crypto from 'node:crypto';
import { NETWORKS } from './networks.mjs';
import { CIRCLE_RE, deriveAddressFromPub, verifyEd25519 } from './crypto.mjs';

export const HASH32_RE = /^[0-9a-f]{64}$/;
export const INT64_MAX = 9223372036854775807n;
export const UINT64_MAX = 18446744073709551615n;
export const UINT32_MAX = 4294967295;
export const MAX_WEIGHT_DIGITS = 64;

export const DEFAULT_COMPUTE_LIMITS = Object.freeze({
  valid_epochs: 64n,
  read_ttl_epochs: 16n,
  fuel_limit: 2000000000,
  guest_bytes: 67108864,
  memory_bytes: 1073741824,
  max_output_bytes: 65536,
  unit_price: 1n,
  fee_cap: 2000000000n
});

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('compute polling aborted'));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('compute polling aborted'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function putU32(value) {
  if (!Number.isInteger(value) || value < 0 || value > UINT32_MAX) {
    throw new Error('resource compute uint32 out of range');
  }
  const b = Buffer.alloc(4);
  b.writeUInt32BE(value, 0);
  return b;
}

function putU64(value) {
  const bi = typeof value === 'bigint' ? value : BigInt(value);
  if (bi < 0n || bi > UINT64_MAX) {
    throw new Error('resource compute uint64 out of range');
  }
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(bi, 0);
  return b;
}

function putString(value) {
  const b = Buffer.from(String(value), 'utf8');
  if (b.length > UINT32_MAX) {
    throw new Error('resource compute string exceeds encoding limit');
  }
  return Buffer.concat([putU32(b.length), b]);
}

function putHash32(hex) {
  if (typeof hex !== 'string' || !HASH32_RE.test(hex)) {
    throw new Error('resource compute hash refused');
  }
  return Buffer.from(hex, 'hex');
}

export function computeDomainHash(domain, payload) {
  const payloadBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  return crypto.createHash('sha256')
    .update(Buffer.from(String(domain), 'utf8'))
    .update(Buffer.from([0]))
    .update(payloadBuf)
    .digest();
}

function exactFields(obj, expectedList) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const keys = Object.keys(obj);
  if (keys.length !== expectedList.length) return false;
  const set = new Set(expectedList);
  for (const k of keys) {
    if (!set.has(k)) return false;
  }
  return true;
}

function parseDecimalU64(value, name) {
  if (typeof value !== 'string') throw new Error(`${name} must be a decimal string`);
  if (!/^(?:0|[1-9][0-9]{0,19})$/.test(value)) throw new Error(`${name} differs`);
  const bi = BigInt(value);
  if (bi > UINT64_MAX) throw new Error(`${name} exceeds uint64`);
  return bi;
}

function parseJsonU32(value, name) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > UINT32_MAX) {
    throw new Error(`${name} must be a uint32 integer`);
  }
  return value;
}

function parseDecimalWeight(value, name) {
  if (typeof value !== 'string') throw new Error(`${name} must be a decimal string`);
  if (value.length > MAX_WEIGHT_DIGITS) throw new Error(`${name} exceeds weight digit limit`);
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) throw new Error(`${name} differs`);
  return BigInt(value);
}

function decodeBase64Strict(str, expectedLen, name) {
  if (typeof str !== 'string' || !str) throw new Error(`${name} must be base64`);
  const buf = Buffer.from(str, 'base64');
  if (buf.length !== expectedLen || buf.toString('base64') !== str) {
    throw new Error(`${name} invalid base64 length or encoding`);
  }
  return buf;
}

function toBigIntField(val, name) {
  if (typeof val === 'bigint') return val;
  if (typeof val === 'number' && Number.isSafeInteger(val) && val >= 0) return BigInt(val);
  if (typeof val === 'string' && /^(?:0|[1-9][0-9]{0,19})$/.test(val.trim())) return BigInt(val.trim());
  throw new Error(`${name} must be a non-negative integer`);
}

function pub32FromInput(val) {
  if (Buffer.isBuffer(val)) {
    if (val.length !== 32) throw new Error('caller_public_key must be 32 bytes');
    return val;
  }
  if (val instanceof Uint8Array) {
    if (val.length !== 32) throw new Error('caller_public_key must be 32 bytes');
    return Buffer.from(val);
  }
  return decodeBase64Strict(val, 32, 'caller_public_key');
}

function asciiCmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function normalizeComputeIntent(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('compute intent required');
  const unitPrice = toBigIntField(raw.unit_price ?? DEFAULT_COMPUTE_LIMITS.unit_price, 'unit_price');
  const feeCap = toBigIntField(raw.fee_cap ?? DEFAULT_COMPUTE_LIMITS.fee_cap, 'fee_cap');
  const modelEpoch = toBigIntField(raw.model_epoch, 'model_epoch');
  const validUntil = toBigIntField(raw.valid_until ?? (modelEpoch + DEFAULT_COMPUTE_LIMITS.valid_epochs), 'valid_until');
  const sequence = toBigIntField(raw.sequence ?? 0n, 'sequence');
  const fuelLimit = parseJsonU32(Number(raw.fuel_limit ?? DEFAULT_COMPUTE_LIMITS.fuel_limit), 'fuel_limit');
  const guestBytes = parseJsonU32(Number(raw.guest_bytes ?? DEFAULT_COMPUTE_LIMITS.guest_bytes), 'guest_bytes');
  const memoryBytes = parseJsonU32(Number(raw.memory_bytes ?? DEFAULT_COMPUTE_LIMITS.memory_bytes), 'memory_bytes');
  const maxOutputBytes = parseJsonU32(Number(raw.max_output_bytes ?? DEFAULT_COMPUTE_LIMITS.max_output_bytes), 'max_output_bytes');
  const callerPub32 = pub32FromInput(raw.caller_public_key);
  const paramsJson = typeof raw.params_json === 'string'
    ? raw.params_json
    : JSON.stringify(raw.params ?? []);
  return {
    unit_price: unitPrice,
    fee_cap: feeCap,
    chain_id: String(raw.chain_id || ''),
    circle_id: String(raw.circle_id || ''),
    model_epoch: modelEpoch,
    model_state_root: String(raw.model_state_root || ''),
    graph_root: String(raw.graph_root || ''),
    model_root: String(raw.model_root || ''),
    program_root: String(raw.program_root || ''),
    executor_root: String(raw.executor_root || ''),
    caller: String(raw.caller || ''),
    caller_public_key: callerPub32,
    caller_public_key_b64: callerPub32.toString('base64'),
    session_id: String(raw.session_id || ''),
    sequence,
    valid_until: validUntil,
    fuel_limit: fuelLimit,
    guest_bytes: guestBytes,
    memory_bytes: memoryBytes,
    method_name: String(raw.method_name || ''),
    params_json: paramsJson,
    max_output_bytes: maxOutputBytes
  };
}

export function resourceComputeInputHash(methodName, paramsJson) {
  return computeDomainHash(
    'octra:resource_compute_input',
    Buffer.concat([putString(methodName), putString(paramsJson)])
  );
}

export function resourceComputeIntentHash(rawIntent) {
  const intent = normalizeComputeIntent(rawIntent);
  if (intent.unit_price <= 0n || intent.fee_cap <= 0n || intent.fee_cap > INT64_MAX
      || intent.fuel_limit === 0 || intent.unit_price > intent.fee_cap / BigInt(intent.fuel_limit)) {
    throw new Error('resource compute fee limit refused');
  }
  if (intent.memory_bytes === 0 || intent.memory_bytes > 2147483648) {
    throw new Error('resource compute memory refused');
  }
  if (intent.guest_bytes < 65536 || intent.guest_bytes > 67108864 || intent.guest_bytes % 65536 !== 0) {
    throw new Error('resource compute pages refused');
  }
  if (intent.fuel_limit === 0 || intent.fuel_limit > 2000000000) {
    throw new Error('resource compute fuel refused');
  }
  if (intent.valid_until < intent.model_epoch || intent.valid_until > INT64_MAX) {
    throw new Error('resource compute expiry refused');
  }
  const chainBytes = Buffer.byteLength(intent.chain_id, 'utf8');
  const circleBytes = Buffer.byteLength(intent.circle_id, 'utf8');
  const callerBytes = Buffer.byteLength(intent.caller, 'utf8');
  const methodBytes = Buffer.byteLength(intent.method_name, 'utf8');
  const paramsBytes = Buffer.byteLength(intent.params_json, 'utf8');
  if (chainBytes === 0 || chainBytes > 128) throw new Error('resource compute chain id refused');
  if (circleBytes === 0 || circleBytes > 128) throw new Error('resource compute circle id refused');
  if (callerBytes === 0 || callerBytes > 128) throw new Error('resource compute caller refused');
  if (methodBytes === 0 || methodBytes > 64) throw new Error('resource compute method refused');
  if (paramsBytes > 65536) throw new Error('resource compute parameters exceed limit');
  const inputBytes = methodBytes + paramsBytes;
  if (inputBytes > UINT32_MAX) throw new Error('resource compute input exceeds encoding limit');
  if (intent.max_output_bytes === 0 || intent.max_output_bytes > 262144) {
    throw new Error('resource compute output limit refused');
  }
  const inputHash = resourceComputeInputHash(intent.method_name, intent.params_json);
  const encoded = Buffer.concat([
    putString(intent.chain_id),
    putString(intent.circle_id),
    putU64(intent.model_epoch),
    putHash32(intent.model_state_root),
    putHash32(intent.graph_root),
    putHash32(intent.model_root),
    putHash32(intent.program_root),
    putHash32(intent.executor_root),
    putString(intent.caller),
    intent.caller_public_key,
    putHash32(intent.session_id),
    putU64(intent.sequence),
    inputHash,
    putU32(inputBytes),
    putU32(intent.max_output_bytes)
  ]);
  const body = computeDomainHash('octra:resource_compute_intent', encoded);
  const timed = computeDomainHash('octra:compute_intent_expiry', Buffer.concat([body, putU64(intent.valid_until)]));
  const metered = computeDomainHash('octra:compute_intent_fuel', Buffer.concat([timed, putU32(intent.fuel_limit)]));
  const paged = computeDomainHash('octra:compute_intent_guest', Buffer.concat([metered, putU32(intent.guest_bytes)]));
  const memory = computeDomainHash('octra:compute_intent_memory', Buffer.concat([paged, putU32(intent.memory_bytes)]));
  return computeDomainHash('octra:compute_intent_fee', Buffer.concat([memory, putU64(intent.unit_price), putU64(intent.fee_cap)]));
}

export function buildSignedResourceComputeParams(rawIntent, signer) {
  const intent = normalizeComputeIntent({
    ...rawIntent,
    caller: rawIntent.caller || signer.address,
    caller_public_key: rawIntent.caller_public_key || signer.pubB64
  });
  const digest = resourceComputeIntentHash(intent);
  const sig = crypto.sign(null, digest, signer.key).toString('base64');
  return {
    intent,
    digest: digest.toString('hex'),
    params: {
      caller: intent.caller,
      valid_until: intent.valid_until.toString(),
      fuel_limit: intent.fuel_limit,
      guest_bytes: intent.guest_bytes,
      memory_bytes: intent.memory_bytes,
      unit_price: intent.unit_price.toString(),
      fee_cap: intent.fee_cap.toString(),
      caller_public_key: intent.caller_public_key_b64,
      caller_signature: sig,
      circle_id: intent.circle_id,
      executor_root: intent.executor_root,
      graph_root: intent.graph_root,
      max_output_bytes: intent.max_output_bytes,
      method_name: intent.method_name,
      model_epoch: intent.model_epoch.toString(),
      model_root: intent.model_root,
      model_state_root: intent.model_state_root,
      params_json: intent.params_json,
      program_root: intent.program_root,
      sequence: intent.sequence.toString(),
      session_id: intent.session_id
    }
  };
}

export function computeReadHash(rawRead) {
  if (!rawRead || typeof rawRead !== 'object') throw new Error('compute read required');
  const chainId = String(rawRead.chain_id || '');
  const nodeId = String(rawRead.node_id || '');
  const caller = String(rawRead.caller || '');
  const pub32 = pub32FromInput(rawRead.public_key || rawRead.caller_public_key);
  const jobId = String(rawRead.job_id || '');
  const epochId = toBigIntField(rawRead.epoch_id, 'epoch_id');
  const expiresEpoch = toBigIntField(rawRead.expires_epoch, 'expires_epoch');
  const chainLen = Buffer.byteLength(chainId, 'utf8');
  const nodeLen = Buffer.byteLength(nodeId, 'utf8');
  if (chainLen === 0 || chainLen > 128 || nodeLen === 0 || nodeLen > 128
      || caller !== deriveAddressFromPub(pub32)
      || epochId > INT64_MAX || expiresEpoch > INT64_MAX
      || expiresEpoch < epochId || expiresEpoch - epochId > 16n) {
    throw new Error('compute read scope refused');
  }
  const encoded = Buffer.concat([
    putString(chainId),
    putString(nodeId),
    putString(caller),
    pub32,
    putHash32(jobId),
    putU64(epochId),
    putU64(expiresEpoch)
  ]);
  return computeDomainHash('octra:compute_read', encoded);
}

export function buildSignedComputeRead(rawRead, signer) {
  const pub32 = pub32FromInput(rawRead.public_key || rawRead.caller_public_key || signer.pubB64);
  const read = {
    chain_id: String(rawRead.chain_id || ''),
    node_id: String(rawRead.node_id || ''),
    caller: String(rawRead.caller || signer.address),
    public_key: pub32,
    job_id: String(rawRead.job_id || ''),
    epoch_id: toBigIntField(rawRead.epoch_id, 'epoch_id'),
    expires_epoch: toBigIntField(rawRead.expires_epoch, 'expires_epoch')
  };
  const digest = computeReadHash(read);
  const sig = crypto.sign(null, digest, signer.key).toString('base64');
  return {
    chain_id: read.chain_id,
    node_id: read.node_id,
    caller: read.caller,
    caller_public_key: pub32.toString('base64'),
    caller_signature: sig,
    job_id: read.job_id,
    epoch_id: read.epoch_id.toString(),
    expires_epoch: read.expires_epoch.toString()
  };
}

export function resourceComputeRequestHash(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new Error('resource compute request fields differ');
  }
  const expected = [
    'caller', 'chain_id', 'circle_id', 'epoch_id', 'executor_root',
    'expires_epoch', 'graph_root', 'input_bytes', 'input_hash',
    'max_output_bytes', 'model_epoch', 'model_root', 'model_state_root',
    'program_root', 'selection_root', 'sequence', 'session_id',
    'state_root', 'validator_set_root'
  ];
  const hasFuel = Object.hasOwn(request, 'fuel_limit');
  const hasGuest = Object.hasOwn(request, 'guest_bytes');
  const hasMemory = Object.hasOwn(request, 'memory_bytes');
  const hasPrice = Object.hasOwn(request, 'unit_price');
  const hasCap = Object.hasOwn(request, 'fee_cap');
  if (hasFuel) expected.push('fuel_limit');
  if (hasGuest) expected.push('guest_bytes');
  if (hasMemory) expected.push('memory_bytes');
  if (hasPrice) expected.push('unit_price');
  if (hasCap) expected.push('fee_cap');
  if (hasPrice !== hasCap || (hasPrice && !hasMemory)) {
    throw new Error('resource compute fee fields differ');
  }
  if (hasMemory && !hasGuest) throw new Error('resource compute pages required');
  if (hasGuest && !hasFuel) throw new Error('resource compute fuel required');
  if (!exactFields(request, expected)) {
    throw new Error('resource compute request fields differ');
  }
  for (const field of ['chain_id', 'circle_id', 'caller', 'model_root']) {
    if (typeof request[field] !== 'string') {
      throw new Error('resource compute request string differs');
    }
  }
  const epochId = parseDecimalU64(request.epoch_id, 'epoch id');
  const expiresEpoch = parseDecimalU64(request.expires_epoch, 'expires epoch');
  const modelEpoch = parseDecimalU64(request.model_epoch, 'model epoch');
  const sequence = parseDecimalU64(request.sequence, 'sequence');
  const inputBytes = parseJsonU32(request.input_bytes, 'input bytes');
  const maxOutputBytes = parseJsonU32(request.max_output_bytes, 'output bytes');
  if (expiresEpoch < epochId || modelEpoch > epochId
      || inputBytes === 0 || maxOutputBytes === 0 || maxOutputBytes > 1048576) {
    throw new Error('resource compute request interval differs');
  }
  const encoded = Buffer.concat([
    putString(request.chain_id),
    putU64(epochId),
    putU64(expiresEpoch),
    putHash32(request.validator_set_root),
    putHash32(request.selection_root),
    putString(request.circle_id),
    putHash32(request.state_root),
    putU64(modelEpoch),
    putHash32(request.model_state_root),
    putHash32(request.graph_root),
    putHash32(request.model_root),
    putHash32(request.program_root),
    putHash32(request.executor_root),
    putString(request.caller),
    putHash32(request.session_id),
    putU64(sequence),
    putHash32(request.input_hash),
    putU32(inputBytes),
    putU32(maxOutputBytes)
  ]);
  const body = computeDomainHash('octra:resource_compute_request', encoded);
  if (!hasFuel) return body;
  const fuel = parseJsonU32(request.fuel_limit, 'fuel limit');
  if (fuel === 0 || fuel > 2000000000) throw new Error('resource compute fuel refused');
  const metered = computeDomainHash('octra:compute_request_fuel', Buffer.concat([body, putU32(fuel)]));
  if (!hasGuest) return metered;
  const bytes = parseJsonU32(request.guest_bytes, 'guest bytes');
  if (bytes < 65536 || bytes > 67108864 || bytes % 65536 !== 0) {
    throw new Error('resource compute pages refused');
  }
  const paged = computeDomainHash('octra:compute_request_guest', Buffer.concat([metered, putU32(bytes)]));
  if (!hasMemory) return paged;
  const memory = parseJsonU32(request.memory_bytes, 'memory bytes');
  if (memory === 0 || memory > 2147483648) throw new Error('resource compute memory refused');
  const scoped = computeDomainHash('octra:compute_request_memory', Buffer.concat([paged, putU32(memory)]));
  if (!hasPrice) return scoped;
  const price = parseDecimalU64(request.unit_price, 'unit price');
  const cap = parseDecimalU64(request.fee_cap, 'fee cap');
  if (price === 0n || cap === 0n || cap > INT64_MAX || price > cap / BigInt(fuel)) {
    throw new Error('resource compute fee limit refused');
  }
  return computeDomainHash('octra:compute_request_fee', Buffer.concat([scoped, putU64(price), putU64(cap)]));
}

export function resourceComputeSelectionHash(selection) {
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) {
    throw new Error('resource compute selection fields differ');
  }
  const hasOfferId = Object.hasOwn(selection, 'offer_id');
  const expectedFields = hasOfferId
    ? ['challenge', 'members', 'offer_id', 'root', 'target_epoch']
    : ['challenge', 'members', 'root', 'target_epoch'];
  const memberFields = [
    'evidence_root', 'executor_root', 'graph_root', 'model_root',
    'node_id', 'program_root', 'score'
  ];
  if (!exactFields(selection, expectedFields)
      || !Array.isArray(selection.members)
      || selection.members.length === 0
      || selection.members.length > 64) {
    throw new Error('resource compute selection fields differ');
  }
  const parts = [];
  if (hasOfferId) parts.push(putHash32(selection.offer_id));
  parts.push(
    putU64(parseDecimalU64(selection.target_epoch, 'selection epoch')),
    putHash32(selection.challenge),
    putU32(selection.members.length)
  );
  for (const member of selection.members) {
    if (!exactFields(member, memberFields) || typeof member.node_id !== 'string') {
      throw new Error('resource compute member fields differ');
    }
    parts.push(
      putString(member.node_id),
      putHash32(member.graph_root),
      putHash32(member.model_root),
      putHash32(member.program_root),
      putHash32(member.executor_root),
      putHash32(member.evidence_root),
      putHash32(member.score)
    );
  }
  return computeDomainHash('octra:resource_compute_selection', Buffer.concat(parts));
}

export function resourceComputeVoteHash(vote) {
  const fields = [
    'node_id', 'operations', 'output_bytes', 'output_hash', 'request_id',
    'signature', 'steps', 'trace_root'
  ];
  if (!exactFields(vote, fields)
      || typeof vote.node_id !== 'string'
      || typeof vote.signature !== 'string') {
    throw new Error('resource compute vote fields differ');
  }
  const outputBytes = parseJsonU32(vote.output_bytes, 'vote output bytes');
  const steps = parseDecimalU64(vote.steps, 'vote steps');
  const operations = parseDecimalU64(vote.operations, 'vote operations');
  if (outputBytes === 0 || steps === 0n || operations === 0n) {
    throw new Error('resource compute vote counters differ');
  }
  const encoded = Buffer.concat([
    putHash32(vote.request_id),
    putString(vote.node_id),
    putHash32(vote.output_hash),
    putHash32(vote.trace_root),
    putU32(outputBytes),
    putU64(steps),
    putU64(operations)
  ]);
  return computeDomainHash('octra:resource_compute_vote', encoded);
}

export function resourceComputeVoteId(vote) {
  const voteHash = resourceComputeVoteHash(vote);
  const sig = decodeBase64Strict(vote.signature, 64, 'vote signature');
  return computeDomainHash('octra:resource_compute_vote_id', Buffer.concat([voteHash, sig]));
}

export function resourceComputeValidatorMap(proof) {
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)
      || !Array.isArray(proof.validators)
      || proof.validators.length === 0
      || proof.validators.length > 256) {
    throw new Error('validator set proof differs');
  }
  const weighted = Boolean(proof.weighted);
  const expectedRow = weighted ? ['address', 'pubkey', 'weight'] : ['address', 'pubkey'];
  const map = new Map();
  const seenPubs = new Set();
  for (const row of proof.validators) {
    if (!exactFields(row, expectedRow)
        || typeof row.address !== 'string'
        || typeof row.pubkey !== 'string') {
      throw new Error('validator set row differs');
    }
    const pubRaw = decodeBase64Strict(row.pubkey, 32, 'validator pubkey');
    const weight = weighted ? parseDecimalWeight(row.weight, 'validator weight') : 1n;
    if (!row.address || weight <= 0n
        || deriveAddressFromPub(pubRaw) !== row.address
        || map.has(row.address)
        || seenPubs.has(row.pubkey)) {
      throw new Error('validator set identity differs');
    }
    seenPubs.add(row.pubkey);
    map.set(row.address, {
      address: row.address,
      public_key_b64: row.pubkey,
      public_key_raw: pubRaw,
      weight
    });
  }
  return map;
}

export function resourceComputeValidatorSetPayload(proof, validators = null) {
  const vmap = validators || resourceComputeValidatorMap(proof);
  const weighted = Boolean(proof.weighted);
  const n = parseJsonU32(proof.n, 'validator count');
  const f = parseJsonU32(proof.f, 'fault count');
  const quorum = parseJsonU32(proof.quorum, 'validator quorum');
  const expectedF = n === 0 ? 0 : Math.floor((n - 1) / 3);
  const expectedQuorum = n === 0 ? 0 : (n < 4 ? n : n - expectedF);
  if (n !== vmap.size || f !== expectedF || quorum !== expectedQuorum) {
    throw new Error('validator set arithmetic differs');
  }
  const sorted = [...vmap.values()].sort((a, b) => asciiCmp(a.address, b.address));
  let total = 0n;
  for (const v of sorted) total += v.weight;
  const quorumWeight = (total * 2n) / 3n + 1n;
  if (weighted) {
    if (parseDecimalWeight(proof.total_weight, 'total weight') !== total
        || parseDecimalWeight(proof.quorum_weight, 'quorum weight') !== quorumWeight) {
      throw new Error('validator weight arithmetic differs');
    }
  }
  const parts = [putU32(n), putU32(f), putU32(quorum)];
  if (weighted) {
    parts.push(putString(total.toString()), putString(quorumWeight.toString()));
  }
  parts.push(putU32(sorted.length));
  for (const v of sorted) {
    parts.push(putString(v.address), v.public_key_raw);
    if (weighted) parts.push(putString(v.weight.toString()));
  }
  if (proof.authors !== undefined && proof.authors !== null) {
    const authors = proof.authors;
    if (!weighted || !exactFields(authors, ['height', 'validators'])) {
      throw new Error('author proof context differs');
    }
    const height = parseDecimalU64(authors.height, 'author height');
    if (height > INT64_MAX) throw new Error('author height exceeds limit');
    const authorMap = resourceComputeValidatorMap({ weighted: true, validators: authors.validators });
    const authorSorted = [...authorMap.values()].sort((a, b) => asciiCmp(a.address, b.address));
    const voterPubHexes = new Set(sorted.map((v) => v.public_key_raw.toString('hex')));
    parts.push(putString('octra:relief_authors'), putU64(height), putU32(authorSorted.length));
    for (const entry of authorSorted) {
      if (vmap.has(entry.address) || voterPubHexes.has(entry.public_key_raw.toString('hex'))) {
        throw new Error('author overlaps validator set');
      }
      parts.push(
        putString(entry.address),
        Buffer.concat([putU32(entry.public_key_raw.length), entry.public_key_raw]),
        putString(entry.weight.toString())
      );
    }
  }
  return Buffer.concat(parts);
}

export function resourceComputeValidatorSetHash(proof, validators = null, domain = null) {
  const payload = resourceComputeValidatorSetPayload(proof, validators);
  const weighted = Boolean(proof.weighted);
  const useDomain = domain || (weighted ? 'octra:consensus_validator_set:v2' : 'octra:consensus_validator_set:v1');
  return computeDomainHash(useDomain, payload);
}

export function verifyValidatorSetProof(proof, { expectedChainId = '', expectedValidatorSetHash = '' } = {}) {
  if (!proof || typeof proof !== 'object' || Array.isArray(proof)) {
    throw new Error('validator set proof differs');
  }
  const validators = resourceComputeValidatorMap(proof);
  const payload = resourceComputeValidatorSetPayload(proof, validators);
  const weighted = Boolean(proof.weighted);
  const domains = weighted
    ? ['octra:consensus_validator_set:v2', 'octra:validator_set:weights']
    : ['octra:consensus_validator_set:v1', 'octra:validator_set:members'];
  const reported = typeof proof.validator_set_hash === 'string' ? proof.validator_set_hash : '';
  if (!HASH32_RE.test(reported)) throw new Error('validator set root differs');
  let matchedDomain = '';
  for (const dom of domains) {
    if (computeDomainHash(dom, payload).toString('hex') === reported) {
      matchedDomain = dom;
      break;
    }
  }
  if (!matchedDomain) throw new Error('validator set root differs');
  if (expectedValidatorSetHash && reported !== expectedValidatorSetHash) {
    throw new Error('validator set root does not match pinned trust anchor');
  }
  if (typeof proof.chain_id !== 'string' || !proof.chain_id) {
    throw new Error('validator set proof missing chain_id');
  }
  if (expectedChainId && proof.chain_id !== expectedChainId) {
    throw new Error('validator set proof chain_id differs');
  }
  return {
    validators,
    validator_set_hash: reported,
    validator_set_domain: matchedDomain,
    chain_id: proof.chain_id
  };
}

export function resourceComputeCertificateHash(certificate) {
  const parts = [
    putHash32(certificate.request_id),
    putHash32(certificate.output_hash),
    putHash32(certificate.trace_root),
    putU32(parseJsonU32(certificate.output_bytes, 'certificate output bytes')),
    putU64(parseDecimalU64(certificate.steps, 'certificate steps')),
    putU64(parseDecimalU64(certificate.operations, 'certificate operations')),
    putString(parseDecimalWeight(certificate.signed_weight, 'signed weight').toString()),
    putU32(certificate.signers.length)
  ];
  for (const signer of certificate.signers) {
    parts.push(
      putString(signer.node_id),
      putString(parseDecimalWeight(signer.weight, 'signer weight').toString()),
      putHash32(signer.vote_id)
    );
  }
  return computeDomainHash('octra:resource_compute_certificate', Buffer.concat(parts));
}

export function extractComputeText(outputJson) {
  if (typeof outputJson !== 'string') return String(outputJson ?? '');
  const trimmed = outputJson.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === 'string') return parsed;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const key of ['text', 'output', 'response', 'content', 'reply', 'answer', 'result']) {
        if (typeof parsed[key] === 'string' && parsed[key].trim()) return parsed[key];
      }
      const choiceText = parsed.choices?.[0]?.message?.content ?? parsed.choices?.[0]?.text;
      if (typeof choiceText === 'string' && choiceText.trim()) return choiceText;
    }
    return JSON.stringify(parsed, null, 2);
  } catch {
    return trimmed;
  }
}

export function verifyResourceComputeFinished(response, proof, rawIntent, options = {}) {
  if (!HASH32_RE.test(options.expectedValidatorSetHash || '')) throw new Error('trusted validator set hash required');
  const intent = normalizeComputeIntent(rawIntent);
  if (!response || typeof response !== 'object' || Array.isArray(response)
      || response.status !== 'finished'
      || !response.request || !response.selection || !response.certificate
      || typeof response.output_json !== 'string') {
    throw new Error('resource compute response differs');
  }
  const verifiedProof = verifyValidatorSetProof(proof, {
    expectedChainId: intent.chain_id,
    expectedValidatorSetHash: options.expectedValidatorSetHash || ''
  });
  const { validators, validator_set_hash: validatorSetHash, validator_set_domain: validatorSetDomain } = verifiedProof;

  const request = response.request;
  const requestId = resourceComputeRequestHash(request).toString('hex');
  const inputHashHex = resourceComputeInputHash(intent.method_name, intent.params_json).toString('hex');
  const inputBytes = Buffer.byteLength(intent.method_name, 'utf8') + Buffer.byteLength(intent.params_json, 'utf8');
  if (request.chain_id !== intent.chain_id
      || request.circle_id !== intent.circle_id
      || parseDecimalU64(request.model_epoch, 'model epoch') !== intent.model_epoch
      || request.model_state_root !== intent.model_state_root
      || request.graph_root !== intent.graph_root
      || request.model_root !== intent.model_root
      || request.program_root !== intent.program_root
      || request.executor_root !== intent.executor_root
      || request.caller !== intent.caller
      || request.session_id !== intent.session_id
      || !Object.hasOwn(request, 'fuel_limit')
      || parseJsonU32(request.fuel_limit, 'fuel limit') !== intent.fuel_limit
      || !Object.hasOwn(request, 'guest_bytes')
      || parseJsonU32(request.guest_bytes, 'guest bytes') !== intent.guest_bytes
      || !Object.hasOwn(request, 'memory_bytes')
      || parseJsonU32(request.memory_bytes, 'memory bytes') !== intent.memory_bytes
      || !Object.hasOwn(request, 'unit_price') || !Object.hasOwn(request, 'fee_cap')
      || parseDecimalU64(request.unit_price, 'unit price') !== intent.unit_price
      || parseDecimalU64(request.fee_cap, 'fee cap') !== intent.fee_cap
      || parseDecimalU64(request.expires_epoch, 'expires epoch') > intent.valid_until
      || parseDecimalU64(request.sequence, 'sequence') !== intent.sequence
      || request.input_hash !== inputHashHex
      || parseJsonU32(request.input_bytes, 'input bytes') !== inputBytes
      || parseJsonU32(request.max_output_bytes, 'output bytes') !== intent.max_output_bytes
      || request.validator_set_root !== validatorSetHash) {
    throw new Error('resource compute request binding differs');
  }

  const selection = response.selection;
  const selectionHashHex = resourceComputeSelectionHash(selection).toString('hex');
  if (selection.root !== selectionHashHex
      || request.selection_root !== selection.root
      || parseDecimalU64(selection.target_epoch, 'selection epoch') !== parseDecimalU64(request.epoch_id, 'request epoch')) {
    throw new Error('resource compute selection root differs');
  }

  const selected = new Set();
  for (const member of selection.members) {
    const nodeId = member.node_id;
    const validator = validators.get(nodeId);
    if (!validator || selected.has(nodeId)
        || member.graph_root !== intent.graph_root
        || member.model_root !== intent.model_root
        || member.program_root !== intent.program_root
        || member.executor_root !== intent.executor_root) {
      throw new Error('resource compute selected member differs');
    }
    selected.add(nodeId);
  }

  // The response cannot shrink the owner-pinned quorum by reporting a smaller selection.
  const signerFloor = validators.size - Math.floor((validators.size - 1) / 3);
  const totalWeight = Array.from(validators.values()).reduce((sum, validator) => sum + validator.weight, 0n);
  const weightFloor = (totalWeight * 2n) / 3n + 1n;
  const certificate = response.certificate;
  const certFields = [
    'operations', 'output_bytes', 'output_hash', 'request_id', 'root',
    'signed_weight', 'signer_count', 'signers', 'steps', 'trace_root', 'votes'
  ];
  if (!exactFields(certificate, certFields)
      || !Array.isArray(certificate.signers)
      || !Array.isArray(certificate.votes)
      || certificate.signers.length !== certificate.votes.length
      || certificate.signers.length < signerFloor
      || parseJsonU32(certificate.signer_count, 'signer count') !== certificate.signers.length
      || certificate.request_id !== requestId) {
    throw new Error('resource compute certificate fields differ');
  }

  const outputBuf = Buffer.from(response.output_json, 'utf8');
  const outputHashHex = computeDomainHash('octra:resource_compute_output', outputBuf).toString('hex');
  const certOutputBytes = parseJsonU32(certificate.output_bytes, 'certificate output bytes');
  const fuelUsed = parseDecimalU64(certificate.steps, 'certificate steps');
  if (fuelUsed === 0n || fuelUsed > BigInt(intent.fuel_limit)) {
    throw new Error('resource compute fuel exceeds signed limit');
  }
  if (certOutputBytes !== outputBuf.length
      || certOutputBytes > intent.max_output_bytes
      || certificate.output_hash !== outputHashHex) {
    throw new Error('resource compute output binding differs');
  }

  const voters = new Set();
  const voteIds = new Map();
  let signedWeight = 0n;
  let prevNode = '';
  for (const vote of certificate.votes) {
    const voteHash = resourceComputeVoteHash(vote);
    const nodeId = vote.node_id;
    const validator = validators.get(nodeId);
    if (!validator
        || !selected.has(nodeId)
        || voters.has(nodeId)
        || (prevNode && asciiCmp(nodeId, prevNode) <= 0)
        || vote.request_id !== requestId
        || vote.output_hash !== certificate.output_hash
        || vote.trace_root !== certificate.trace_root
        || parseJsonU32(vote.output_bytes, 'vote output bytes') !== certOutputBytes
        || vote.steps !== certificate.steps
        || vote.operations !== certificate.operations) {
      throw new Error('resource compute vote binding differs');
    }
    decodeBase64Strict(vote.signature, 64, 'vote signature');
    if (!verifyEd25519(validator.public_key_b64, voteHash, vote.signature)) {
      throw new Error('resource compute vote signature refused');
    }
    voters.add(nodeId);
    prevNode = nodeId;
    signedWeight += validator.weight;
    voteIds.set(nodeId, resourceComputeVoteId(vote).toString('hex'));
  }

  if (signedWeight < weightFloor
      || parseDecimalWeight(certificate.signed_weight, 'signed weight') !== signedWeight) {
    throw new Error('resource compute certificate weight differs');
  }

  prevNode = '';
  for (const signer of certificate.signers) {
    if (!exactFields(signer, ['node_id', 'vote_id', 'weight'])
        || typeof signer.node_id !== 'string') {
      throw new Error('resource compute signer fields differ');
    }
    const nodeId = signer.node_id;
    const validator = validators.get(nodeId);
    const expectedVoteId = voteIds.get(nodeId);
    if (!validator
        || !expectedVoteId
        || (prevNode && asciiCmp(nodeId, prevNode) <= 0)
        || signer.vote_id !== expectedVoteId
        || parseDecimalWeight(signer.weight, 'signer weight') !== validator.weight) {
      throw new Error('resource compute signer binding differs');
    }
    prevNode = nodeId;
  }

  const certHashHex = resourceComputeCertificateHash(certificate).toString('hex');
  if (certificate.root !== certHashHex) {
    throw new Error('resource compute certificate root differs');
  }

  const maximum = intent.unit_price * BigInt(intent.fuel_limit);
  const used = intent.unit_price * fuelUsed;
  if (!response.quote
      || !exactFields(response.quote, ['used', 'unused'])
      || parseDecimalU64(response.quote.used, 'quote used') !== used
      || parseDecimalU64(response.quote.unused, 'quote unused') !== maximum - used) {
    throw new Error('resource compute quote differs');
  }

  let parsedOutput = null;
  try { parsedOutput = JSON.parse(response.output_json); } catch {}
  return {
    ok: true,
    verified: true,
    request_id: requestId,
    circle_id: intent.circle_id,
    method_name: intent.method_name,
    output_json: response.output_json,
    parsed_output: parsedOutput,
    text: extractComputeText(response.output_json),
    quote: {
      unit_price: intent.unit_price.toString(),
      fee_cap: intent.fee_cap.toString(),
      fuel_limit: intent.fuel_limit,
      fuel_used: fuelUsed.toString(),
      used: used.toString(),
      unused: (maximum - used).toString()
    },
    certificate: {
      root: certHashHex,
      signer_count: certificate.signer_count,
      selected_count: selected.size,
      signed_weight: signedWeight.toString(),
      weight_floor: weightFloor.toString(),
      steps: certificate.steps,
      operations: certificate.operations,
      output_bytes: certOutputBytes
    },
    selection: {
      root: selectionHashHex,
      offer_id: selection.offer_id || null,
      target_epoch: selection.target_epoch,
      member_count: selection.members.length
    },
    validator_set: {
      hash: validatorSetHash,
      domain: validatorSetDomain
    }
  };
}

export function validateComputeSpec(spec) {
  if (!spec || typeof spec !== 'object') throw new Error('compute model specification required');
  const circleId = String(spec.circle_id || spec.circleId || '').trim();
  const methodName = String(spec.method_name || spec.methodName || spec.method || '').trim();
  if (!CIRCLE_RE.test(circleId)) throw new Error('valid circle ID (oct...) required');
  if (!methodName || Buffer.byteLength(methodName, 'utf8') > 64) {
    throw new Error('compute method name (1..64 bytes) required');
  }
  const roots = {
    graph_root: String(spec.graph_root || spec.graphRoot || '').trim(),
    model_root: String(spec.model_root || spec.modelRoot || '').trim(),
    program_root: String(spec.program_root || spec.programRoot || '').trim(),
    executor_root: String(spec.executor_root || spec.executorRoot || '').trim()
  };
  for (const [k, v] of Object.entries(roots)) {
    if (!HASH32_RE.test(v)) throw new Error(`valid 64-char lowercase hex ${k} required`);
  }
  const fuelLimit = parseJsonU32(Number(spec.fuel_limit ?? spec.fuelLimit ?? DEFAULT_COMPUTE_LIMITS.fuel_limit), 'fuel_limit');
  const guestBytes = parseJsonU32(Number(spec.guest_bytes ?? spec.guestBytes ?? DEFAULT_COMPUTE_LIMITS.guest_bytes), 'guest_bytes');
  const memoryBytes = parseJsonU32(Number(spec.memory_bytes ?? spec.memoryBytes ?? DEFAULT_COMPUTE_LIMITS.memory_bytes), 'memory_bytes');
  const maxOutputBytes = parseJsonU32(Number(spec.max_output_bytes ?? spec.maxOutputBytes ?? DEFAULT_COMPUTE_LIMITS.max_output_bytes), 'max_output_bytes');
  const unitPrice = toBigIntField(spec.unit_price ?? spec.unitPrice ?? DEFAULT_COMPUTE_LIMITS.unit_price, 'unit_price');
  const feeCap = toBigIntField(spec.fee_cap ?? spec.feeCap ?? (unitPrice * BigInt(fuelLimit)), 'fee_cap');
  if (fuelLimit === 0 || fuelLimit > 2000000000) throw new Error('fuel_limit must be 1..2000000000');
  if (guestBytes < 65536 || guestBytes > 67108864 || guestBytes % 65536 !== 0) {
    throw new Error('guest_bytes must be a multiple of 65536 in 65536..67108864');
  }
  if (memoryBytes === 0 || memoryBytes > 2147483648) throw new Error('memory_bytes must be 1..2147483648');
  if (maxOutputBytes === 0 || maxOutputBytes > 262144) throw new Error('max_output_bytes must be 1..262144');
  if (unitPrice <= 0n || feeCap <= 0n || feeCap > INT64_MAX || unitPrice > feeCap / BigInt(fuelLimit)) {
    throw new Error('fee_cap must cover unit_price * fuel_limit and fit int64');
  }
  const paramsJson = typeof spec.params_json === 'string'
    ? spec.params_json
    : JSON.stringify(spec.params ?? []);
  if (Buffer.byteLength(paramsJson, 'utf8') > 65536) {
    throw new Error('compute params_json exceeds 65536 bytes');
  }
  return {
    circle_id: circleId,
    method_name: methodName,
    params_json: paramsJson,
    ...roots,
    unit_price: unitPrice.toString(),
    fee_cap: feeCap.toString(),
    fuel_limit: fuelLimit,
    guest_bytes: guestBytes,
    memory_bytes: memoryBytes,
    max_output_bytes: maxOutputBytes,
    max_quote: (unitPrice * BigInt(fuelLimit)).toString(),
    label: String(spec.label || spec.name || '').trim(),
    expected_validator_set_hash: String(spec.expected_validator_set_hash || spec.expectedValidatorSetHash || '').trim()
  };
}

export function parseComputeModelConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  try {
    const spec = validateComputeSpec(raw);
    const tpl = typeof raw.params_template === 'string' ? raw.params_template : '';
    return { ...spec, params_template: tpl };
  } catch {
    return null;
  }
}

export function buildModelPromptParams(promptText, template = '') {
  const text = String(promptText ?? '');
  if (!template) return JSON.stringify([text]);
  if (typeof template === 'string' && template.includes('{{prompt}}')) {
    const replaced = template.replaceAll('{{prompt}}', JSON.stringify(text).slice(1, -1));
    JSON.parse(replaced);
    return replaced;
  }
  return JSON.stringify([text]);
}

async function fetchNodeHead(rpc) {
  const res = await rpc.call('node_status', []);
  if (res?.error || !res?.result) {
    throw new Error(`node_status failed: ${JSON.stringify(res?.error || res)}`);
  }
  const st = res.result;
  const epoch = st.head_epoch ?? st.current_epoch ?? st.epoch;
  const stateRoot = String(st.state_root || '');
  if (epoch === undefined || epoch === null || !HASH32_RE.test(stateRoot)) {
    throw new Error('node_status missing head_epoch or state_root');
  }
  return { epoch: toBigIntField(epoch, 'head_epoch'), state_root: stateRoot };
}

export async function runResourceCompute({
  rpc,
  signer,
  circleId,
  methodName,
  params = [],
  paramsJson = undefined,
  graphRoot,
  modelRoot,
  programRoot,
  executorRoot,
  unitPrice = DEFAULT_COMPUTE_LIMITS.unit_price,
  feeCap = undefined,
  fuelLimit = DEFAULT_COMPUTE_LIMITS.fuel_limit,
  guestBytes = DEFAULT_COMPUTE_LIMITS.guest_bytes,
  memoryBytes = DEFAULT_COMPUTE_LIMITS.memory_bytes,
  maxOutputBytes = DEFAULT_COMPUTE_LIMITS.max_output_bytes,
  validEpochs = DEFAULT_COMPUTE_LIMITS.valid_epochs,
  sessionId = '',
  sequence = 0n,
  expectedValidatorSetHash = '',
  pollIntervalMs = 500,
  maxPolls = 240,
  signal = null,
  onStatus = null
}) {
  if (!rpc || !signer) throw new Error('RPC and signer required for resource compute');
  const spec = validateComputeSpec({
    circle_id: circleId,
    method_name: methodName,
    params,
    params_json: paramsJson,
    graph_root: graphRoot,
    model_root: modelRoot,
    program_root: programRoot,
    executor_root: executorRoot,
    unit_price: unitPrice,
    fee_cap: feeCap,
    fuel_limit: fuelLimit,
    guest_bytes: guestBytes,
    memory_bytes: memoryBytes,
    max_output_bytes: maxOutputBytes,
    expected_validator_set_hash: expectedValidatorSetHash
  });

  if (!HASH32_RE.test(spec.expected_validator_set_hash)) throw new Error('configure an independently trusted --validator-set-hash before compute');
  const expectedChainId = Object.hasOwn(NETWORKS, rpc.network) && NETWORKS[rpc.network].chain_id;
  if (!expectedChainId) throw new Error('select a supported network before compute');
  onStatus?.({ phase: 'proof', detail: 'fetching validator set proof' });
  const [head, proofRes] = await Promise.all([
    fetchNodeHead(rpc),
    rpc.call('octra_validatorSetProof', [])
  ]);
  if (proofRes?.error || !proofRes?.result) {
    throw new Error(`octra_validatorSetProof failed: ${JSON.stringify(proofRes?.error || proofRes)}`);
  }
  const proof = proofRes.result;
  const verifiedProof = verifyValidatorSetProof(proof, {
    expectedChainId,
    expectedValidatorSetHash: spec.expected_validator_set_hash
  });

  const useSessionId = HASH32_RE.test(sessionId) ? sessionId : crypto.randomBytes(32).toString('hex');
  const validUntil = head.epoch + toBigIntField(validEpochs, 'valid_epochs');
  const { intent, params: submitParams } = buildSignedResourceComputeParams({
    chain_id: verifiedProof.chain_id,
    circle_id: spec.circle_id,
    model_epoch: head.epoch,
    model_state_root: head.state_root,
    graph_root: spec.graph_root,
    model_root: spec.model_root,
    program_root: spec.program_root,
    executor_root: spec.executor_root,
    caller: signer.address,
    caller_public_key: signer.pubB64,
    session_id: useSessionId,
    sequence,
    valid_until: validUntil,
    fuel_limit: spec.fuel_limit,
    guest_bytes: spec.guest_bytes,
    memory_bytes: spec.memory_bytes,
    unit_price: spec.unit_price,
    fee_cap: spec.fee_cap,
    method_name: spec.method_name,
    params_json: spec.params_json,
    max_output_bytes: spec.max_output_bytes
  }, signer);

  onStatus?.({ phase: 'submit', detail: 'submitting signed compute intent' });
  const sub = await rpc.call('octra_circleComputeSubmit', [submitParams], 1);
  if (sub?.error) {
    if (sub.error.code === -32601) {
      throw new Error('this RPC endpoint does not expose octra_circleComputeSubmit (currently available on devnet RPC)');
    }
    throw new Error(`octra_circleComputeSubmit failed: ${sub.error.data || sub.error.message || JSON.stringify(sub.error)}`);
  }
  const subResult = sub?.result || {};
  const jobId = String(subResult.job_id || '');
  const nodeId = String(subResult.node_id || '');
  if (subResult.status === 'refused') {
    throw new Error(`compute job refused: ${subResult.reason || subResult.error || 'refused by node'}`);
  }
  if (subResult.status === 'finished') {
    let finalProof = proof;
    if (subResult.request?.validator_set_root && subResult.request.validator_set_root !== verifiedProof.validator_set_hash) {
      const fresh = await rpc.call('octra_validatorSetProof', []);
      if (fresh?.result) finalProof = fresh.result;
    }
    return verifyResourceComputeFinished(subResult, finalProof, intent, {
      expectedValidatorSetHash: spec.expected_validator_set_hash
    });
  }
  if (!HASH32_RE.test(jobId) || !nodeId) {
    throw new Error(`unexpected octra_circleComputeSubmit response: ${JSON.stringify(subResult)}`);
  }

  for (let attempt = 1; attempt <= maxPolls; attempt++) {
    onStatus?.({ phase: 'poll', attempt, job_id: jobId, node_id: nodeId, detail: `waiting for quorum certificate (${attempt})` });
    await sleep(pollIntervalMs, signal);
    const readHead = await fetchNodeHead(rpc);
    const readParams = buildSignedComputeRead({
      chain_id: verifiedProof.chain_id,
      node_id: nodeId,
      caller: signer.address,
      public_key: signer.pubB64,
      job_id: jobId,
      epoch_id: readHead.epoch,
      expires_epoch: readHead.epoch + DEFAULT_COMPUTE_LIMITS.read_ttl_epochs
    }, signer);
    const poll = await rpc.call('octra_circleComputeStatus', [readParams], 2);
    if (poll?.error) {
      throw new Error(`octra_circleComputeStatus failed: ${poll.error.data || poll.error.message || JSON.stringify(poll.error)}`);
    }
    const st = poll?.result || {};
    if (st.status === 'waiting') continue;
    if (st.status === 'refused') {
      throw new Error(`compute job refused: ${st.reason || st.error || 'refused by committee'}`);
    }
    if (st.status === 'finished') {
      onStatus?.({ phase: 'verify', job_id: jobId, detail: 'verifying validator quorum certificate' });
      let finalProof = proof;
      if (st.request?.validator_set_root && st.request.validator_set_root !== verifiedProof.validator_set_hash) {
        const fresh = await rpc.call('octra_validatorSetProof', []);
        if (fresh?.result) finalProof = fresh.result;
      }
      return verifyResourceComputeFinished(st, finalProof, intent, {
        expectedValidatorSetHash: spec.expected_validator_set_hash
      });
    }
    throw new Error(`unexpected octra_circleComputeStatus response: ${JSON.stringify(st)}`);
  }
  throw new Error(`compute job ${jobId.slice(0, 12)} timed out after ${maxPolls} polls`);
}
