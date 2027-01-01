import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

import { installFastOfflineScrypt } from './mock-scrypt.js';
installFastOfflineScrypt();
const hasGit = spawnSync('git', ['--version']).status === 0;
const gitTest = hasGit ? test : test.skip;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-check-'));
process.env.HOME = process.env.OCTRA_HOME = process.env.OCTRA_CLOUD_HOME = home;
process.env.OCTRA_SOCK = process.env.OCTRA_CLOUD_SOCK = path.join(home, 'session.sock');
globalThis.fetch = async () => {
  throw Error('offline fixture');
};
const local = name => import(pathToFileURL(path.resolve('lib', name + '.js')));
const { AgentCloudClient } = await local('client');
const { Rpc, Signer } = await local('rpc');
const { generateWallet, generatePassphrase } = await local('crypto');
const { previewHandoff, importHandoffMarkdown, readHandoffMarkdown } = await local('records');
const { parseHandoffMarkdown } = await local('handoff-markdown');
const { circleCapacity } = await local('circle-storage');
const { checkoutNote, createCheckout, gitWorkspace, refreshCheckout, syncCheckout, fetchGit } = await local('git-checkout');
const { workspaceOperation } = await local('workspace-ops');
const { gitReviewCode, gitHead } = await local('git-store');
const { startSessionServer, sessionCall, lockLegacySession } = await local('session');
const { saveEntry, searchRecords, shareNote } = await local('work-journal');
const { checkoutFiles } = await local('workspace-ops');
const { recordActions } = await local('actions');
const { readWasmBytes } = await local('fs-safe');
const { createActions } = await local('actions');
const { commands, demoWorkspace } = await local('workspace');
const { buildCloudBriefing } = await local('agents');
const wasmBytes = readWasmBytes(path.resolve('dist/agent-cloud.wasm'));
const WASM_MOD = new WebAssembly.Module(wasmBytes);
const rpcUrl = 'https://offline.invalid';
const CHILD = 'oct' + 'C'.repeat(44);
const modes = ({ privacy_class, browser_mode, resource_mode }) => ({ privacy_class, browser_mode, resource_mode });

function encodeReq(method, params = []) {
  const mBuf = Buffer.from(method, 'utf8');
  const parts = [Buffer.from('OCWR1'), Buffer.alloc(2), mBuf, Buffer.alloc(2)];
  parts[1].writeUInt16BE(mBuf.length, 0);
  parts[3].writeUInt16BE(params.length, 0);
  for (const p of params) {
    if (p === null || p === undefined) parts.push(Buffer.from([0, 0, 0, 0, 0]));
    else if (typeof p === 'boolean') parts.push(Buffer.from([p ? 2 : 1, 0, 0, 0, 0]));
    else if (typeof p === 'number' || typeof p === 'bigint') {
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
    this.spawnReturn = CHILD;
  }

  run(isView, caller, method, params = []) {
    const kvSnap = new Map(this.kv);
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
        host_emit_event() {
          return 0;
        },
        host_circle_invoke(rp, rl, op, oc) {
          const req = decodeReq(readBuf(rp, rl));
          if (req.method === 'circle_spawn') {
            self.spawnSpec = modes(JSON.parse(req.params[0].val));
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
    if (code !== 0) this.kv = kvSnap;
    return { code, value: decodeRes(resp) };
  }

  update(caller, method, params = []) {
    const result = this.run(false, caller, method, params);
    if (method === 'init' && result.code === 0) this.owner = caller;
    return result;
  }
  viewJson(method, params = [], caller = '') {
    const r = this.run(true, caller, method, params);
    assert.equal(r.code, 0, `${method} failed with ${r.code}`);
    return JSON.parse(r.value);
  }
}

function installHost(t) {
  const first = new MockHost();
  const hosts = new Map();
  let spawnIndex = 0;
  const reads = [],
    writes = [];
  t.mock.method(Signer.prototype, 'nextNonce', async () => 1);
  t.mock.method(Signer.prototype, 'submit', async (id, amount, ou, op, data, message, nonce, explicit, context, submitted) => {
    writes.push(op);
    assert.equal(op, 'deploy_circle');
    first.deployed = modes(JSON.parse(message));
    hosts.set(id, first);
    await submitted?.({ tx_hash: 'tx-' + op });
    return { ok: true, tx_hash: 'tx-' + op };
  });
  t.mock.method(Signer.prototype, 'circleCall', async function (id, method, args, ou, explicit, submitted) {
    writes.push(method);
    const h = hosts.get(id);
    if (method === 'spawn_next') h.spawnReturn = 'oct' + 'CDEFGHJKLMNPQRSTUVWXYZ'[spawnIndex++].repeat(44);
    const r = h.update(this.address, method, args);
    if (method === 'spawn_next' && r.code === 0) {
      const child = new MockHost();
      child.deployed = h.spawnSpec;
      hosts.set(h.spawnReturn, child);
    }
    await submitted?.({ tx_hash: 'tx-' + method });
    return { tx_hash: 'tx-' + method, ok: r.code === 0, receipt_return: r.value, receipt_error: 'WASM ' + r.code };
  });
  t.mock.method(Rpc.prototype, 'call', async (operation, params) => {
    if (operation === 'octra_transaction') return { result: { status: 'confirmed' } };
    if (operation === 'contract_receipt') return { result: { success: true } };
    if (operation === 'octra_balance') return { result: { balance: '0' } };
    const [id, method, args] = params;
    const host = hosts.get(id);
    assert(host, 'unknown test Circle');
    const cls = host.deployed.privacy_class;
    reads.push([operation, method]);
    if (operation === 'octra_circleInfo' || operation === 'octra_circleInfoAuth') {
      if (cls !== 'public' && operation === 'octra_circleInfo') return { error: { message: 'signed info required' } };
      return { result: { ...host.deployed, limits: { max_stable_bytes: String(host.testLimit || 33554432) } } };
    }
    if (operation === 'circle_view') {
      if (cls !== 'public') return { error: { message: 'fixture requires signed reads' } };
    } else {
      assert.equal(operation, 'octra_circleViewAuth');
      assert.equal(params.length, 7);
      assert.equal(params[6], false);
    }
    return { result: { result: host.viewJson(method, args, operation === 'octra_circleViewAuth' ? params[3] : '') } };
  });
  return { first, reads, writes, hosts };
}

async function fresh(privacyClass) {
  const password = generatePassphrase();
  const deployment = await AgentCloudClient.deployNew({
    network: 'devnet',
    rpcUrl,
    wasmBytes,
    wallet: generateWallet(),
    password,
    privacyClass
  });
  return { ...deployment, password };
}

const reopen = (d, circleId = d.circle_id) =>
  AgentCloudClient.unlock({ rpcUrl, circleId, network: 'devnet', password: d.password, vaultV2: d.vault_v2 });
const draft = (topic, recipient = 'gemini') =>
  [
    '---',
    'capture_schema: egregore-capture/v1',
    'capture_mode: addressed',
    'kind: addressed',
    'from: codex',
    'addressed_to: ' + recipient,
    'date: 2026-12-30',
    'intent: action',
    'topic: ' + topic,
    'custom_tag: keep',
    'ask: Check the receipt.',
    'content_mode: supplied',
    'claim: In progress',
    '---',
    '',
    '# Handoff: ' + topic,
    '',
    'Done when: the receipt matches.',
    '',
    '## Repo State',
    '| Repo | Branch | PR | Base |',
    '|---|---|---|---|',
    '| sample | task | #3 | main |',
    '',
    '```txt',
    'To: nobody',
    '```',
    '[docs](./guide.md)',
    '終 👩🏽‍💻'
  ].join('\r\n');
const save = (client, s, opts = {}) => importHandoffMarkdown(client, s, { ...opts, confirm: previewHandoff(s, opts).confirm });

test('read canonical, legacy, addressed lists and Markdown headers offline', () => {
  const a = previewHandoff(draft('Title'));
  assert.equal(a.recipient, 'agy');
  assert.equal(a.doneWhen, 'the receipt matches.');
  assert.equal(a.action, 'queue');
  assert.equal(a.from, 'codex');
  assert.equal(a.intent, 'action');
  assert.equal(a.topic, 'Title');
  assert.equal(previewHandoff(draft('Title', '[codex, gemini]')).action, 'archive');
  assert.equal(previewHandoff(draft('Title', '[codex, gemini]'), { to: 'codex' }).recipient, 'codex');
  for (const header of ['kind: handoff', 'type: handoff']) {
    const p = previewHandoff('---\n' + header + '\nfrom: alex\nto: gemini\ntopic: "Topic A"\ndate: 2026-12-30\n---\nTask');
    assert.deepEqual([p.recipient, p.topic, p.from], ['agy', 'Topic A', 'alex']);
  }
  const legacy = parseHandoffMarkdown('# Handoff: A\n**From**: alice → bob\n**Date:** 2026-12-30');
  assert.deepEqual([legacy.from, legacy.recipients, legacy.date], ['alice', ['bob'], '2026-12-30']);
  const fallback = parseHandoffMarkdown('# A\nmore', { filename: 'handoffs/2026-12/30-codex-a.md' });
  assert.deepEqual([fallback.from, fallback.date], ['codex', '2026-12-30']);
  assert.equal(previewHandoff(draft('Title').replace('intent: action', 'intent: fyi')).action, 'archive');
  assert.equal(previewHandoff(draft('Title').replace('custom_tag: keep', 'status: done')).action, 'archive');
  assert.equal(previewHandoff(draft('Title').replace('custom_tag: keep', 'to: claude')).action, 'archive');
  assert.throws(() => previewHandoff(Buffer.from([255, 255])), /UTF-8/);
  assert.throws(() => previewHandoff('---\ntopic: Bad'), /unclosed/);
  assert.throws(() => previewHandoff(draft('Private', 'local'), { to: 'claude' }), /private/);
});

for (const privacy of ['scoped', 'public'])
  test('exact offline originals, linked jobs and review codes · ' + privacy, async t => {
    const { writes } = installHost(t);
    const dep = await fresh(privacy);
    const c = dep.client;
    const before = writes.length;
    const source = '\uFEFF' + draft('Verify') + '\n' + '記録🐙\n'.repeat(35000);
    const p = await importHandoffMarkdown(c, Buffer.from(source));
    assert.equal(p.action, 'queue');
    assert.equal(writes.length, before);
    await assert.rejects(importHandoffMarkdown(c, source + '!', { confirm: p.confirm }), /changed/);
    await assert.rejects(importHandoffMarkdown(c, source, { to: 'codex', confirm: p.confirm }), /changed/);
    assert.equal(writes.length, before);
    const receipt = await save(c, source);
    assert.equal(receipt.writes, writes.length - before);
    assert.ok(receipt.writes <= p.max_writes);
    const again = await reopen(dep);
    assert.equal(
      (await again.listContexts()).contexts.some(r => r.slot === p.slot),
      false
    );
    assert.equal(await readHandoffMarkdown(again, receipt.hid, { original: true }), source);
    const job = await again.getHandoff(receipt.hid);
    assert.equal(job.to_agent, 'agy');
    assert.equal(job.ctx_slots[0], p.slot);
    await again.claimHandoff(receipt.hid, { agent: 'agy', note: 'Accepted' });
    await again.updateHandoffStatus(receipt.hid, 'done', { agent: 'agy', summary: 'Verified', refs: ['sample:42'] });
    const n = writes.length;
    const same = await save(c, source);
    assert.equal(same.hid, receipt.hid);
    assert.equal(same.status, 'done');
    assert.equal(writes.length, n);
    assert.match(await readHandoffMarkdown(c, receipt.hid), /sample:42/);
    assert.equal(await readHandoffMarkdown(c, p.sha256), source);
    assert.equal(await readHandoffMarkdown(c, receipt.hid, { original: true }), source);
    const priv = await save(c, draft('Private', 'local'));
    assert.equal((await c.getContext(priv.slot)).tags.includes('local-only'), true);
    assert.equal((await c.getHandoff(priv.hid)).private, true);
  });

test('a root opens after two automatic public links, active jobs follow and completed records stay behind', async t => {
  const { first, writes, hosts } = installHost(t);
  const dep = await fresh('public');
  const c = dep.client;
  const done = draft('This one is done');
  const task = draft('Continue this one');
  const d = await save(c, done);
  await c.claimHandoff(d.hid, { agent: 'agy', note: 'Read' });
  await c.updateHandoffStatus(d.hid, 'done', { agent: 'agy', summary: 'Done', refs: ['sample:done'] });
  const todo = await save(c, task);
  await c.claimHandoff(todo.hid, { agent: 'agy', note: 'Accepted' });
  await c.addHandoffNote(todo.hid, { agent: 'codex', body: 'Notes', refs: ['sample:progress'] });
  await c.putContext({ slot: 'memory/charter', body: 'Ship useful work', expectedRev: 0 });
  const fill = async (client, host, slot) => {
    host.testLimit = 131072;
    await client.putContext({ slot, body: 'm'.repeat(78500), archive: true, expectedRev: 0 });
  };
  await fill(c, first, 'retired/1');
  assert.equal((await circleCapacity(c, 20480)).needs_space, true);
  const prior = writes.length;
  await assert.rejects(save(c, draft('Trigger')), /--expand-once/);
  assert.equal(writes.length, prior);
  const trigger = await save(c, draft('Trigger'), { expandOnce: true });
  assert.equal(trigger.expansion.index, 2);
  assert.equal(trigger.expansion.moved, 1);
  assert.equal(first.viewJson('get_meta').next_circle, CHILD);
  const cold = await reopen(dep);
  assert.equal(cold.circleId, CHILD);
  assert.equal((await cold.getContext('memory/charter')).body, 'Ship useful work');
  assert.equal(await cold.getContext('retired/1'), null);
  assert.equal(await cold.getContext(d.slot), null);
  assert.equal(await readHandoffMarkdown(cold, '1:' + d.hid, { original: true }), done);
  assert.equal(await readHandoffMarkdown(cold, '1', { original: true }), task);
  const job = await cold.getHandoff(1);
  assert.equal(job.status, 'claimed');
  assert.equal(job.timeline[0].kind, 'claim');
  assert.equal(job.timeline[0].agent, 'agy');
  assert.deepEqual(job.timeline[1].refs, ['sample:progress']);
  assert.equal((await save(cold, done)).writes, 0);
  await fill(cold, hosts.get(CHILD), 'retired/2');
  const next = await save(cold, draft('Last'), { expandOnce: true });
  assert.equal(next.expansion.index, 3);
  const last = await reopen(dep);
  assert.equal(last.circleId, next.circle);
  const queries = [];
  for await (const part of last.workspaceHistory()) queries.push([part.index, part.archived]);
  assert.deepEqual(queries, [
    [3, false],
    [2, true],
    [1, true]
  ]);
  assert.equal(await readHandoffMarkdown(last, d.sha256), done);
  assert.equal(await readHandoffMarkdown(last, '1', { original: true }), task);
  assert.equal(writes.filter(m => m === 'spawn_next').length, 2);
  assert.equal(writes.filter(m => m === 'seal_next').length, 2);
});

test('scoped expansion refuses all writes and ordinary imports still work', async t => {
  const { first, writes } = installHost(t);
  const dep = await fresh('scoped');
  first.testLimit = 10000;
  const n = writes.length;
  await assert.rejects(save(dep.client, draft('Too full'), { expandOnce: true }), /public circle/);
  assert.equal(writes.length, n);
  assert.equal(first.viewJson('get_meta').archived, false);
  first.testLimit = 0;
  assert.equal((await save(dep.client, draft('Fits'), { expandOnce: true })).expansion, null);
});

const commit = (repo, message) => {
  repo.git(['add', '--all']);
  repo.git(['-c', 'user.name=Reviewer', '-c', 'user.email=reviewer@localhost', 'commit', '-qm', message]);
  return repo.git(['rev-parse', 'HEAD']);
};
gitTest(
  'two independent Git worktrees, paid review, stale writer, two linked Circles and fetch from the original address',
  async t => {
    const { writes, first } = installHost(t);
    const dep = await fresh('public');
    const c = dep.client;
    const run = req => workspaceOperation(c, req);
    await c.putContext({ slot: 'memory/charter', body: '# Charter\n', expectedRev: 0 });
    await c.putContext({ slot: 'memory/private', body: 'stay private', tags: ['local-only'], expectedRev: 0 });
    await c.putContext({ slot: 'chat/session', body: 'not working notes', expectedRev: 0 });
    const source = draft('First job');
    await save(c, source);
    await save(c, draft('Local task', 'local'));
    const a = path.join(home, 'one'),
      b = path.join(home, 'two'),
      z = path.join(home, 'three');
    const before = writes.length;
    const checkout = await createCheckout(run, a);
    assert.equal(checkout.files, 3);
    const one = gitWorkspace(a);
    assert.equal(one.rootUrl(), dep.circle_id);
    const names = one.git(['ls-files']).split('\n');
    assert.equal(
      fs.readFileSync(
        path.join(
          a,
          names.find(n => /^handoffs\/\d{4}-\d{2}\//.test(n))
        ),
        'utf8'
      ),
      source
    );
    assert.equal(names.includes('memory/private.md'), false);
    assert.equal(names.includes('chat/session.md'), false);
    assert.equal(one.git(['status', '--porcelain']), '');
    await assert.rejects(createCheckout(run, a), /exist/i);
    const preview = await syncCheckout(run, a);
    await assert.rejects(syncCheckout(run, a, { confirm: 'different' }), /changed/);
    assert.equal(writes.length, before);
    const pushed = await syncCheckout(run, a, { confirm: preview.confirm });
    assert.equal(pushed.tip, checkout.tip);
    assert.equal((await syncCheckout(run, a)).writes, 0);
    const other = await reopen(dep);
    const run2 = req => workspaceOperation(other, req);
    const second = await createCheckout(run2, b);
    assert.equal(second.tip, checkout.tip);
    const two = gitWorkspace(b);
    assert.equal(two.git(['status', '--porcelain']), '');
    assert.equal(two.git(['rev-parse', 'HEAD']), one.git(['rev-parse', 'HEAD']));
    fs.writeFileSync(path.join(b, 'memory/plan.md'), '# Plan\n\nReview the receipts.\n');
    const newest = commit(two, 'Plan');
    const next = await syncCheckout(run2, b);
    first.testLimit = 160000;
    await c.putContext({ slot: 'retired/1', body: 'x'.repeat(91500), archive: true, expectedRev: 0 });
    const moved = await syncCheckout(run2, b, { confirm: next.confirm, expandOnce: true });
    assert.equal(moved.expansion.index, 2);
    assert.equal(moved.tip, newest);
    const newClient = await reopen(dep);
    const open = req => workspaceOperation(newClient, req);
    assert.equal((await createCheckout(open, z)).tip, newest);
    assert.equal(fs.readFileSync(path.join(z, 'memory/plan.md'), 'utf8'), '# Plan\n\nReview the receipts.\n');
    const state = await open({ action: 'git-head', address: one.rootUrl() });
    await assert.rejects(syncCheckout(open, a), /ahead|diverged/);
    await fetchGit(one, open, state);
    one.git(['merge', '--ff-only', state.tip]);
    assert.equal(one.git(['rev-parse', 'HEAD']), newest);
    assert.equal(one.git(['status', '--porcelain']), '');
    fs.writeFileSync(path.join(a, 'private.bin'), 'excluded');
    commit(one, 'Unsupported file');
    const n = writes.length;
    await assert.rejects(syncCheckout(open, a), /regular markdown/);
    assert.equal(writes.length, n);
  }
);

const execute = promisify(execFile);
gitTest('CLI + unmodified git clone, fetch, push and pull against a disposable Circle session', async t => {
  const { writes } = installHost(t);
  const dep = await fresh('public');
  const c = dep.client;
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { mode: 0o700 });
  const helper = path.resolve('cli/git-remote-octra.js');
  fs.symlinkSync(helper, path.join(bin, 'git-remote-octra'));
  const env = {
    PATH: bin + path.delimiter + process.env.PATH,
    HOME: home,
    OCTRA_HOME: home,
    TMPDIR: home,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0'
  };
  const command = async (cmd, args, cwd = home, overrides = {}) => {
    try {
      return await execute(cmd, args, { cwd, env: { ...env, ...overrides }, maxBuffer: 8000000, timeout: 12000 });
    } catch (err) {
      if (err.killed || err.signal) throw Error('child did not exit on its own: ' + cmd + ' ' + args[0]);
      throw err;
    }
  };
  const shell = async (args, cwd = home) => command(process.execPath, [path.resolve('cli/cloud.js'), ...args], cwd);
  const cli = async (args, cwd = home) => JSON.parse((await shell([...args, '--json'], cwd)).stdout);
  const git = async (args, cwd = home, e = {}) => (await command('git', args, cwd, e)).stdout.trim();
  const file = path.join(home, 'source.md');
  const source = draft('UTF-8 via CLI') + '\n' + '🪐🪐aλ\n'.repeat(9000);
  fs.writeFileSync(file, source, { mode: 0o600 });
  const plan = await cli(['handoff', 'import', file]);
  assert.equal(plan.recipient, 'agy');
  assert.match((await shell(['handoff', 'preview', file])).stdout, /powered by egregore/);
  assert.equal(fs.existsSync(path.join(home, 'config.json')), false);
  const server = await startSessionServer(c, { ttlSec: 600 });
  env.OCTRA_OWNER_TOKEN = server.ownerToken;
  t.after(() => server.close());
  const receipt = await cli(['handoff', 'import', file, '--save', plan.confirm]);
  assert.equal(receipt.hid, 1);
  assert.equal((await shell(['handoff', 'export', '1', '--original'])).stdout, source);
  await cli(['handoff', 'export', '1', '--original', '--out', 'output.md']);
  assert.equal(fs.statSync(path.join(home, 'output.md')).mode & 0o777, 0o600);
  await assert.rejects(cli(['handoff', 'export', '1', '--out', 'output.md']), /EEXIST|exist/i);
  assert.equal(fs.readFileSync(path.join(home, 'output.md'), 'utf8'), source);
  await assert.rejects(sessionCall('workspace_record', { action: 'checkout-files', callerScope: 'cloud' }), /personal/);
  const a = path.join(home, 'office'),
    b = path.join(home, 'laptop');
  const local = await cli(['checkout', a]);
  assert.equal(local.files, 2);
  const count = writes.length;
  const preview = await cli(['push'], a);
  assert.equal(preview.estimated_oct, null);
  assert.match((await shell(['push'], a)).stdout, /quote unavailable/);
  c.rpc.resolveFee = async () => '10000';
  assert.equal((await cli(['push'], a)).estimated_oct, String(preview.max_writes / 100));
  const cost = (await shell(['push'], a)).stdout.replace(/\s+/g, ' ');
  assert.match(cost, /fees can change/);
  assert.match(cost, /1 commit · 2 markdown files/);
  await git(['push', '--dry-run', 'origin', 'main'], a);
  await assert.rejects(git(['push', 'origin', 'main'], a), /octra push/);
  assert.equal(writes.length, count);
  const push = await cli(['push', '--save', preview.confirm], a);
  assert.equal(push.tip, local.tip);
  const url = 'octra://' + dep.circle_id + '/memory';
  await git(['clone', url, b]);
  assert.equal(await git(['rev-parse', 'HEAD'], b), push.tip);
  assert.equal(await git(['status', '--porcelain'], b), '');
  fs.mkdirSync(path.join(b, 'memory'));
  fs.writeFileSync(path.join(b, 'memory', 'ops.md'), '# Operations\n\nFollow the next receipt.\n');
  const latest = commit(gitWorkspace(b), 'Update');
  const review = await cli(['push'], b);
  const before = writes.length;
  await git(['push', 'origin', 'main'], b, { OCTRA_GIT_REVIEW: review.confirm });
  assert.equal(writes.length - before, 2);
  await git(['pull', '--ff-only'], a);
  assert.equal(await git(['rev-parse', 'HEAD'], a), latest);
  assert.equal(fs.readFileSync(path.join(a, 'memory/ops.md'), 'utf8'), '# Operations\n\nFollow the next receipt.\n');
  assert.equal((await cli(['capacity'])).root, dep.circle_id);
  const unknown = 'oct' + 'H'.repeat(44);
  await assert.rejects(git(['ls-remote', 'octra://' + unknown + '/memory']), /different circle/);
});
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));

const addEntry = async (c, f) => saveEntry(c, { ...f, confirm: (await saveEntry(c, f)).confirm });
test('questions, quests, findings, decisions, patterns and personal todos survive a fresh unlock', async t => {
  const { writes } = installHost(t);
  const d = await fresh('public'),
    c = d.client;
  const count = writes.length;
  const ask = { kind: 'question', title: 'Receipts', text: 'Which commit?', to: 'gemini' };
  await assert.rejects(saveEntry(c, { ...ask, to: '' }), /recipient/);
  const p = await saveEntry(c, ask);
  await assert.rejects(saveEntry(c, { ...ask, confirm: 'wrong' }), /changed/);
  assert.equal(writes.length, count);
  const q = await saveEntry(c, { ...ask, confirm: p.confirm });
  assert.equal((await addEntry(c, ask)).writes, 0);
  const quest = await addEntry(c, { kind: 'quest', text: 'Is the signal reproducible?' });
  const todo = await addEntry(c, { kind: 'todo', text: 'Review evidence' });
  for (const k of ['finding', 'decision', 'pattern']) await addEntry(c, { kind: k, text: 'Use evidence for ' + k });
  const two = await reopen(d);
  const pending = await searchRecords(two, { pending: true });
  assert.deepEqual(pending.results.map(x => x.kind).sort(), ['quest', 'question', 'todo']);
  assert.equal((await searchRecords(two, { pending: true, sharedOnly: true })).matches, 2);
  const f = { op: 'note', slot: quest.slot, text: 'Elect to repeat the experiment' };
  const first = await saveEntry(two, f);
  await addEntry(c, { ...f, text: 'Start with a baseline.' });
  await assert.rejects(saveEntry(two, { ...f, confirm: first.confirm }), /changed/);
  await addEntry(two, f);
  await addEntry(two, { op: 'answer', slot: q.slot, text: 'Use commit test-42.' });
  await addEntry(two, { op: 'done', slot: quest.slot, text: 'Manual test passed.' });
  await addEntry(two, { op: 'done', slot: todo.slot, text: 'Reviewed.' });
  const read = await reopen(d);
  assert.equal((await searchRecords(read, { pending: true })).matches, 0);
  const citation = await searchRecords(read, { query: 'commit test-42' });
  assert.equal(citation.matches, 1);
  const note = await read.getContext(citation.results[0].source);
  assert.equal(note.body.split('\n')[citation.results[0].line - 1], 'Use commit test-42.');
  assert.equal((await read.getContext('memory/decisions')).body.includes('Use evidence for decision'), true);
  await assert.rejects(addEntry(read, { op: 'answer', slot: q.slot, text: 'Again' }), /closed/);
  const md = await checkoutFiles(read);
  assert.equal(
    md.some(m => m.body.includes('Review evidence')),
    false
  );
  assert.equal(
    md.some(m => m.body.includes('## Answer')),
    true
  );
});

test('archived-only originals are searchable, exportable and stay on their origin Circle', async t => {
  const { writes, reads } = installHost(t);
  const dep = await fresh('public'),
    c = dep.client;
  const source = draft('Prior record') + '\n' + 's'.repeat(46000) + '\nneedle example\n';
  const result = await save(c, source, { archive: true });
  assert.equal(result.action, 'archive');
  assert.equal((await c.listHandoffs()).handoffs.length, 0);
  const n = reads.length;
  const recent = await searchRecords(c, { history: true });
  assert.equal(recent.matches, 1);
  assert.equal(
    reads.slice(n).some(([, method]) => method === 'get_blob'),
    false
  );
  await c.rollover(wasmBytes);
  const next = await reopen(dep);
  assert.equal(await next.getContext(result.slot), null);
  const before = writes.length;
  const cited = await searchRecords(next, { query: 'needle', history: true });
  assert.equal(cited.matches, 1);
  assert.equal(cited.results[0].source, result.sha256);
  const file = (await checkoutFiles(next)).find(f => f.name.startsWith('handoffs/2026'));
  assert.equal(file.body, source);
  assert.equal((await save(next, source, { archive: true })).writes, 0);
  assert.equal(writes.length, before);
});

gitTest('reviewed checkout refresh detects changed previews, preserves current edits and costs zero OCT', async t => {
  const { writes } = installHost(t);
  const d = await fresh('public'),
    c = d.client,
    run = req => workspaceOperation(c, req);
  await c.putContext({ slot: 'memory/charter', body: 'Original charter\n', expectedRev: 0 });
  const wd = path.join(home, 'review');
  await createCheckout(run, wd);
  const path1 = path.join(wd, 'memory/charter.md');
  const plan = await refreshCheckout(run, wd);
  assert.deepEqual(plan.changes, []);
  await c.putContext({ slot: 'memory/charter', body: 'Revision 2\n', expectedRev: 1 });
  const v2 = await refreshCheckout(run, wd);
  assert.equal(v2.changes[0].name, 'memory/charter.md');
  await c.putContext({ slot: 'memory/charter', body: 'Revision 3\n', expectedRev: 2 });
  const n = writes.length;
  await assert.rejects(refreshCheckout(run, wd, { apply: v2.apply }), /changed/);
  assert.equal(fs.readFileSync(path1, 'utf8'), 'Original charter\n');
  const v3 = await refreshCheckout(run, wd);
  await refreshCheckout(run, wd, { apply: v3.apply });
  assert.equal(fs.readFileSync(path1, 'utf8'), 'Revision 3\n');
  fs.writeFileSync(path1, 'manual uncommitted edit\n');
  await assert.rejects(refreshCheckout(run, wd, { apply: v3.apply }), /commit/);
  assert.equal(fs.readFileSync(path1, 'utf8'), 'manual uncommitted edit\n');
  assert.equal(writes.length, n);
});

gitTest('a reviewed Git edit becomes shared memory only through explicit share', async t => {
  const { writes } = installHost(t);
  const d = await fresh('public'),
    c = d.client,
    run = req => workspaceOperation(c, req);
  await c.putContext({ slot: 'memory/charter', body: '# Charter\n\nOriginal.\n', expectedRev: 0, pin: true });
  const dir = path.join(home, 'sync');
  await createCheckout(run, dir);
  fs.writeFileSync(path.join(dir, 'memory/charter.md'), '# Charter\n\nSecond.\n');
  assert.throws(() => checkoutNote('memory/charter.md', dir), /commit/);
  commit(gitWorkspace(dir), 'New charter');
  const content = checkoutNote('memory/charter.md', dir);
  const plan = await run({ action: 'checkout-share', options: content });
  assert.equal(plan.previous, '# Charter\n\nOriginal.\n');
  await c.putContext({ slot: 'memory/charter', body: '# Charter\n\nNewer.\n', expectedRev: 1, pin: true });
  const n = writes.length;
  await assert.rejects(run({ action: 'checkout-share', options: { ...content, confirm: plan.confirm } }), /changed/);
  await assert.rejects(
    run({ action: 'checkout-share', options: { ...content, address: 'oct' + 'Z'.repeat(44) } }),
    /different circle/
  );
  assert.equal(writes.length, n);
  const review = await run({ action: 'checkout-share', options: content });
  const stored = await run({ action: 'checkout-share', options: { ...content, confirm: review.confirm } });
  assert.equal(stored.revision, 3);
  const fromPeer = await (await reopen(d)).getContext('memory/charter');
  assert.equal(fromPeer.pinned, true);
  assert.equal(fromPeer.body, '# Charter\n\nSecond.\n');
  await c.putContext({ slot: 'memory/hidden', body: 'personal', tags: ['local-only'], expectedRev: 0 });
  await assert.rejects(shareNote(c, { ...content, slot: 'memory/hidden' }), /private/);
  assert.throws(() => checkoutNote('handoffs/index.md', dir), /handoff import/);
  const linkDir = path.join(home, 'sync-link');
  fs.symlinkSync(dir, linkDir);
  assert.equal(checkoutNote('memory/charter.md', linkDir).slot, 'memory/charter');
  assert.equal(checkoutNote(path.join(linkDir, 'memory/charter.md'), linkDir).slot, 'memory/charter');
  assert.equal(checkoutNote(path.join(linkDir, 'memory/charter.md'), fs.realpathSync(linkDir)).slot, 'memory/charter');
  fs.symlinkSync(path.join(dir, 'memory/charter.md'), path.join(dir, 'memory/alias.md'));
  assert.throws(() => checkoutNote('memory/alias.md', linkDir), /ordinary folders and markdown files/);
  assert.throws(() => checkoutNote(path.join(linkDir, 'memory/alias.md'), dir), /ordinary folders and markdown files/);
});
test('ambiguous job receipt is reconciled without retrying creation or assigning twice', async t => {
  const { writes } = installHost(t);
  const d = await fresh('public'),
    c = d.client;
  const source = draft('Test ambiguous finality');
  const create = c.createHandoff.bind(c);
  t.mock.method(c, 'createHandoff', async args => {
    await create(args);
    throw new Error('receipt pending');
  });
  await assert.rejects(save(c, source), /source saved/);
  const n = writes.length;
  const verified = await save(await reopen(d), source);
  assert.equal(verified.hid, 1);
  assert.equal(writes.length, n);
  assert.equal(writes.filter(w => w === 'create_handoff').length, 1);
});
test('interrupted before creating a job keeps the source and never resubmits silently', async t => {
  const { writes } = installHost(t);
  const d = await fresh('public'),
    c = d.client;
  const source = draft('Keep original');
  t.mock.method(c, 'createHandoff', async () => {
    throw new Error('pending');
  });
  await assert.rejects(save(c, source), /source saved/);
  const n = writes.length;
  await assert.rejects(save(await reopen(d), source), /no repeat/);
  assert.equal(writes.length, n);
  assert.equal(await readHandoffMarkdown(c, previewHandoff(source).sha256), source);
});
test('two devices creating one handoff cannot produce two jobs', async t => {
  const { writes } = installHost(t);
  const d = await fresh('scoped'),
    c = d.client,
    b = await reopen(d),
    s = draft('One owner');
  const results = await Promise.allSettled([save(c, s), save(b, s)]);
  assert.ok(results.some(r => r.status === 'fulfilled'));
  assert.equal(writes.filter(w => w === 'create_handoff').length, 1);
  assert.equal((await c.listHandoffs()).handoffs.length, 1);
});

test('TUI record preview, queue, read original, save, browse and export without launching an agent', async t => {
  const { writes } = installHost(t);
  const d = await fresh('public'),
    c = d.client;
  const s = draft('Read the original');
  const app = { demo: false },
    result = {};
  const choices = ['paste', 'back', 'paste', 'queue', 'original', 'save', 'pattern'];
  const savePath = path.join(home, 'screen.md');
  const answers = [s, s, savePath, 'Reuse this decision when checking receipts.'];
  const ui = {
    client: c,
    notify() {},
    busy() {},
    open(...args) {
      result.open = args;
    },
    refresh: async () => {},
    ask: async () => answers.shift(),
    pick: async (title, options, description, initial, layout) => {
      if (title === 'review markdown') {
        assert.equal(options[0].value, 'back');
        assert.equal(layout.review, true);
        assert.match(description, /receipt matches/);
        assert.match(description, /no agent will start/);
      }
      return choices.shift();
    },
    info(...args) {
      result.info = args;
    },
    saved(message, tab, id) {
      result.saved = { message, tab, id };
      result.open = [tab, id];
    },
    confirm() {
      return true;
    }
  };
  const records = recordActions(app, ui);
  const before = writes.length;
  await records.importFile();
  assert.equal(writes.length, before);
  await records.importFile();
  assert.deepEqual(result.open, ['handoffs', 1]);
  const job = await c.getHandoff(1, true);
  await records.exportFile(job);
  assert.equal(fs.readFileSync(savePath, 'utf8'), s);
  await records.entry('reflect');
  assert.match(result.open[1], /^patterns\//);
  const big = await c.getContext(job.ctx_slots[0]);
  const text = buildCloudBriefing({
    circleId: c.circleId,
    agentId: 'claude',
    contexts: [{ ...big, body: s.repeat(5000) }],
    handoff: job
  });
  assert.match(text, /longer Markdown handoff/);
  assert.ok(Buffer.byteLength(text) < 24000);
  assert.equal(writes.filter(w => w === 'claim_handoff').length, 0);
});
test('discover records via slash commands, with a working offline tour and no session or local writes', async () => {
  const demo = demoWorkspace('preview'),
    log = [];
  const ui = {
    client: null,
    busy() {},
    draw() {},
    notify() {},
    open() {},
    previewOnly() {},
    feed() {},
    info(...args) {
      log.push(args);
    },
    pick: async (title, options, desc) => {
      log.push([title, desc]);
      if (title === 'records') return 'activity';
      if (title.startsWith('activity')) return options.find(o => o.value.kind === 'handoff')?.value;
      return 'back';
    },
    ask: async () => 'receipt'
  };
  const act = createActions(demo, ui);
  await act.submit('/records');
  await act.submit('/capacity');
  await act.submit('/checkout');
  assert.equal(log[0][1], 'powered by egregore');
  assert.match(log[2][1], /egregore-capture\/v1/);
  assert.match(log[3][0], /circle storage/);
  assert.match(log[4][0], /powered by egregore/);
  assert.deepEqual(
    commands.map(c => c.cmd),
    commands.map(c => c.cmd).sort((a, b) => a.localeCompare(b))
  );
});

test('an archived handoff can be queued once after a rollover, preserving the original', async t => {
  const { writes } = installHost(t);
  const d = await fresh('public'),
    c = d.client;
  const s = draft('Archived draft');
  const archived = await save(c, s, { archive: true });
  assert.equal(archived.action, 'archive');
  await c.rollover(wasmBytes);
  const job = await save(c, s, { to: 'codex' });
  assert.equal(job.hid, 1);
  assert.equal((await c.getHandoff(job.hid)).to_agent, 'codex');
  assert.equal((await save(c, s, { to: 'codex' })).writes, 0);
  assert.equal(writes.filter(w => w === 'create_handoff').length, 1);
  const docs = await checkoutFiles(c);
  assert.equal(docs.filter(r => r.body === s).length, 1);
  assert.equal(await readHandoffMarkdown(c, job.hid, { original: true }), s);
});
test('a changed or unverifiable parent link refuses historical reads', async t => {
  const { first } = installHost(t);
  const d = await fresh('public'),
    c = d.client;
  await c.rollover(wasmBytes);
  const original = first.viewJson.bind(first);
  t.mock.method(first, 'viewJson', (method, args) => {
    const v = original(method, args);
    return method === 'get_meta' ? { ...v, next_circle: 'oct' + 'H'.repeat(44) } : v;
  });
  await assert.rejects(workspaceOperation(c, { action: 'capacity' }), /verify the previous circle/);
});
test('an older recovery record and a password-free session both follow the verified chain', async t => {
  installHost(t);
  const d = await fresh('public'),
    c = d.client;
  const id = d.circle_id;
  const text = draft('History without account password in the daemon');
  const receipt = await save(c, text, { archive: true });
  await c.rollover(wasmBytes);
  const fromRoot = await AgentCloudClient.unlock({ rpcUrl, circleId: id, password: d.password });
  assert.equal(fromRoot.circleId, c.circleId);
  const session = AgentCloudClient.fromSessionState(fromRoot.exportSessionState());
  assert.equal(session.password, null);
  assert.equal(await readHandoffMarkdown(session, receipt.sha256), text);
});

async function pausedSave(t) {
  const { writes } = installHost(t);
  const { client } = await fresh('public');
  const original = client.signer.circleCall.bind(client.signer);
  client.signer.circleCall = async (...args) => {
    await delay(50);
    return original(...args);
  };
  const sockPath = process.env.OCTRA_SOCK;
  const server = await startSessionServer(client, { sockPath, ttlSec: 120 });
  t.after(() => server.close());
  const tip = 'a'.repeat(40);
  const rawBlob = crypto.createHash('sha256').update('octra-pack-seed').digest();
  const chunks = [];
  for (let i = 0; i < 5312; i++) chunks.push(crypto.createHash('sha256').update(rawBlob).update(String(i)).digest());
  const payload = Buffer.concat(chunks);
  const hdr = [0x80 | (3 << 4) | (payload.length & 0x0f)];
  for (let rem = payload.length >> 4; rem > 0; rem >>= 7) hdr.push((rem > 0x7f ? 0x80 : 0) | (rem & 0x7f));
  const packHead = Buffer.from([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, 1]);
  const packBody = Buffer.concat([packHead, Buffer.from(hdr), zlib.deflateSync(payload)]);
  const data = Buffer.concat([packBody, crypto.createHash('sha1').update(packBody).digest()]).toString('base64');
  const params = {
    owner_token: server.ownerToken,
    action: 'git-put',
    options: { address: client.circleId, before: '', tip, data, confirm: gitReviewCode(client.circleId, '', tip) }
  };
  writes.length = 0;
  return { client, params, tip, writes, sockPath };
}

test('Timed session and serial Circle save use the same terminal result', async t => {
  const { client, params, tip, writes, sockPath } = await pausedSave(t);
  const events = [];
  const result = await sessionCall('workspace_record', params, sockPath, 280, p => events.push(p)).catch(e => ({
    error: e.message
  }));
  const atReturn = writes.length;
  for (let i = 0; i < 120 && writes.length < 9; i++) await delay(20);
  const state = await gitHead(client);
  assert.equal(state.tip, tip);
  assert.equal(result.tip, tip);
  assert.equal(atReturn, 9);
  assert.equal(result.writes, 9);
  assert.equal(events.length, 9);
});

test('Two CLI saves cannot race in one personal session, and a lost viewer can reconcile', async t => {
  const { client, params, tip, writes, sockPath } = await pausedSave(t);
  let unblock, started;
  const gate = new Promise(r => (unblock = r));
  const reached = new Promise(r => (started = r));
  const original = client.signer.circleCall;
  client.signer.circleCall = async (...args) => {
    started();
    await gate;
    return original(...args);
  };
  const failed = assert.rejects(
    sessionCall('workspace_record', params, sockPath, 120),
    /may still finish.*octra push without --save/
  );
  try {
    await Promise.race([reached, failed]);
    await failed;
    await assert.rejects(sessionCall('workspace_record', params, sockPath, 1000), /still running/);
    assert.equal(writes.length, 0);
    assert.ok((await sessionCall('ping', {}, sockPath, 1000)).unlocked);
  } finally {
    unblock();
  }
  for (let i = 0; i < 150 && writes.length < 9; i++) await delay(20);
  assert.equal((await gitHead(client)).tip, tip);
  assert.equal(writes.length, 9);
  const reconciled = await sessionCall('workspace_record', params, sockPath, 1000);
  assert.equal(reconciled.writes, 0);
  assert.equal(writes.length, 9);
});

test('A legacy v2 caller is rejected by the v3 daemon without running its operation', async t => {
  const { client, sockPath } = await pausedSave(t);
  const before = await gitHead(client);
  await assert.rejects(lockLegacySession(sockPath), /invalid legacy lock response|protocol version mismatch/);
  assert.equal((await gitHead(client)).tip, before.tip);
});

test('Request progress excludes Markdown and survives observer failures', async t => {
  const {
    client,
    params: { owner_token },
    writes,
    sockPath
  } = await pausedSave(t);
  const source =
    '---\ntype: handoff\nfrom: codex\nto: gemini\nstatus: ready\ntopic: Synthetic\n---\n# Example\n\n## Ask\n\nRead this. \n\n## Done when\n\nIt works.\n\n' +
    's'.repeat(150000);
  const plan = previewHandoff(source, {});
  const params = { owner_token, action: 'handoff-import', source, options: { confirm: plan.confirm } };
  const events = [];
  const saved = await sessionCall('workspace_record', params, sockPath, 280, p => {
    events.push(p);
    if (p.confirmed === 1) throw new Error('renderer disconnected');
  });
  assert.equal(events.length, saved.writes);
  assert.deepEqual(
    events.map(p => p.confirmed),
    Array.from({ length: events.length }, (_, i) => i + 1)
  );
  assert.equal(events.at(-1).stage, 'handoff');
  assert.ok(events.every(p => Object.keys(p).sort().join(',') === 'confirmed,part,stage,total'));
  assert.equal((await client.getHandoff(saved.hid, false, true)).to_agent, plan.recipient);
  const previous = writes.length;
  assert.equal((await sessionCall('workspace_record', params, sockPath, 1000)).writes, 0);
  assert.equal(writes.length, previous);
});

test('Interactive progress fits a narrow window and leaves machine output alone', async () => {
  const { withSaveProgress } = await local('terminal');
  const buffer = [];
  const fake = { isTTY: true, columns: 26, write: s => buffer.push(s) };
  const invoke = enabled =>
    withSaveProgress(
      cb => {
        cb?.({ confirmed: 7, stage: 'chunk', part: 7, total: 8 });
        return 123;
      },
      enabled,
      fake
    );
  assert.equal(await invoke(false), 123);
  assert.equal(buffer.length, 0);
  assert.equal(await invoke(true), 123);
  if (process.env.TERM === 'dumb') {
    assert.equal(buffer.length, 0);
    return;
  }
  assert.match(buffer.join(''), /7 confirmed/);
  assert.ok(buffer.every(s => s.replaceAll('\r', '').length < fake.columns));
  assert.equal(buffer.at(-1).trim(), '');
  fake.isTTY = false;
  const n = buffer.length;
  assert.equal(await invoke(true), 123);
  assert.equal(n, buffer.length);
});

test('Git cost is a read-only estimate from current Circle usage and fee settings', async t => {
  const { writes } = installHost(t);
  const { client } = await fresh('public');
  const count = writes.length;
  const original = client.rpc.call.bind(client.rpc);
  let seen = 0;
  client.rpc.call = async (op, args) => {
    if (op === 'octra_runtimeVersion') return { result: { tx_signing: { mode: 'opening' } } };
    if (op === 'octra_recommendedFee') {
      assert.deepEqual(args, ['circle_call']);
      seen++;
      return { result: { recommended: '15000', minimum: '5000', limit: '30000', work_per_raw: '1000' } };
    }
    return original(op, args);
  };
  const req = { action: 'git-estimate', max_writes: 9 };
  const q = await workspaceOperation(client, req);
  assert.equal(q.estimated_oct, '0.135');
  assert.equal(seen, 1);
  assert.equal(writes.length, count);
  await assert.rejects(workspaceOperation(client, { ...req, max_writes: 0 }), /invalid git/);
  client.rpc.call = async () => {
    throw Error('unavailable');
  };
  await assert.rejects(workspaceOperation(client, req), /unavailable/);
  assert.equal(writes.length, count);
});
