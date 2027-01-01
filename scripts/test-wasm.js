#!/usr/bin/env node
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WASM_BYTES = fs.readFileSync(path.join(ROOT, 'dist', 'agent-cloud.wasm'));
const WASM_MOD = new WebAssembly.Module(WASM_BYTES);

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function mkAddr(seed) {
  let n = BigInt(seed) + 1n;
  let out = '';
  for (let i = 0; i < 44; i++) {
    out += B58[Number((n * 31n + BigInt(i * 17 + 7)) % 58n)];
    n = (n * 1103515245n + 12345n) & 0xffffffffffffffffn;
  }
  return 'oct' + out;
}

const OWNER = mkAddr(1);
const AGENT_A = mkAddr(2);
const AGENT_B = mkAddr(3);
const OUTSIDER = mkAddr(4);
const CHILD = mkAddr(999);

const SALT1 = '0123456789abcdef0123456789abcdef';
const SALT2 = 'fedcba9876543210fedcba9876543210';
const PW1 = 'PW1:' + 'A'.repeat(64);
const PW2 = 'PW1:' + 'B'.repeat(64);
const MEMBER_WRAP = 'W2:' + 'C'.repeat(88) + ':' + 'D'.repeat(124) + ':' + 'E'.repeat(44) + ':' + 'F'.repeat(88);
const VAULT1 = 'V2:' + 'E'.repeat(120);
const PK1 = 'F'.repeat(88);
const ct = (ep, ch = 'X') => `E2E3:${ep}:` + ch.repeat(48);
const SLOT1 = 'a'.repeat(32);
const SLOT2 = 'b'.repeat(32);

function encodeReq(method, params = []) {
  const mBuf = Buffer.from(method, 'utf8');
  const parts = [Buffer.from('OCWR1'), Buffer.alloc(2), mBuf, Buffer.alloc(2)];
  parts[1].writeUInt16BE(mBuf.length, 0);
  parts[3].writeUInt16BE(params.length, 0);
  for (const p of params) {
    if (p === null || p === undefined) {
      parts.push(Buffer.from([0, 0, 0, 0, 0]));
    } else if (typeof p === 'boolean') {
      parts.push(Buffer.from([p ? 2 : 1, 0, 0, 0, 0]));
    } else if (typeof p === 'number' || typeof p === 'bigint') {
      const b = Buffer.from(String(p), 'utf8');
      const h = Buffer.alloc(5);
      h[0] = 3;
      h.writeUInt32BE(b.length, 1);
      parts.push(h, b);
    } else {
      const b = Buffer.from(String(p), 'utf8');
      const h = Buffer.alloc(5);
      h[0] = 4;
      h.writeUInt32BE(b.length, 1);
      parts.push(h, b);
    }
  }
  return Buffer.concat(parts);
}

function encodeRes(tag, payload = Buffer.alloc(0)) {
  const b = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const h = Buffer.alloc(10);
  h.write('OCWS1', 0);
  h[5] = tag;
  h.writeUInt32BE(b.length, 6);
  return Buffer.concat([h, b]);
}

function decodeRes(buf) {
  if (buf.length < 10 || buf.subarray(0, 5).toString() !== 'OCWS1') return null;
  const tag = buf[5];
  const len = buf.readUInt32BE(6);
  const body = buf.subarray(10, 10 + len);
  if (tag === 0) return null;
  if (tag === 1) return false;
  if (tag === 2) return true;
  if (tag === 3) return Number(body.toString('utf8'));
  return body.toString('utf8');
}

function decodeReq(buf) {
  const mlen = buf.readUInt16BE(5);
  let off = 7;
  const method = buf.subarray(off, off + mlen).toString('utf8');
  off += mlen;
  const pcnt = buf.readUInt16BE(off);
  off += 2;
  const params = [];
  for (let i = 0; i < pcnt; i++) {
    const tag = buf[off];
    const len = buf.readUInt32BE(off + 1);
    off += 5;
    params.push({ tag, val: buf.subarray(off, off + len).toString('utf8') });
    off += len;
  }
  return { method, params };
}

class MockHost {
  constructor() {
    this.kv = new Map();
    this.epoch = 1000;
    this.events = [];
    this.spawnReturn = CHILD;
  }

  run(isView, caller, method, params = []) {
    const kvSnap = new Map(this.kv);
    const evSnap = this.events.length;
    let resp = Buffer.alloc(0);
    let mem = null;
    const self = this;
    const readBuf = (p, l) => Buffer.from(new Uint8Array(mem.buffer, p, l));
    const writeBuf = (p, buf) => new Uint8Array(mem.buffer, p, buf.length).set(buf);

    const inst = new WebAssembly.Instance(WASM_MOD, {
      octra: {
        host_response_reset() {
          resp = Buffer.alloc(0);
          return 0;
        },
        host_response_write(p, l) {
          resp = Buffer.concat([resp, readBuf(p, l)]);
          return 0;
        },
        host_response_finish() {
          return 0;
        },
        host_kv_get_len(kp, kl) {
          const v = self.kv.get(readBuf(kp, kl).toString('latin1'));
          return v ? v.length : -1;
        },
        host_kv_get(kp, kl, op, oc) {
          const v = self.kv.get(readBuf(kp, kl).toString('latin1'));
          if (!v || v.length > oc) return -1;
          writeBuf(op, v);
          return v.length;
        },
        host_kv_put(kp, kl, vp, vl) {
          if (isView) return -1;
          self.kv.set(readBuf(kp, kl).toString('latin1'), Buffer.from(readBuf(vp, vl)));
          return 0;
        },
        host_kv_del(kp, kl) {
          if (isView) return -1;
          self.kv.delete(readBuf(kp, kl).toString('latin1'));
          return 0;
        },
        host_epoch() {
          return BigInt(self.epoch);
        },
        host_caller_len() {
          return Buffer.byteLength(caller, 'utf8');
        },
        host_caller_read(op, oc) {
          const b = Buffer.from(caller, 'utf8');
          if (b.length > oc) return -1;
          writeBuf(op, b);
          return b.length;
        },
        host_emit_event(tp, tl, dp, dl) {
          self.events.push({ topic: readBuf(tp, tl).toString('utf8'), data: readBuf(dp, dl).toString('utf8') });
          return 0;
        },
        host_circle_invoke(rp, rl, op, oc) {
          const req = decodeReq(readBuf(rp, rl));
          if (req.method === 'circle_spawn') {
            JSON.parse(req.params[0].val);
            const out = encodeRes(4, self.spawnReturn);
            if (out.length > oc) return -1;
            writeBuf(op, out);
            return out.length;
          }
          return -1;
        }
      }
    });
    mem = inst.exports.memory;
    const req = encodeReq(method, params);
    const ptr = inst.exports.octra_alloc(req.length);
    writeBuf(ptr, req);
    const code = isView ? inst.exports.octra_query(ptr, req.length) : inst.exports.octra_update(ptr, req.length);
    if (code !== 0) {
      this.kv = kvSnap;
      this.events.length = evSnap;
    }
    return { code, raw: resp, value: decodeRes(resp) };
  }

  manifest() {
    let resp = Buffer.alloc(0);
    let mem = null;
    const inst = new WebAssembly.Instance(WASM_MOD, {
      octra: {
        host_response_reset() {
          resp = Buffer.alloc(0);
          return 0;
        },
        host_response_write(p, l) {
          resp = Buffer.concat([resp, Buffer.from(new Uint8Array(mem.buffer, p, l))]);
          return 0;
        },
        host_response_finish() {
          return 0;
        },
        host_kv_get_len() {
          return -1;
        },
        host_kv_get() {
          return -1;
        },
        host_kv_put() {
          return -1;
        },
        host_kv_del() {
          return -1;
        },
        host_epoch() {
          return 0n;
        },
        host_caller_len() {
          return 0;
        },
        host_caller_read() {
          return 0;
        },
        host_emit_event() {
          return 0;
        },
        host_circle_invoke() {
          return -1;
        }
      }
    });
    mem = inst.exports.memory;
    assert.equal(inst.exports.octra_manifest(0, 0), 0);
    return JSON.parse(resp.toString('utf8'));
  }

  update(caller, method, params = []) {
    return this.run(false, caller, method, params);
  }
  view(method, params = []) {
    return this.run(true, '', method, params);
  }
  viewJson(method, params = []) {
    const r = this.view(method, params);
    assert.equal(r.code, 0, `${method} failed with ${r.code}`);
    return JSON.parse(r.value);
  }
}

test('manifest exposes all methods and wasm binary is compact', () => {
  assert.ok(WASM_BYTES.length <= 26000, `wasm size ${WASM_BYTES.length} > 26000`);
  const m = new MockHost().manifest();
  const names = new Set(m.methods.map(x => x.name));
  for (const req of [
    'get_meta',
    'get_epoch_keys',
    'get_vault',
    'get_member',
    'get_members',
    'get_context',
    'get_contexts',
    'get_handoff',
    'get_handoffs',
    'get_handoff_notes',
    'get_blob',
    'get_secret',
    'get_secrets',
    'init',
    'register_vault',
    'set_member',
    'set_profile',
    'set_member_keys',
    'update_pw_wraps',
    'rotate_key_epoch',
    'put_context',
    'create_handoff',
    'claim_handoff',
    'add_handoff_note',
    'complete_handoff',
    'put_blob',
    'put_secret',
    'set_read_only',
    'spawn_next',
    'seal_next',
    'import_member',
    'import_handoff'
  ]) {
    assert.ok(names.has(req), `missing method ${req}`);
  }
});

test('init enforces E2E3, PW1 wrap, single-init, and vault registration', () => {
  const h = new MockHost();
  assert.equal(h.update(OWNER, 'init', ['plaintext meta', SALT1, PW1]).code, 133);
  assert.equal(h.update(OWNER, 'init', [ct(2), SALT1, PW1]).code, 134);
  assert.equal(h.update(OWNER, 'init', [ct(1), SALT1, 'plainwrap']).code, 111);
  assert.equal(h.update(OWNER, 'init', [ct(1), SALT1, PW1, '', 1, PK1, ct(1)]).code, 0);
  assert.equal(h.update(OUTSIDER, 'init', [ct(1), SALT1, PW1]).code, 110);

  const meta = h.viewJson('get_meta');
  assert.equal(meta.version, 'octracloud-wasm/1.3');
  assert.equal(meta.initialized, true);
  assert.equal(meta.key_epoch, 1);
  assert.equal(meta.owner, OWNER);
  assert.equal(meta.salt, SALT1);

  assert.equal(h.update(OUTSIDER, 'register_vault', ['owner', VAULT1]).code, 104);
  assert.equal(h.update(OWNER, 'register_vault', ['owner', 'badvault']).code, 118);
  assert.equal(h.update(OWNER, 'register_vault', ['owner', VAULT1]).code, 0);

  const vByHandle = h.viewJson('get_vault', ['OWNER']);
  assert.equal(vByHandle.exists, true);
  assert.equal(vByHandle.addr, OWNER);
  assert.equal(vByHandle.vault, VAULT1);

  const ek = h.viewJson('get_epoch_keys', [OWNER]);
  assert.equal(ek.key_epoch, 1);
  assert.equal(ek.allowed, true);
  assert.equal(ek.pw_wraps.length, 1);
  assert.equal(ek.pw_wraps[0].wrap, PW1);
});

test('strict E2E3 context CRUD with CAS conflict protection and allowlist gate', () => {
  const h = new MockHost();
  assert.equal(h.update(OWNER, 'init', [ct(1), SALT1, PW1]).code, 0);
  assert.equal(h.update(OWNER, 'set_member', [AGENT_A, 1, 0, PK1, ct(1)]).code, 0);

  assert.equal(h.update(OUTSIDER, 'put_context', [SLOT1, 0, 0, ct(1)]).code, 104);
  assert.equal(h.update(AGENT_A, 'put_context', [SLOT1, 0, 0, 'plaintext context']).code, 133);
  assert.equal(h.update(AGENT_A, 'put_context', [SLOT1, 0, 0, ct(2)]).code, 134);
  assert.equal(h.update(AGENT_A, 'put_context', ['not-hex-slot!', 0, 0, ct(1)]).code, 141);

  const r1 = h.update(AGENT_A, 'put_context', [SLOT1, 0, 1, ct(1, 'A')]);
  assert.equal(r1.code, 0);
  assert.equal(r1.value, 1);

  assert.equal(h.update(OWNER, 'put_context', [SLOT1, 0, 0, ct(1, 'B')]).code, 145);
  assert.equal(h.update(OWNER, 'put_context', [SLOT1, 9, 0, ct(1, 'B')]).code, 145);
  assert.equal(h.update(OWNER, 'put_context', [SLOT1, 1, 1, ct(1, 'B')]).code, 0);
  assert.equal(h.update(AGENT_A, 'put_context', [SLOT1, -1, 0, ct(1, 'C')]).code, 0);

  const byTag = h.viewJson('get_context', [SLOT1]);
  assert.equal(byTag.cid, 1);
  assert.equal(byTag.rev, 3);
  assert.equal(byTag.author, AGENT_A);
  assert.equal(byTag.last_editor, AGENT_A);
  assert.equal(byTag.payload, ct(1, 'C'));

  const byId = h.viewJson('get_context', ['1']);
  assert.equal(byId.slot_tag, SLOT1);

  assert.equal(h.update(OWNER, 'put_context', [SLOT2, 0, 2, ct(1, 'D')]).code, 0);
  assert.equal(h.viewJson('get_contexts', [1, 20, 0]).contexts.length, 1);
  assert.equal(h.viewJson('get_contexts', [1, 20, 1]).contexts.length, 2);
});

test('handoff lifecycle: create, claim, lease lock, expiry takeover, notes, complete, release', () => {
  const h = new MockHost();
  assert.equal(h.update(OWNER, 'init', [ct(1), SALT1, PW1]).code, 0);
  assert.equal(h.update(OWNER, 'set_member', [AGENT_A, 1, 0]).code, 0);
  assert.equal(h.update(OWNER, 'set_member', [AGENT_B, 1, 0]).code, 0);

  assert.equal(h.update(AGENT_A, 'create_handoff', [2, 0, 'plain handoff']).code, 133);
  const c1 = h.update(AGENT_A, 'create_handoff', [2, 0, ct(1, 'H')]);
  assert.equal(c1.code, 0);
  assert.equal(c1.value, 1);

  const cl = h.update(AGENT_A, 'claim_handoff', [1, 50, ct(1, 'N')]);
  assert.equal(cl.code, 0);
  assert.equal(cl.value, 1050);

  assert.equal(h.update(AGENT_B, 'claim_handoff', [1, 50]).code, 152);
  assert.equal(h.update(AGENT_A, 'claim_handoff', [1, 100]).code, 0);

  h.epoch = 1200;
  assert.equal(h.viewJson('get_handoff', [1]).lease_expired, true);
  assert.equal(h.viewJson('get_handoffs', [0, 1, 20]).handoffs.length, 1);
  assert.equal(h.update(AGENT_B, 'claim_handoff', [1, 100]).code, 0);

  const n2 = h.update(AGENT_B, 'add_handoff_note', [1, ct(1, 'P')]);
  assert.equal(n2.code, 0);
  assert.equal(n2.value, 2);
  const notes = h.viewJson('get_handoff_notes', [1, 0, 20]);
  assert.equal(notes.total, 2);
  assert.equal(notes.notes.length, 2);

  assert.equal(h.update(AGENT_B, 'complete_handoff', [1, 0, '']).code, 0);
  let hf = h.viewJson('get_handoff', [1]);
  assert.equal(hf.status, 0);
  assert.equal(hf.claimer, '');

  assert.equal(h.update(AGENT_A, 'claim_handoff', [1, 50]).code, 0);
  assert.equal(h.update(AGENT_B, 'complete_handoff', [1, 2, ct(1, 'R')]).code, 155);
  assert.equal(h.update(AGENT_A, 'complete_handoff', [1, 2, ct(1, 'R')]).code, 0);
  hf = h.viewJson('get_handoff', [1]);
  assert.equal(hf.status, 2);
  assert.equal(hf.result, ct(1, 'R'));
  assert.equal(h.update(AGENT_B, 'claim_handoff', [1, 50]).code, 151);
});

test('key rotation, member revocation, password re-wrap, blobs, and rollover', () => {
  const h = new MockHost();
  assert.equal(h.update(OWNER, 'init', [ct(1), SALT1, PW1]).code, 0);
  assert.equal(h.update(OWNER, 'set_member', [AGENT_A, 1, 0, PK1, '']).code, 0);
  assert.equal(h.update(OWNER, 'set_member', [AGENT_B, 1, 0, PK1, '']).code, 0);
  assert.equal(
    h.update(OWNER, 'set_member_keys', [1, `${OWNER} ${MEMBER_WRAP}\n${AGENT_A} ${MEMBER_WRAP}\n${AGENT_B} ${MEMBER_WRAP}`])
      .value,
    3
  );

  const rot = h.update(OWNER, 'rotate_key_epoch', [AGENT_B, PW2, MEMBER_WRAP, ct(2)]);
  assert.equal(rot.code, 0);
  assert.equal(rot.value, 2);

  assert.equal(h.update(AGENT_B, 'put_context', [SLOT1, 0, 0, ct(2)]).code, 103);
  assert.equal(h.update(AGENT_A, 'put_context', [SLOT1, 0, 0, ct(1)]).code, 134);
  assert.equal(h.update(AGENT_A, 'put_context', [SLOT1, 0, 0, ct(2)]).code, 0);

  const rw = h.update(OWNER, 'update_pw_wraps', [SALT2, `1 ${PW2}\n2 ${PW1}`]);
  assert.equal(rw.code, 0);
  assert.equal(rw.value, 2);
  const ek = h.viewJson('get_epoch_keys', [AGENT_B]);
  assert.equal(ek.salt, SALT2);
  assert.equal(ek.allowed, false);
  assert.equal(ek.pw_wraps.length, 2);
  assert.equal(ek.member_wraps.length, 1);

  assert.equal(h.update(AGENT_A, 'put_blob', ['plain']).code, 133);
  const b1 = h.update(AGENT_A, 'put_blob', [ct(2, 'Z')]);
  assert.equal(b1.code, 0);
  assert.equal(b1.value, 1);
  assert.equal(h.viewJson('get_blob', [1]).payload, ct(2, 'Z'));

  assert.equal(h.update(AGENT_A, 'spawn_next', ['AAAA'.repeat(10)]).code, 190);
  assert.equal(h.update(OWNER, 'spawn_next', [WASM_BYTES.toString('base64')]).value, CHILD);
  assert.equal(h.update(OWNER, 'seal_next', [CHILD]).value, CHILD);
  assert.equal(h.update(AGENT_A, 'put_context', [SLOT2, 0, 0, ct(2)]).code, 101);
});

test('secrets vault enforces E2E3, CAS, admin guards for wallets & agent-readable, and metadata-only listing', () => {
  const h = new MockHost();
  assert.equal(h.update(OWNER, 'init', [ct(1), SALT1, PW1]).code, 0);
  assert.equal(h.update(OWNER, 'set_member', [AGENT_A, 1, 0, PK1, ct(1)]).code, 0);

  const SEC1 = '1'.repeat(32);
  const SEC2 = '2'.repeat(32);

  assert.equal(h.update(OUTSIDER, 'put_secret', [SEC1, 0, 0, 0, 0, ct(1), ct(1)]).code, 104);
  assert.equal(h.update(OWNER, 'put_secret', [SEC1, 0, 0, 0, 0, 'plain-meta', ct(1)]).code, 133);
  assert.equal(h.update(OWNER, 'put_secret', [SEC1, 0, 0, 0, 0, ct(1), 'plain-secret']).code, 133);
  assert.equal(h.update(AGENT_A, 'put_secret', [SEC1, 0, 2, 0, 0, ct(1), ct(1)]).code, 190);
  assert.equal(h.update(AGENT_A, 'put_secret', [SEC1, 0, 0, 2, 0, ct(1), ct(1)]).code, 190);

  const read = (method, args) => {
    const result = h.run(true, OWNER, method, args);
    assert.equal(result.code, 0);
    return JSON.parse(result.value);
  };
  assert.equal(h.update(OWNER, 'put_secret', [SEC1, 0, 2, 0, 0, ct(1), ct(1)]).code, 190);
  const s1 = h.update(OWNER, 'put_secret', [SEC1, 0, 2, 0, 0, ct(1, 'M'), ct(1, 'V'), 2]);
  assert.equal(s1.code, 0);
  assert.equal(s1.value, 1);

  assert.equal(h.update(AGENT_A, 'put_secret', [SEC1, 1, 0, 0, 0, ct(1), ct(1)]).code, 190);
  assert.equal(h.update(OWNER, 'put_secret', [SEC1, 0, 2, 0, 0, ct(1), ct(1), 2]).code, 145);
  assert.equal(h.update(OWNER, 'put_secret', [SEC1, 1, 2, 0, 0, ct(1, 'N'), ct(1, 'W'), 2]).code, 0);

  assert.equal(h.update(OWNER, 'put_secret', [SEC2, 0, 0, 2, 0, ct(1, 'P'), ct(1, 'Q'), 2]).code, 0);

  const listed = read('get_secrets', [1, 20, 0, -1]);
  assert.equal(listed.total, 2);
  assert.equal(listed.secrets.length, 2);
  assert.equal('secret_payload' in listed.secrets[0], false);
  assert.equal(listed.secrets[0].meta_payload, ct(1, 'P'));

  const walletsOnly = read('get_secrets', [1, 20, 0, 2]);
  assert.equal(walletsOnly.secrets.length, 1);
  assert.equal(walletsOnly.secrets[0].sid, 1);

  for (const role of [0, 1]) {
    assert.equal(h.update(OWNER, 'set_member', [AGENT_A, 1, role, PK1, ct(1)]).code, 0);
    assert.equal(h.run(true, AGENT_A, 'get_secret', [SEC1]).code, 190);
    assert.equal(h.run(true, AGENT_A, 'get_secrets', []).code, 190);
    assert.equal(h.update(AGENT_A, 'put_secret', [SEC2, 1, 0, 2, 0, ct(1), ct(1), 2]).code, 190);
  }
  assert.equal(h.view('get_secret', [SEC1]).code, 190);
  const full = read('get_secret', [SEC1]);
  assert.equal(full.rev, 2);
  assert.equal(full.meta_payload, ct(1, 'N'));
  assert.equal(full.secret_payload, ct(1, 'W'));
});

test('write_seq increments on mutations, conditional seal_next rejects stale sequence, and import_handoff preserves active claim', () => {
  const h = new MockHost();
  assert.equal(h.update(OWNER, 'init', [ct(1), SALT1, PW1]).code, 0);
  assert.equal(h.update(OWNER, 'set_member', [AGENT_A, 1, 0, PK1, ct(1)]).code, 0);

  const seq0 = h.viewJson('get_meta').write_seq;
  assert.ok(seq0 >= 2);
  assert.equal(h.update(AGENT_A, 'put_context', [SLOT1, 0, 0, ct(1, 'A')]).code, 0);
  const seq1 = h.viewJson('get_meta').write_seq;
  assert.equal(seq1, seq0 + 1);

  assert.equal(h.update(AGENT_A, 'import_handoff', [1, 2, 1, 1500, OWNER, AGENT_A, ct(1, 'H'), '']).code, 190);
  assert.equal(h.update(OWNER, 'import_handoff', [1, 2, 1, 1500, OWNER, AGENT_A, 'plaintext', '']).code, 133);
  const imp = h.update(OWNER, 'import_handoff', [1, 2, 1, 1500, OWNER, AGENT_A, ct(1, 'H'), '']);
  assert.equal(imp.code, 0);
  assert.equal(imp.value, 1);

  const hf = h.viewJson('get_handoff', [1]);
  assert.equal(hf.status, 1);
  assert.equal(hf.priority, 2);
  assert.equal(hf.ctx_cid, 1);
  assert.equal(hf.author, OWNER);
  assert.equal(hf.claimer, AGENT_A);
  assert.equal(hf.lease_until, 1500);

  const seqNow = h.viewJson('get_meta').write_seq;
  assert.equal(h.update(OWNER, 'seal_next', [CHILD, seqNow - 1]).code, 232);
  assert.equal(h.viewJson('get_meta').archived, false);
  assert.equal(h.update(OWNER, 'seal_next', [CHILD, seqNow]).code, 0);
  assert.equal(h.viewJson('get_meta').archived, true);
});
