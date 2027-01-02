import test from 'node:test';
import assert from 'node:assert/strict';
import { ProtocolError, ValidationError } from '../lib/errors.js';
import {
  FrameLineReader,
  LEGACY_LOCK_PROTOCOL,
  MAX_FRAME_BYTES,
  OP_SCHEMAS,
  SESSION_PROTOCOL,
  buildErrorResponse,
  buildLegacyLockEnvelope,
  buildOkResponse,
  buildProgressFrame,
  buildRequestEnvelope,
  decodeFrameLine,
  encodeFrame,
  isLegacyLockResponse,
  validateOpParams,
  validateRequestEnvelope,
  validateResponseEnvelope
} from '../lib/wire-protocol.js';

const TIERS = {
  public: ['ping'],
  shared: [
    'status',
    'balance',
    'ctx_list',
    'ctx_get',
    'ctx_put',
    'handoff_list',
    'handoff_get',
    'handoff_create',
    'handoff_claim',
    'handoff_note',
    'handoff_status',
    'secret_list',
    'secret_get',
    'secret_put',
    'wallet_list',
    'wallet_balance',
    'wallet_tokens',
    'wallet_history',
    'chain_call',
    'wallet_propose_tx',
    'wallet_propose_sign',
    'wallet_propose_privacy',
    'compute_propose',
    'wallet_proposals',
    'intent_run',
    'docs_query'
  ],
  owner: [
    'lock',
    'circle_info',
    'circle_view',
    'workspace_record',
    'ctx_raw',
    'cron_record_run',
    'member_list',
    'member_add',
    'profile_update',
    'sync_keys',
    'encrypted_balance',
    'stealth_scan',
    'privacy_exec',
    'chat_clear',
    'wallet_create',
    'wallet_import',
    'wallet_add_watch',
    'compute_model_get',
    'wallet_approve',
    'wallet_reject',
    'withdraw'
  ]
};
const OPS = Object.values(TIERS).flat();

function expectError(fn, ErrorType, code) {
  assert.throws(fn, err => {
    assert.ok(err instanceof ErrorType, `${err?.constructor?.name} should be ${ErrorType.name}`);
    assert.equal(err.code, code);
    return true;
  });
}

function validValue(type) {
  if (['str', 'largeStr', 'signStr', 'nonEmptyStr', 'shortStr', 'nullableStr'].includes(type)) return 'text';
  if (type === 'bool') return true;
  if (['int', 'posInt'].includes(type)) return 1;
  if (type === 'nonNegInt') return 0;
  if (['num', 'nullableNum'].includes(type)) return 1.5;
  if (type === 'arr' || type === 'tokenArr' || type === 'rpcParams') return [];
  if (['obj', 'nullableObj'].includes(type)) return type === 'obj' ? {} : null;
  if (type === 'strOrArr') return ['text'];
  if (type === 'strOrNum') return '1';
  if (type === 'nullableInt') return null;
  if (type === 'sessionId') return 'session-id';
  if (type === 'authToken') return 'owner-token';
  throw new Error(`unknown test schema type ${type}`);
}

function paramsFor(op, all = false) {
  const params = {};
  for (const [key, spec] of Object.entries(OP_SCHEMAS[op].params)) {
    if (all || spec.required) params[key] = validValue(spec.type);
  }
  return params;
}

function request(op = 'ping', params = {}) {
  return { v: SESSION_PROTOCOL, req_id: 'req-1', op, params };
}

function expectProtocol(raw) {
  expectError(() => validateRequestEnvelope(raw), ProtocolError, 'ERR_PROTOCOL');
}

function expectValidation(raw) {
  expectError(() => validateRequestEnvelope(raw), ValidationError, 'ERR_VALIDATION');
}

test('schema covers every dispatched operation with exact authentication tiers', () => {
  assert.equal(OPS.length, 48);
  assert.deepEqual(Object.keys(OP_SCHEMAS).sort(), OPS.slice().sort());
  for (const [auth, ops] of Object.entries(TIERS)) {
    for (const op of ops) assert.equal(OP_SCHEMAS[op].auth, auth, op);
  }
  assert.equal(TIERS.shared.length, 26);
  assert.equal(TIERS.owner.length, 21);
});

test('minimal and fully populated valid envelopes pass for every operation', () => {
  for (const op of OPS) {
    const minimal = validateRequestEnvelope(request(op, paramsFor(op)));
    assert.equal(minimal.op, op);
    assert.equal(minimal.v, SESSION_PROTOCOL);
    const allParams = paramsFor(op, true);
    const full = validateRequestEnvelope({ ...request(op, allParams), session_id: 'session-id', owner_token: 'owner-token' });
    assert.deepEqual(full.params, allParams);
    assert.doesNotThrow(() => buildRequestEnvelope({ req_id: 1, op, params: allParams }));
  }
});

test('request versions, operations, request IDs, and top-level keys are strict', () => {
  for (const v of [1, 2, 3, 5, undefined, null, '4', true]) expectProtocol({ ...request(), v });
  for (const op of ['unknown', '__proto__', 'constructor', 'toString', '', null, 3]) {
    expectProtocol(request(op));
  }
  for (const req_id of ['', 'x'.repeat(129), -1, 1.5, NaN, Infinity, null, true, {}]) {
    expectProtocol({ ...request(), req_id });
  }
  for (const key of ['extra', 'id', 'password', 'constructor']) {
    expectProtocol({ ...request(), [key]: 'bad' });
  }
  expectProtocol(JSON.parse('{"v":3,"req_id":"r","op":"ping","params":{},"__proto__":{"polluted":true}}'));
  expectProtocol([]);
  expectProtocol(null);
  const nullProto = Object.create(null);
  Object.assign(nullProto, request());
  expectProtocol(nullProto);
  assert.equal({}.polluted, undefined);
});

test('parameter keys, required fields, null params, and auth fields are enforced', () => {
  for (const op of OPS) {
    expectValidation(request(op, { ...paramsFor(op), unexpected: true }));
    for (const [key, spec] of Object.entries(OP_SCHEMAS[op].params)) {
      if (!spec.required) continue;
      const params = paramsFor(op, true);
      delete params[key];
      expectValidation(request(op, params));
    }
  }
  expectValidation({ ...request(), params: null });
  expectValidation({ ...request(), params: [] });
  expectValidation({ ...request(), session_id: 3 });
  expectValidation({ ...request(), session_id: 'x'.repeat(129) });
  for (const owner_token of ['', 'x'.repeat(513), 3, null]) {
    expectValidation({ ...request(), owner_token });
  }
  expectValidation(request('ping', JSON.parse('{"__proto__":{"polluted":true}}')));
  expectValidation(request('ping', Object.create(null)));
});

test('every declared parameter rejects an incompatible JSON type', () => {
  const wrong = {
    str: 1,
    largeStr: 1,
    signStr: 1,
    nonEmptyStr: 1,
    shortStr: 1,
    bool: 'true',
    int: '1',
    posInt: '1',
    nonNegInt: '0',
    num: '1',
    arr: {},
    tokenArr: {},
    rpcParams: {},
    obj: [],
    strOrArr: {},
    strOrNum: {},
    nullableNum: '1',
    nullableInt: '1',
    nullableStr: 1,
    nullableObj: [],
    sessionId: 1,
    authToken: 1
  };
  for (const op of OPS) {
    for (const [key, spec] of Object.entries(OP_SCHEMAS[op].params)) {
      const params = { ...paramsFor(op, true), [key]: wrong[spec.type] };
      expectValidation(request(op, params));
    }
  }
});

test('parameter string, array, integer, and finite-number bounds are enforced', () => {
  const cases = [
    ['ctx_put', 'title', 'x'.repeat(512 * 1024 + 1)],
    ['ctx_put', 'body', 'x'.repeat(3 * 1024 * 1024 + 1)],
    ['wallet_propose_sign', 'message', 'x'.repeat(16 * 1024 + 1)],
    ['circle_info', 'circleId', '   '],
    ['chain_call', 'chain', 'x'.repeat(257)],
    ['circle_view', 'params', Array.from({ length: 4097 }, () => 1)],
    ['wallet_tokens', 'tokens', Array.from({ length: 65 }, (_, i) => `0x${String(i).padStart(40, '0')}`)],
    ['wallet_tokens', 'tokens', [123]],
    ['chain_call', 'params', ['x'.repeat(65537)]],
    ['chain_call', 'params', Array.from({ length: 257 }, () => 1)],
    ['ctx_list', 'page', 0],
    ['ctx_list', 'page', 1.5],
    ['ctx_list', 'page', Number.MAX_SAFE_INTEGER + 1],
    ['stealth_scan', 'from_epoch', -1],
    ['wallet_propose_tx', 'max_fee_gwei', NaN],
    ['wallet_propose_tx', 'max_fee_gwei', Infinity],
    ['ctx_put', 'expectedRev', 1.5],
    ['handoff_create', 'refs', [1]],
    ['handoff_create', 'refs', Array.from({ length: 513 }, () => 'x')],
    ['withdraw', 'amount', 'x'.repeat(129)],
    ['sync_keys', 'session_id', 'x'.repeat(129)],
    ['sync_keys', 'owner_token', ''],
    ['sync_keys', 'owner_token', 'x'.repeat(513)]
  ];
  assert.doesNotThrow(() =>
    validateRequestEnvelope(
      request('workspace_record', { ...paramsFor('workspace_record'), source: 'x'.repeat(2 * 1024 * 1024) })
    )
  );
  assert.doesNotThrow(() =>
    validateRequestEnvelope(request('ctx_put', { ...paramsFor('ctx_put'), body: 'x'.repeat(2 * 1024 * 1024) }))
  );
  for (const [op, key, value] of cases) expectValidation(request(op, { ...paramsFor(op, true), [key]: value }));
  const nullProfile = Object.create(null);
  expectValidation(request('profile_update', { profile: nullProfile }));
});

test('sync_keys rejects passwords and progress is restricted to workspace_record', () => {
  for (const password of ['secret', null, 0, false]) {
    expectValidation(request('sync_keys', { password }));
  }
  for (const op of ['ping', 'ctx_put']) expectValidation({ ...request(op, paramsFor(op, true)), progress: true });
  for (const progress of [1, 'true', null, {}]) expectValidation({ ...request(), progress });
  const allowed = validateRequestEnvelope({
    ...request('workspace_record', { action: 'capacity', options: {} }),
    progress: true
  });
  assert.equal(allowed.progress, true);
  assert.doesNotThrow(() =>
    buildRequestEnvelope({ req_id: 'r', op: 'workspace_record', params: { action: 'capacity' }, progress: true })
  );
  assert.equal(validateRequestEnvelope({ ...request(), progress: false }).progress, false);
});

test('response versions, request IDs, frame kinds, and exact keys are enforced', () => {
  const ok = buildOkResponse('r', { value: 1 });
  assert.deepEqual(validateResponseEnvelope(ok, 'r'), { kind: 'ok', result: { value: 1 } });
  const failure = buildErrorResponse('r', new ValidationError('bad'));
  assert.deepEqual(validateResponseEnvelope(failure, 'r'), { kind: 'error', error: { code: 'ERR_VALIDATION', message: 'bad' } });
  for (const v of [1, 2, 3, 5, undefined, null, '4']) {
    expectError(() => validateResponseEnvelope({ ...ok, v }, 'r'), ProtocolError, 'ERR_PROTOCOL');
  }
  for (const req_id of ['other', 1, null, undefined]) {
    expectError(() => validateResponseEnvelope({ ...ok, req_id }, 'r'), ProtocolError, 'ERR_PROTOCOL');
  }
  const badFrames = [
    { ...ok, extra: true },
    { ...ok, error: { code: 'E', message: 'bad' } },
    { ...failure, result: null },
    { ...failure, extra: true },
    { ...failure, error: { code: 'E', message: 'bad', extra: true } },
    { ...failure, error: Object.create(null) },
    { ...failure, error: { code: 1, message: 'bad' } },
    { ...failure, error: { code: 'E' } },
    { v: SESSION_PROTOCOL, req_id: 'r', ok: true, result: null, progress: { confirmed: 1, stage: 'context', part: 1, total: 1 } },
    { v: SESSION_PROTOCOL, req_id: 'r' },
    { v: SESSION_PROTOCOL, req_id: 'r', ok: 'true' }
  ];
  for (const raw of badFrames) {
    expectError(() => validateResponseEnvelope(raw, 'r', { allowProgress: true }), ProtocolError, 'ERR_PROTOCOL');
  }
  expectError(() => validateResponseEnvelope(Object.create(null), 'r'), ProtocolError, 'ERR_PROTOCOL');
});

test('progress frames require valid stages, counters, and exact payload keys', () => {
  const progress = buildProgressFrame('r', { confirmed: 1, stage: 'context', part: 1, total: 2 });
  assert.deepEqual(validateResponseEnvelope(progress, 'r', { allowProgress: true }), {
    kind: 'progress',
    progress: { confirmed: 1, stage: 'context', part: 1, total: 2 }
  });
  assert.equal(
    validateResponseEnvelope(buildProgressFrame('r', { confirmed: 128, stage: 'handoff', part: 128, total: 128 }), 'r', {
      allowProgress: true
    }).kind,
    'progress'
  );
  expectError(() => validateResponseEnvelope(progress, 'r'), ProtocolError, 'ERR_PROTOCOL');
  const invalid = [
    { confirmed: 0, stage: 'context', part: 1, total: 1 },
    { confirmed: 129, stage: 'context', part: 1, total: 1 },
    { confirmed: 1.5, stage: 'context', part: 1, total: 1 },
    { confirmed: 1, stage: 'other', part: 1, total: 1 },
    { confirmed: 1, stage: 'context', part: 0, total: 1 },
    { confirmed: 1, stage: 'context', part: 2, total: 1 },
    { confirmed: 1, stage: 'context', part: 1, total: 0 },
    { confirmed: 1, stage: 'context', part: 1, total: 129 },
    { confirmed: 1, stage: 'context', part: 1.5, total: 2 },
    { confirmed: 1, stage: 'context', part: 1, total: 2, extra: true }
  ];
  for (const payload of invalid) {
    expectError(
      () => validateResponseEnvelope(buildProgressFrame('r', payload), 'r', { allowProgress: true }),
      ProtocolError,
      'ERR_PROTOCOL'
    );
  }
  for (const payload of [null, [], 'progress', Object.create(null)]) {
    expectError(
      () => validateResponseEnvelope(buildProgressFrame('r', payload), 'r', { allowProgress: true }),
      ProtocolError,
      'ERR_PROTOCOL'
    );
  }
  expectError(
    () => validateResponseEnvelope({ ...progress, extra: true }, 'r', { allowProgress: true }),
    ProtocolError,
    'ERR_PROTOCOL'
  );
});

test('legacy v2 lock envelopes accept only matching successful cleanup responses', () => {
  assert.equal(LEGACY_LOCK_PROTOCOL, 2);
  assert.deepEqual(buildLegacyLockEnvelope('legacy'), { id: 'legacy', v: 2, op: 'lock', params: {} });
  assert.deepEqual(buildLegacyLockEnvelope(0), { id: 0, v: 2, op: 'lock', params: {} });
  for (const id of ['', 'x'.repeat(129), -1, 1.5, null, {}]) {
    expectError(() => buildLegacyLockEnvelope(id), ValidationError, 'ERR_VALIDATION');
  }
  assert.equal(isLegacyLockResponse({ id: 'r', ok: true }, 'r'), true);
  assert.equal(isLegacyLockResponse({ req_id: 'r', ok: true }, 'r'), true);
  assert.equal(isLegacyLockResponse({ id: 'other', ok: true }, 'r'), false);
  assert.equal(isLegacyLockResponse({ id: 'r', ok: false }, 'r'), false);
  assert.equal(isLegacyLockResponse(Object.create(null), 'r'), false);
});

function jsonWithBytes(size) {
  const prefix = '{"data":"';
  const suffix = '"}';
  return prefix + 'x'.repeat(size - Buffer.byteLength(prefix + suffix, 'utf8')) + suffix;
}

test('frame encoding and decoding allow exactly MAX_FRAME_BYTES and reject one byte more before parsing', () => {
  const exact = jsonWithBytes(MAX_FRAME_BYTES);
  assert.equal(Buffer.byteLength(exact, 'utf8'), MAX_FRAME_BYTES);
  const payload = JSON.parse(exact);
  const encoded = encodeFrame(payload);
  assert.equal(Buffer.byteLength(encoded, 'utf8'), MAX_FRAME_BYTES + 1);
  assert.deepEqual(decodeFrameLine(Buffer.from(exact)), payload);
  const reader = new FrameLineReader();
  const lines = reader.push(Buffer.from(exact + '\n'));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].length, MAX_FRAME_BYTES);
  const oversized = jsonWithBytes(MAX_FRAME_BYTES + 1);
  const originalParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => {
    parseCalls++;
    return originalParse(...args);
  };
  try {
    expectError(() => decodeFrameLine(oversized), ProtocolError, 'ERR_PROTOCOL');
    expectError(() => encodeFrame(JSON.parse(oversized)), ProtocolError, 'ERR_PROTOCOL');
    assert.equal(parseCalls, 1);
  } finally {
    JSON.parse = originalParse;
  }
});

test('FrameLineReader enforces byte limits across chunks and oversized unterminated frames', () => {
  const exact = jsonWithBytes(MAX_FRAME_BYTES);
  const reader = new FrameLineReader();
  const split = Math.floor(MAX_FRAME_BYTES / 2);
  assert.deepEqual(reader.push(Buffer.from(exact.slice(0, split))), []);
  const lines = reader.push(Buffer.from(exact.slice(split) + '\n'));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].length, MAX_FRAME_BYTES);
  assert.throws(() => new FrameLineReader().push(Buffer.alloc(MAX_FRAME_BYTES + 1, 97)), ProtocolError);
  const incremental = new FrameLineReader();
  assert.deepEqual(incremental.push(Buffer.alloc(MAX_FRAME_BYTES, 97)), []);
  expectError(() => incremental.push(Buffer.from('x')), ProtocolError, 'ERR_PROTOCOL');
  const rocket = new FrameLineReader(4);
  assert.deepEqual(rocket.push(Buffer.from('🚀')), []);
  assert.equal(rocket.push(Buffer.from('\n')).length, 1);
  expectError(() => new FrameLineReader(3).push(Buffer.from('🚀')), ProtocolError, 'ERR_PROTOCOL');
});

test('FrameLineReader reassembles split UTF-8 and emits multiple frames per chunk', () => {
  const payloads = [
    { text: '🚀 launch', id: 1 },
    { text: '東京 東京', id: 2 },
    { text: 'привет мир', id: 3 },
    { text: 'partial 🚀 東京 привет', id: 4 }
  ];
  const stream = Buffer.from(payloads.map(value => JSON.stringify(value) + '\n').join(''), 'utf8');
  const reader = new FrameLineReader();
  const lines = [];
  const widths = [1, 2, 5, 3, 8, 13, 1, 21];
  for (let offset = 0, i = 0; offset < stream.length; i++) {
    const end = Math.min(stream.length, offset + widths[i % widths.length]);
    lines.push(...reader.push(stream.subarray(offset, end)));
    offset = end;
  }
  assert.deepEqual(
    lines.map(line => decodeFrameLine(line)),
    payloads
  );
  assert.deepEqual(
    new FrameLineReader().push(stream).map(line => decodeFrameLine(line)),
    payloads
  );
});

test('validateOpParams strips undefined fields but rejects unknown operations and malformed objects', () => {
  const result = validateOpParams('ctx_put', { slot: 'slot', title: undefined });
  assert.deepEqual(result.params, { slot: 'slot' });
  expectError(() => validateOpParams('missing', {}), ProtocolError, 'ERR_PROTOCOL');
  expectError(() => validateOpParams('ping', null), ValidationError, 'ERR_VALIDATION');
});
