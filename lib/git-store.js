import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { LOCAL_ONLY_TAG } from './agent-names.js';
import { estimatedRecordBytes, prepareSpace } from './circle-storage.js';
import { CIRCLE_RE, sha256Hex, ensure } from './crypto-kdf.js';
import { parseJson, ProtocolError } from './errors.js';
import { locateRecord } from './records.js';
const proto = (ok, msg) => ensure(ok, msg, ProtocolError);
const HEAD_SLOT = 'records/git/main';
const objectSlot = digest => 'records/git/pack/' + digest;
const [VERSION, OID] = ['octra-markdown-git/v1', /^[a-f0-9]{40}$/];
const [DIGEST, tags] = [/^[a-f0-9]{64}$/, [LOCAL_ONLY_TAG, 'git']];
export const PACK_BYTES = 2 * 1024 * 1024;
export const MAX_PACK_OBJECTS = 16384;
export const MAX_PACK_INFLATED = 128 * 1024 * 1024;
function decode(text, label) {
  const obj = parseJson(text, 'invalid encrypted ' + label);
  proto(obj?.schema === VERSION && OID.test(obj.tip) && DIGEST.test(obj.pack), 'invalid encrypted ' + label);
  return obj;
}
export async function gitHead(client, address = '') {
  proto(!address || CIRCLE_RE.test(address), 'invalid circle remote');
  let root,
    matches = !address;
  const walk = typeof client.walkMetaHistory === 'function' ? client.walkMetaHistory() : client.workspaceHistory();
  for await (const part of walk) {
    if (part.circle === address) matches = true;
    root = part.circle;
  }
  ensure(matches, 'this checkout belongs to a different circle. unlock its original address.');
  const note = await client.getContext(HEAD_SLOT);
  if (!note) return { root, tip: '', pack: '', revision: 0 };
  const head = decode(note.body, 'main reference');
  ensure(!note.archived && note.tags.includes(LOCAL_ONLY_TAG), 'unexpected visibility for git data');
  return { root, tip: head.tip, pack: head.pack, revision: note.rev };
}
function unpack(text, expected) {
  proto(DIGEST.test(expected) && sha256Hex(text) === expected, 'invalid circle pack digest');
  const row = decode(text, 'git pack');
  const buf = Buffer.from(row.data, 'base64');
  const { parent, previous } = row;
  const linked = parent || previous ? OID.test(parent) && DIGEST.test(previous) : parent === '' && previous === '';
  const valid = buf.length <= PACK_BYTES && buf.subarray(0, 4).toString('ascii') === 'PACK';
  const ok = linked && valid && buf.toString('base64') === row.data && row.pack === sha256Hex(buf);
  proto(ok, 'invalid git pack contents or previous link');
  return row;
}
export async function gitSegment(client, address, hash) {
  proto(DIGEST.test(hash), 'invalid git segment ID');
  await gitHead(client, address);
  const hit = await locateRecord(client, objectSlot(hash));
  ensure(hit?.data.archived && hit.data.tags?.includes(LOCAL_ONLY_TAG), 'missing encrypted git segment');
  return unpack(hit.data.body, hash);
}
export function gitReviewCode(root, before, tip) {
  proto(CIRCLE_RE.test(root) && (!before || OID.test(before)) && OID.test(tip), 'invalid git reference');
  return sha256Hex(JSON.stringify([VERSION, root, before, tip])).slice(0, 16);
}
export async function saveGitSegment(client, { address, before, tip, data, confirm, expandOnce = false }, onReceipt = null) {
  let current = await gitHead(client, address);
  if (current.tip === tip) return { tip, writes: 0, existing: true };
  ensure(current.tip === before, 'main moved. fetch and reconcile changes before pushing.');
  proto(confirm === gitReviewCode(current.root, before, tip), 'preview the commits and approve this exact push');
  const raw = Buffer.from(data, 'base64');
  preflightPackBuffer(raw);
  const text = JSON.stringify({ schema: VERSION, tip, parent: before, previous: current.pack, pack: sha256Hex(raw), data });
  const digest = sha256Hex(text);
  unpack(text, digest);
  let segment = await locateRecord(client, objectSlot(digest));
  const expansion = await prepareSpace(client, estimatedRecordBytes(segment ? '' : text, 4096), { expandOnce });
  const latest = await gitHead(client, address);
  ensure(latest.tip === before && latest.pack === current.pack, 'main changed during review. fetch first.');
  current = latest;
  let writes = 0;
  const common = { summary: 'markdown checkout', tags, onReceipt };
  if (!segment) {
    const rec = {
      ...common,
      slot: objectSlot(digest),
      title: 'encrypted git objects',
      body: text,
      archive: true,
      expectedRev: 0
    };
    writes = (await client.putContext(rec)).blob_ids.length + 1;
    segment = await locateRecord(client, objectSlot(digest));
  }
  proto(segment?.data.archived && segment.data.tags.includes(LOCAL_ONLY_TAG), 'could not verify encrypted git segment');
  unpack(segment.data.body, digest);
  const body = JSON.stringify({ schema: VERSION, tip, pack: digest });
  const head = await client.putContext({ ...common, slot: HEAD_SLOT, title: 'git · main', body, expectedRev: current.revision });
  const verified = await gitHead(client, address);
  proto(verified.tip === tip && verified.pack === digest, 'check remote main before retrying this push');
  return { tip, writes: writes + 1, tx_hash: head.tx_hash, expansion };
}
function readDeltaVarint(buf, pos) {
  for (let val = 0, shift = 0; pos < buf.length && shift <= 35; shift += 7) {
    const b = buf[pos++];
    val += (b & 0x7f) * 2 ** shift;
    if (!(b & 0x80)) return { val, pos };
  }
  throw new ProtocolError('invalid git delta header');
}
export function preflightPackBuffer(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || '');
  proto(buf.length >= 32 && buf.subarray(0, 4).toString('ascii') === 'PACK', 'invalid git pack header');
  proto(buf.length <= PACK_BYTES, 'git pack exceeds 2 MiB compressed size limit');
  const [version, count] = [buf.readUInt32BE(4), buf.readUInt32BE(8)];
  proto((version === 2 || version === 3) && count <= MAX_PACK_OBJECTS, 'unsupported git pack version or object count');
  let [pos, totalInflated, totalZlibOut] = [12, 0, 0];
  const end = buf.length - 20;
  for (let i = 0; i < count; i++) {
    proto(pos < end, 'truncated git pack object');
    let [b, shift] = [buf[pos++], 4];
    let size = b & 0x0f;
    const type = (b >> 4) & 7;
    proto(type !== 0 && type !== 5, 'invalid git pack object type');
    while (b & 0x80) {
      proto(pos < end && shift <= 35, 'invalid git pack object size');
      b = buf[pos++];
      size += (b & 0x7f) * 2 ** shift;
      shift += 7;
    }
    proto(Number.isSafeInteger(size) && size <= PACK_BYTES, 'git pack object exceeds 2 MiB inflated size limit');
    if (type === 6) {
      proto(pos < end, 'truncated git ofs-delta');
      for (let c = buf[pos++], steps = 0; c & 0x80; c = buf[pos++])
        proto(pos < end && ++steps <= 10, 'invalid git ofs-delta offset');
    } else if (type === 7) {
      pos += 20;
      proto(pos <= end, 'truncated git ref-delta');
    }
    let inf;
    try {
      inf = zlib.inflateSync(buf.subarray(pos, end), { info: true, maxOutputLength: PACK_BYTES + 1 });
    } catch (err) {
      throw new ProtocolError('git pack object exceeds 2 MiB inflated size limit', { cause: err });
    }
    proto(inf.buffer.length <= PACK_BYTES, 'git pack object exceeds 2 MiB inflated size limit');
    proto(inf.buffer.length === size, 'git pack object inflated size mismatch');
    totalZlibOut += inf.buffer.length;
    proto(totalZlibOut <= MAX_PACK_INFLATED, 'git pack exceeds total inflated size limit');
    let effectiveSize = inf.buffer.length;
    if (type === 6 || type === 7) {
      const tgt = readDeltaVarint(inf.buffer, readDeltaVarint(inf.buffer, 0).pos);
      proto(Number.isSafeInteger(tgt.val) && tgt.val <= PACK_BYTES, 'git pack delta exceeds 2 MiB target size limit');
      effectiveSize = tgt.val;
    }
    totalInflated += effectiveSize;
    proto(totalInflated <= MAX_PACK_INFLATED, 'git pack exceeds total inflated size limit');
    pos += inf.engine.bytesWritten;
  }
  proto(pos === end, 'trailing data in git pack');
  const trailer = crypto.createHash('sha1').update(buf.subarray(0, end)).digest();
  proto(trailer.equals(buf.subarray(end)), 'invalid git pack checksum');
  return { count, totalInflated, totalZlibOut };
}
