import { spawnSync } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { CIRCLE_RE, sha256Hex } from './crypto.mjs';
import { gitReviewCode, PACK_BYTES } from './git-store.mjs';
import { markdownText } from './handoff-markdown.mjs';
import { clean } from './terminal.mjs';

const REMOTE = 'refs/remotes/origin/main';
const MAIN = 'refs/heads/main';
const MAX_OUTPUT = 32 * 1024 * 1024;
const MAX_PACK_OBJECTS = 16384;
const MAX_PACK_INFLATED = 128 * 1024 * 1024;
const OID = /^[a-f0-9]{40}$/;

function readDeltaVarint(buf, pos) {
  let val = 0;
  let shift = 0;
  while (pos < buf.length && shift <= 35) {
    const b = buf[pos++];
    val += (b & 0x7f) * (2 ** shift);
    if (!(b & 0x80)) return { val, pos };
    shift += 7;
  }
  throw new Error('invalid git delta header');
}

export function preflightPackBuffer(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || '');
  if (buf.length < 32 || buf.subarray(0, 4).toString('ascii') !== 'PACK') {
    throw new Error('invalid git pack header');
  }
  if (buf.length > PACK_BYTES) {
    throw new Error('git pack exceeds 2 MiB compressed size limit');
  }
  const version = buf.readUInt32BE(4);
  const count = buf.readUInt32BE(8);
  if ((version !== 2 && version !== 3) || count > MAX_PACK_OBJECTS) {
    throw new Error('unsupported git pack version or object count');
  }
  let pos = 12;
  const end = buf.length - 20;
  let totalInflated = 0;
  let totalZlibOut = 0;
  for (let i = 0; i < count; i++) {
    if (pos >= end) throw new Error('truncated git pack object');
    let b = buf[pos++];
    const type = (b >> 4) & 7;
    if (type === 0 || type === 5) throw new Error('invalid git pack object type');
    let size = b & 0x0f;
    let shift = 4;
    while (b & 0x80) {
      if (pos >= end || shift > 35) throw new Error('invalid git pack object size');
      b = buf[pos++];
      size += (b & 0x7f) * (2 ** shift);
      shift += 7;
    }
    if (!Number.isSafeInteger(size) || size > PACK_BYTES) {
      throw new Error('git pack object exceeds 2 MiB inflated size limit');
    }
    if (type === 6) {
      if (pos >= end) throw new Error('truncated git ofs-delta');
      let c = buf[pos++];
      let steps = 0;
      while (c & 0x80) {
        if (pos >= end || ++steps > 10) throw new Error('invalid git ofs-delta offset');
        c = buf[pos++];
      }
    } else if (type === 7) {
      pos += 20;
      if (pos > end) throw new Error('truncated git ref-delta');
    }
    let inf;
    try {
      inf = zlib.inflateSync(buf.subarray(pos, end), { info: true, maxOutputLength: PACK_BYTES + 1 });
    } catch {
      throw new Error('git pack object exceeds 2 MiB inflated size limit');
    }
    if (inf.buffer.length > PACK_BYTES) {
      throw new Error('git pack object exceeds 2 MiB inflated size limit');
    }
    totalZlibOut += inf.buffer.length;
    if (totalZlibOut > MAX_PACK_INFLATED) {
      throw new Error('git pack exceeds total inflated size limit');
    }
    let effectiveSize = inf.buffer.length;
    if (type === 6 || type === 7) {
      const src = readDeltaVarint(inf.buffer, 0);
      const tgt = readDeltaVarint(inf.buffer, src.pos);
      if (!Number.isSafeInteger(tgt.val) || tgt.val > PACK_BYTES) {
        throw new Error('git pack delta exceeds 2 MiB target size limit');
      }
      effectiveSize = tgt.val;
    }
    totalInflated += effectiveSize;
    if (totalInflated > MAX_PACK_INFLATED) {
      throw new Error('git pack exceeds total inflated size limit');
    }
    pos += inf.engine.bytesWritten;
  }
  if (pos !== end) throw new Error('trailing data in git pack');
  return { count, totalInflated, totalZlibOut };
}
const safeGitEnv = dir => ({
  PATH: process.env.PATH, HOME: process.env.HOME, LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: osNull(), GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
  ...(dir ? { GIT_DIR: dir } : {})
});
function osNull() {
  return process.platform === 'win32' ? 'NUL' : '/dev/null';
}

export function checkoutPath(name) {
  const parts = name.split('/');
  return parts.every(p => p && !p.startsWith('.') && !p.endsWith('.') && !p.endsWith(' ') && !/[\\:\x00-\x1f\x7f]/.test(p)) &&
    (/^(?:agents|readme|identity|conventions|charter)\.md$/i.test(name) ||
      /^(?:handoffs|memory|projects|patterns|decisions|knowledge|findings|questions|quests|todos|reflections|context)\/.+\.md$/i.test(name));
}

export function circleRemote(url) {
  const address = /^octra:\/\/([^/]+)\/memory\/?$/.exec(url)?.[1];
  if (!address || !CIRCLE_RE.test(address)) throw new Error('expected octra://<circle address>/memory');
  return address;
}

export function gitWorkspace(cwd = process.cwd(), dir = '') {
  return workspaceWithObjects(cwd, dir, {});
}

function workspaceWithObjects(cwd, dir, envObjects) {
  const env = { ...safeGitEnv(dir), ...envObjects };
  function git(args, { input, allow = false, binary = false, limit = MAX_OUTPUT } = {}) {
    const r = spawnSync('git', [
      '-c', 'core.hooksPath=' + osNull(),
      '-c', 'core.fsmonitor=false',
      '-c', 'core.autocrlf=false',
      '-c', 'protocol.ext.allow=never',
      '-c', 'commit.gpgSign=false',
      ...args
    ], { cwd, env, input, maxBuffer: limit, timeout: 30000, windowsHide: true });
    if (r.error?.code === 'ENOENT') throw new Error('install git to use the optional markdown checkout');
    if (r.error?.code === 'ENOBUFS') throw new Error('git batch is too large. push fewer changes at a time.');
    if (r.error) throw r.error;
    if (r.status !== 0) {
      if (allow) return null;
      throw new Error(clean(r.stderr?.toString('utf8')).trim().slice(0, 280) || 'git ' + args[0] + ' failed');
    }
    return binary ? r.stdout : r.stdout.toString('utf8').trimEnd();
  }
  const exists = oid => OID.test(oid) && git(['cat-file', '-e', oid + '^{commit}'], { allow: true }) !== null;
  const isAncestor = (old, tip) => !old || (exists(old) && git(['merge-base', '--is-ancestor', old, tip], { allow: true }) !== null);
  function inspect(before, tip) {
    if (!OID.test(tip) || (before && !OID.test(before))) throw new Error('expected a SHA-1 git checkout');
    if (!isAncestor(before, tip)) throw new Error('main is ahead or histories diverged. pull and reconcile changes first.');
    if (git(['rev-parse', '--is-shallow-repository']) !== 'false') throw new Error('use a complete git history');
    const commits = git(['rev-list', '--max-count=257', tip, ...(before ? ['^' + before] : [])]).split('\n').filter(Boolean);
    if (commits.length > 256) throw new Error('push up to 256 commits at a time');
    const seen = new Set();
    let bytes = 0, files = 0;
    for (const oid of commits) {
      if (!OID.test(oid)) throw new Error('invalid git history');
      const tree = git(['ls-tree', '-r', '-z', '--full-tree', oid], { binary: true });
      if (!isUtf8(tree)) throw new Error('use UTF-8 markdown filenames');
      const names = new Set();
      for (const entry of tree.toString('utf8').split('\0').filter(Boolean)) {
        const parts = /^100644 blob ([a-f0-9]{40})\t(.+)$/.exec(entry);
        if (!parts || !checkoutPath(parts[2])) throw new Error('only regular markdown in workspace folders can be synced. check every included commit.');
        const key = parts[2].normalize('NFC').toLowerCase();
        if (names.has(key)) throw new Error('conflicting markdown names across platforms');
        names.add(key);
        seen.add(parts[1]);
      }
      if (oid === tip) files = names.size;
    }
    if (seen.size) {
      const input = Array.from(seen).join('\n') + '\n';
      const batch = git(['cat-file', '--batch'], { input, binary: true, limit: MAX_OUTPUT + seen.size * 80 });
      let offset = 0;
      for (const oid of seen) {
        const end = batch.indexOf(10, offset);
        if (end === -1) throw new Error('incomplete git object list');
        const [id, type, length] = batch.subarray(offset, end).toString('ascii').split(' ');
        const size = Number(length);
        if (id !== oid || type !== 'blob' || !Number.isSafeInteger(size) || size < 0 || end + size + 1 >= batch.length) {
          throw new Error('incomplete markdown content');
        }
        bytes += size;
        if (bytes > MAX_OUTPUT) throw new Error('checkout exceeds the 32 MiB text review limit');
        offset = end + size + 2;
        markdownText(batch.subarray(end + 1, offset - 1));
      }
      if (offset !== batch.length) throw new Error('unexpected git object data');
    }
    return { files, commits: commits.length, bytes };
  }
  const rootUrl = () => circleRemote(git(['remote', 'get-url', 'origin']));
  function validatePack(row, input) {
    preflightPackBuffer(input);
    const source = git(['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
    if (!path.isAbsolute(source) || source.includes(path.delimiter) || /[\r\n]/.test(source)) throw new Error('unsupported git object directory');
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-objects-'));
    const packDir = path.join(sandbox, 'pack');
    fs.mkdirSync(packDir, { recursive: true, mode: 0o700 });
    try {
      const staged = workspaceWithObjects(cwd, dir, {
        GIT_OBJECT_DIRECTORY: sandbox, GIT_ALTERNATE_OBJECT_DIRECTORIES: source
      });
      staged.git(['index-pack', '--strict', '--stdin'], { input });
      const idxFiles = fs.existsSync(packDir) ? fs.readdirSync(packDir).filter(f => f.endsWith('.idx')) : [];
      if (!idxFiles.length) throw new Error('missing git pack index');
      const oids = [];
      for (const idx of idxFiles) {
        const listing = staged.git(['verify-pack', '-v', path.join(packDir, idx)]);
        for (const line of listing.split('\n')) {
          const m = /^([a-f0-9]{40})\s+(?:commit|tree|blob|tag)\s+(\d+)\s+\d+\s+\d+/.exec(line.trim());
          if (!m) continue;
          oids.push(m[1]);
        }
      }
      if (oids.length > MAX_PACK_OBJECTS) throw new Error('git pack exceeds object count limit');
      if (oids.length) {
        const checked = staged.git(['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], {
          input: oids.join('\n') + '\n'
        });
        let totalInflated = 0;
        for (const line of checked.split('\n')) {
          const m = /^[a-f0-9]{40}\s+(?:commit|tree|blob|tag)\s+(\d+)$/.exec(line.trim());
          if (!m) continue;
          const inflated = Number(m[1]);
          if (!Number.isSafeInteger(inflated) || inflated > PACK_BYTES) {
            throw new Error('git pack object exceeds 2 MiB inflated size limit');
          }
          totalInflated += inflated;
          if (totalInflated > MAX_PACK_INFLATED) {
            throw new Error('git pack exceeds total inflated size limit');
          }
        }
      }
      if (!staged.exists(row.tip)) throw new Error('expected commit was missing from the git pack');
      staged.inspect(row.parent, row.tip);
    } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
  }
  return { git, exists, inspect, isAncestor, rootUrl, validatePack };
}

export async function fetchGit(repo, run, state) {
  let tip = state.tip, hash = state.pack;
  const trustedTip = repo.git(['rev-parse', '--verify', REMOTE + '^{commit}'], { allow: true }) || '';
  const pending = [], seen = new Set();
  let bytes = 0;
  while (tip && (!repo.exists(tip) || (trustedTip && tip !== trustedTip))) {
    if (tip === trustedTip) break;
    if (!hash || seen.has(hash) || pending.length >= 1024) throw new Error('incomplete or oversized circle history');
    seen.add(hash);
    const row = await run({ action: 'git-get', address: state.root, hash });
    if (row.tip !== tip) throw new Error('unexpected commit at this circle revision');
    bytes += row.data.length;
    if (bytes > 64 * 1024 * 1024) throw new Error('checkout exceeds the 64 MiB transfer limit');
    pending.push(row);
    tip = row.parent;
    hash = row.previous;
  }
  if (tip && tip !== trustedTip) {
    if (trustedTip) {
      repo.inspect(trustedTip, tip);
    } else {
      let walkTip = tip;
      let walkHash = hash;
      const walkSeen = new Set(seen);
      const segments = [];
      while (walkTip) {
        if (!walkHash || walkSeen.has(walkHash) || segments.length >= 1024) {
          repo.inspect('', walkTip);
          break;
        }
        walkSeen.add(walkHash);
        const row = await run({ action: 'git-get', address: state.root, hash: walkHash });
        if (row.tip !== walkTip) throw new Error('unexpected commit at this circle revision');
        bytes += row.data.length;
        if (bytes > 64 * 1024 * 1024) throw new Error('checkout exceeds the 64 MiB transfer limit');
        segments.push({ parent: row.parent, tip: row.tip });
        walkTip = row.parent;
        walkHash = row.previous;
      }
      for (const seg of segments.reverse()) {
        repo.inspect(seg.parent, seg.tip);
      }
    }
  }
  for (const row of pending.reverse()) {
    const input = Buffer.from(row.data, 'base64');
    repo.validatePack(row, input);
    repo.git(['index-pack', '--strict', '--stdin'], { input });
  }
  return state.tip;
}

export async function pushGit(repo, run, state, { confirm = '', expandOnce = false, dryRun = false } = {}) {
  const tip = repo.git(['rev-parse', '--verify', MAIN + '^{commit}']);
  if (tip === state.tip) return { tip, existing: true, writes: 0 };
  const review = repo.inspect(state.tip, tip);
  const code = gitReviewCode(state.root, state.tip, tip);
  const input = tip + '\n' + (state.tip ? '^' + state.tip + '\n' : '');
  const buf = repo.git(['pack-objects', '--stdout', '--revs'], { input, binary: true, limit: PACK_BYTES + 1 });
  if (buf.length > PACK_BYTES) throw new Error('commit pack exceeds 2 MiB. split the changes.');
  preflightPackBuffer(buf);
  if (!confirm || dryRun) return {
    ...review, root: state.root, previous: state.tip, tip, confirm: code, pack_bytes: buf.length,
    max_writes: 2 + Math.ceil((4 * Math.ceil(buf.length / 3) + 512) / 32768)
  };
  if (confirm !== code) throw new Error('commits changed. review the new push first.');
  return run({
    action: 'git-put', options: { address: state.root, before: state.tip, tip, data: buf.toString('base64'), confirm, expandOnce }
  });
}

export async function createCheckout(run, folder, { project = true } = {}) {
  if (!folder || typeof folder !== 'string') throw new Error('provide a new checkout directory');
  const state = await run({ action: 'git-head' });
  const cwd = path.resolve(folder);
  fs.mkdirSync(cwd, { mode: 0o700 });
  const repo = gitWorkspace(cwd);
  const { git } = repo;
  git(['init', '-q', '--object-format=sha1', '-b', 'main']);
  git(['remote', 'add', 'origin', 'octra://' + state.root + '/memory']);
  if (state.tip) {
    await fetchGit(repo, run, state);
    git(['update-ref', REMOTE, state.tip]);
    git(['checkout', '-q', '-b', 'main', '--track', 'origin/main']);
  } else {
    git(['config', 'branch.main.remote', 'origin']);
    git(['config', 'branch.main.merge', MAIN]);
  }
  const files = !state.tip && project ? await run({ action: 'checkout-files' }) : [];
  const paths = new Set();
  for (const { name, body } of files) {
    if (!checkoutPath(name) || paths.has(name.normalize('NFC').toLowerCase())) throw new Error('invalid or duplicate checkout path');
    paths.add(name.normalize('NFC').toLowerCase());
    const dest = path.join(cwd, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.writeFileSync(dest, markdownText(body), { mode: 0o600, flag: 'wx' });
  }
  if (files.length) {
    git(['add', '--all']);
    git(['-c', 'user.name=octra', '-c', 'user.email=octra@localhost', 'commit', '-qm', 'open circle memory']);
  }
  return { directory: cwd, root: state.root, tip: git(['rev-parse', '--verify', 'HEAD'], { allow: true }) || '',
    files: git(['ls-files', '-z']).split('\0').filter(Boolean).length, source: state.tip ? 'main' : 'circle records', writes: 0 };
}

export async function syncCheckout(run, cwd, opts = {}) {
  const repo = gitWorkspace(cwd);
  const address = repo.rootUrl();
  const state = await run({ action: 'git-head', address });
  if (repo.git(['symbolic-ref', '--quiet', 'HEAD']) !== MAIN) throw new Error('switch to main first');
  if (repo.git(['status', '--porcelain'])) throw new Error('commit or set aside local changes first');
  const result = await pushGit(repo, run, state, opts);
  if (result.tip && !result.confirm) repo.git(['update-ref', REMOTE, result.tip]);
  return result;
}

function checkedDestination(dir, name) {
  if (!checkoutPath(name)) throw new Error('unexpected checkout path');
  const parts = name.split('/');
  let current = dir;
  for (const [i, segment] of parts.entries()) {
    current = path.join(current, segment);
    const s = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!s) continue;
    if (s.isSymbolicLink() || (i + 1 === parts.length ? !s.isFile() || s.nlink > 1 : !s.isDirectory())) {
      throw new Error('choose a checkout with ordinary folders and markdown files');
    }
  }
  return current;
}

export async function refreshCheckout(run, cwd, { apply = '' } = {}) {
  const repo = gitWorkspace(cwd);
  const { git } = repo;
  const address = repo.rootUrl();
  const state = await run({ action: 'git-head', address });
  const tip = git(['rev-parse', '--verify', 'HEAD'], { allow: true }) || '';
  if (git(['symbolic-ref', '--quiet', 'HEAD']) !== MAIN || git(['status', '--porcelain'])) throw new Error('open main and commit or set aside local changes first');
  if (state.tip && (!tip || !repo.isAncestor(state.tip, tip))) throw new Error('pull the saved branch and reconcile changes first');
  const dir = git(['rev-parse', '--show-toplevel']);
  const files = await run({ action: 'checkout-files', address });
  const changes = [], writes = [];
  for (const item of files) {
    const dest = checkedDestination(dir, item.name);
    const exists = fs.existsSync(dest);
    const current = exists ? fs.readFileSync(dest) : null;
    if (current?.equals(Buffer.from(item.body))) continue;
    if (exists && git(['-C',dir,'ls-files','--error-unmatch','--',item.name], { allow: true }) === null) throw new Error('an untracked file has the name of an incoming record');
    const change = { name: item.name, before: current ? sha256Hex(current) : '', after: sha256Hex(item.body) };
    changes.push(change);
    writes.push({ change, dest, body: item.body });
  }
  const review = sha256Hex(JSON.stringify([address, tip, changes])).slice(0, 16);
  if (!apply || !changes.length) return { root: address, changes, apply: changes.length ? review : '', writes: 0 };
  if (apply !== review) throw new Error('checkout or circle changed. review again before applying.');
  for (const { change, dest, body } of writes) {
    checkedDestination(dir, change.name);
    if (change.before && sha256Hex(fs.readFileSync(dest)) !== change.before) throw new Error('local file changed. review git status.');
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    if (change.before) {
      const tmp = dest + '.octra-' + randomUUID();
      fs.writeFileSync(tmp, body, { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, dest);
    } else fs.writeFileSync(dest, body, { flag: 'wx', mode: 0o600 });
  }
  return { root: address, changed: changes.map(c => c.name), writes: 0 };
}

export function checkoutNote(file, cwd = process.cwd()) {
  if (typeof file !== 'string' || !file) throw new Error('choose one committed markdown note');
  const repo = gitWorkspace(cwd);
  const dir = fs.realpathSync(repo.git(['rev-parse', '--show-toplevel']));
  const resolved = path.resolve(fs.realpathSync(cwd), file);
  let root = dir;
  if (path.isAbsolute(file) && !resolved.startsWith(dir + path.sep)) {
    const volume = path.parse(resolved).root;
    let prefix = volume;
    for (const segment of resolved.slice(volume.length).split(path.sep).slice(0, -1)) {
      prefix = path.join(prefix, segment);
      if (fs.realpathSync(prefix) === dir) { root = prefix; break; }
    }
  }
  const name = path.relative(root, resolved).split(path.sep).join('/');
  if (!checkoutPath(name) || !name.includes('/') || name.startsWith('handoffs/') || name !== name.toLowerCase() || /\s/.test(name)) {
    throw new Error('choose a lowercase memory or project note. for jobs use octra handoff import.');
  }
  const dest = checkedDestination(dir, name);
  const body = markdownText(fs.readFileSync(dest));
  if (repo.git(['symbolic-ref', '--quiet', 'HEAD']) !== MAIN ||
      !repo.git(['cat-file', 'blob', 'HEAD:' + name], { binary: true }).equals(Buffer.from(body))) {
    throw new Error('commit this exact file on main before sharing');
  }
  return { slot: name.slice(0,-3), body, address: repo.rootUrl() };
}
