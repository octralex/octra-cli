import { LOCAL_ONLY_TAG } from './client.mjs';
import { estimatedRecordBytes, prepareSpace } from './circle-storage.mjs';
import { CIRCLE_RE, sha256Hex } from './crypto.mjs';
import { locateRecord } from './records.mjs';

const HEAD_SLOT = 'records/git/main';
const objectSlot = digest => 'records/git/pack/' + digest;
const VERSION = 'octra-markdown-git/v1';
const OID = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const tags = [LOCAL_ONLY_TAG, 'git'];
export const PACK_BYTES = 2 * 1024 * 1024;

function decode(text, label) {
  let obj;
  try { obj = JSON.parse(text); } catch {}
  if (obj?.schema !== VERSION || !OID.test(obj.tip) || !DIGEST.test(obj.pack)) throw new Error('invalid encrypted ' + label);
  return obj;
}

export async function gitHead(client, address = '') {
  if (address && !CIRCLE_RE.test(address)) throw new Error('invalid Circle remote');
  let root, matches = !address;
  for await (const part of client.workspaceHistory()) {
    if (part.circle === address) matches = true;
    root = part.circle;
  }
  if (!matches) throw new Error('this checkout belongs to a different Circle. Unlock its original address.');
  const note = await client.getContext(HEAD_SLOT);
  if (!note) return { root, tip: '', pack: '', revision: 0 };
  const head = decode(note.body, 'main reference');
  if (note.archived || !note.tags.includes(LOCAL_ONLY_TAG)) throw new Error('unexpected visibility for Git data');
  return { root, tip: head.tip, pack: head.pack, revision: note.rev };
}

function unpack(text, expected) {
  if (!DIGEST.test(expected) || sha256Hex(text) !== expected) throw new Error('invalid Circle pack digest');
  const row = decode(text, 'Git pack');
  const buf = Buffer.from(row.data, 'base64');
  if (!buf.length || buf.length > PACK_BYTES || buf.subarray(0, 4).toString('ascii') !== 'PACK' ||
      buf.toString('base64') !== row.data || row.pack !== sha256Hex(buf) ||
      (row.parent || row.previous ? !OID.test(row.parent) || !DIGEST.test(row.previous) : row.parent !== '' || row.previous !== '')) {
    throw new Error('invalid Git pack contents or previous link');
  }
  return row;
}

export async function gitSegment(client, address, hash) {
  if (!DIGEST.test(hash)) throw new Error('invalid Git segment ID');
  await gitHead(client, address);
  const hit = await locateRecord(client, objectSlot(hash));
  if (!hit?.data.archived || !hit.data.tags?.includes(LOCAL_ONLY_TAG)) throw new Error('missing encrypted Git segment');
  return unpack(hit.data.body, hash);
}

export function gitReviewCode(root, before, tip) {
  if (!CIRCLE_RE.test(root) || (before && !OID.test(before)) || !OID.test(tip)) throw new Error('invalid Git reference');
  return sha256Hex(JSON.stringify([VERSION, root, before, tip])).slice(0, 16);
}

export async function saveGitSegment(client, { address, before, tip, data, confirm, expandOnce = false }, onReceipt = null) {
  let current = await gitHead(client, address);
  if (current.tip === tip) return { tip, writes: 0, existing: true };
  if (current.tip !== before) throw new Error('main moved. Fetch and reconcile changes before pushing.');
  if (confirm !== gitReviewCode(current.root, before, tip)) throw new Error('preview the commits and approve this exact push');
  const raw = Buffer.from(data, 'base64');
  const text = JSON.stringify({ schema: VERSION, tip, parent: before, previous: current.pack, pack: sha256Hex(raw), data });
  const digest = sha256Hex(text);
  unpack(text, digest);
  let segment = await locateRecord(client, objectSlot(digest));
  const expansion = await prepareSpace(client, estimatedRecordBytes(segment ? '' : text, 4096), { expandOnce });
  const latest = await gitHead(client, address);
  if (latest.tip !== before || latest.pack !== current.pack) throw new Error('main changed during review. Fetch first.');
  current = latest;
  let writes = 0;
  if (!segment) {
    const saved = await client.putContext({
      slot: objectSlot(digest), title: 'Encrypted Git objects', summary: 'Markdown checkout', body: text,
      tags, archive: true, expectedRev: 0, onReceipt
    });
    writes = saved.blob_ids.length + 1;
    segment = await locateRecord(client, objectSlot(digest));
  }
  if (!segment?.data.archived || !segment.data.tags.includes(LOCAL_ONLY_TAG)) throw new Error('could not verify encrypted Git segment');
  unpack(segment.data.body, digest);
  const head = await client.putContext({
    slot: HEAD_SLOT, title: 'Git · main', summary: 'Markdown checkout', tags,
    body: JSON.stringify({ schema: VERSION, tip, pack: digest }), expectedRev: current.revision, onReceipt
  });
  const verified = await gitHead(client, address);
  if (verified.tip !== tip || verified.pack !== digest) throw new Error('check remote main before retrying this push');
  return { tip, writes: writes + 1, tx_hash: head.tx_hash, expansion };
}
