import { spawnSync } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CIRCLE_RE, sha256Hex, ensure } from './crypto-kdf.js';
import { IoError, ProtocolError, ValidationError } from './errors.js';
import { ensureDirSecure, removeIfExists, writeAtomic, writeExclusive } from './fs-safe.js';
import { gitReviewCode, PACK_BYTES, MAX_PACK_OBJECTS, MAX_PACK_INFLATED, preflightPackBuffer } from './git-store.js';
import { markdownText } from './handoff-markdown.js';
import { clean } from './terminal-input.js';
const proto = (ok, msg) => ensure(ok, msg, ProtocolError);
const [MAX_OUTPUT, OID] = [32 * 1024 * 1024, /^[a-f0-9]{40}$/];
const [REMOTE, MAIN] = ['refs/remotes/origin/main', 'refs/heads/main'];
const GIT_ISO = { LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull };
const BASE_ENV = { ...GIT_ISO, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' };
const CONFIG = [
  'core.hooksPath=' + os.devNull,
  'core.fsmonitor=false',
  'core.autocrlf=false',
  'protocol.ext.allow=never',
  'commit.gpgSign=false'
].flatMap(v => ['-c', v]);
const ROOT_FILE = /^(?:agents|readme|identity|conventions|charter)\.md$/i;
const NOTE_FILE =
  /^(?:handoffs|memory|projects|patterns|decisions|knowledge|findings|questions|quests|todos|reflections|context)\/.+\.md$/i;
export { preflightPackBuffer };
export function checkoutPath(name) {
  const ok = p => p && !p.startsWith('.') && !/[. ]$/.test(p) && !/[\\:\x00-\x1f\x7f]/.test(p);
  return name.split('/').every(ok) && (ROOT_FILE.test(name) || NOTE_FILE.test(name));
}
export function circleRemote(url) {
  const address = /^octra:\/\/([^/]+)\/memory\/?$/.exec(url)?.[1];
  proto(address && CIRCLE_RE.test(address), 'expected octra://<circle address>/memory');
  return address;
}
export const gitWorkspace = (cwd = process.cwd(), dir = '') => workspaceWithObjects(cwd, dir, {});
function workspaceWithObjects(cwd, dir, envObjects) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...BASE_ENV, ...(dir ? { GIT_DIR: dir } : {}), ...envObjects };
  function git(args, { input, allow = false, binary = false, limit = MAX_OUTPUT } = {}) {
    const r = spawnSync('git', [...CONFIG, ...args], { cwd, env, input, maxBuffer: limit, timeout: 30000, windowsHide: true });
    if (r.error?.code === 'ENOENT') throw new IoError('install git to use the optional markdown checkout', { cause: r.error });
    if (r.error?.code === 'ENOBUFS')
      throw new ValidationError('git batch is too large. push fewer changes at a time.', { cause: r.error });
    if (r.error) throw new IoError(r.error.message, { cause: r.error });
    if (r.status !== 0) {
      if (allow) return null;
      throw new ProtocolError(clean(r.stderr?.toString('utf8')).trim().slice(0, 280) || 'git ' + args[0] + ' failed');
    }
    return binary ? r.stdout : r.stdout.toString('utf8').trimEnd();
  }
  const exists = oid => OID.test(oid) && git(['cat-file', '-e', oid + '^{commit}'], { allow: true }) !== null;
  const isAncestor = (old, tip) =>
    !old || (exists(old) && git(['merge-base', '--is-ancestor', old, tip], { allow: true }) !== null);
  function inspect(before, tip) {
    ensure(OID.test(tip) && (!before || OID.test(before)), 'expected a SHA-1 git checkout');
    ensure(isAncestor(before, tip), 'main is ahead or histories diverged. pull and reconcile changes first.');
    proto(git(['rev-parse', '--is-shallow-repository']) === 'false', 'use a complete git history');
    const revArgs = ['rev-list', '--max-count=257', tip, ...(before ? ['^' + before] : [])];
    const commits = git(revArgs).split('\n').filter(Boolean);
    ensure(commits.length <= 256, 'push up to 256 commits at a time');
    const seen = new Set();
    let [bytes, files] = [0, 0];
    for (const oid of commits) {
      ensure(OID.test(oid), 'invalid git history');
      const tree = git(['ls-tree', '-r', '-z', '--full-tree', oid], { binary: true });
      proto(isUtf8(tree), 'use UTF-8 markdown filenames');
      const names = new Set();
      for (const entry of tree.toString('utf8').split('\0').filter(Boolean)) {
        const parts = /^100644 blob ([a-f0-9]{40})\t(.+)$/.exec(entry);
        const bad = 'only regular markdown in workspace folders can be synced. check every included commit.';
        ensure(parts && checkoutPath(parts[2]), bad);
        const key = parts[2].normalize('NFC').toLowerCase();
        ensure(!names.has(key), 'conflicting markdown names across platforms');
        names.add(key);
        seen.add(parts[1]);
      }
      if (oid === tip) files = names.size;
    }
    if (seen.size) {
      const opts = { input: [...seen].join('\n') + '\n', binary: true, limit: MAX_OUTPUT + seen.size * 80 };
      const batch = git(['cat-file', '--batch'], opts);
      let offset = 0;
      for (const oid of seen) {
        const end = batch.indexOf(10, offset);
        ensure(end !== -1, 'incomplete git object list');
        const [id, type, length] = batch.subarray(offset, end).toString('ascii').split(' ');
        const size = Number(length);
        const ok = id === oid && type === 'blob' && Number.isSafeInteger(size) && size >= 0 && end + size + 1 < batch.length;
        proto(ok, 'incomplete markdown content');
        bytes += size;
        proto(bytes <= MAX_OUTPUT, 'checkout exceeds the 32 MiB text review limit');
        offset = end + size + 2;
        markdownText(batch.subarray(end + 1, offset - 1));
      }
      ensure(offset === batch.length, 'unexpected git object data');
    }
    return { files, commits: commits.length, bytes };
  }
  const rootUrl = () => circleRemote(git(['remote', 'get-url', 'origin']));
  function validatePack(row, input) {
    preflightPackBuffer(input);
    const source = git(['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
    const okSrc = path.isAbsolute(source) && !source.includes(path.delimiter) && !/[\r\n]/.test(source);
    proto(okSrc, 'unsupported git object directory');
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-objects-'));
    const packDir = path.join(sandbox, 'pack');
    ensureDirSecure(packDir);
    try {
      const staged = workspaceWithObjects(cwd, dir, { GIT_OBJECT_DIRECTORY: sandbox, GIT_ALTERNATE_OBJECT_DIRECTORIES: source });
      staged.git(['index-pack', '--strict', '--stdin'], { input });
      const idxFiles = fs.existsSync(packDir) ? fs.readdirSync(packDir).filter(f => f.endsWith('.idx')) : [];
      ensure(idxFiles.length, 'missing git pack index');
      const oidOf = l => /^([a-f0-9]{40})\s+(?:commit|tree|blob|tag)\s+\d+\s+\d+\s+\d+/.exec(l.trim())?.[1];
      const oids = idxFiles.flatMap(idx =>
        staged
          .git(['verify-pack', '-v', path.join(packDir, idx)])
          .split('\n')
          .map(oidOf)
          .filter(Boolean)
      );
      proto(oids.length <= MAX_PACK_OBJECTS, 'git pack exceeds object count limit');
      if (oids.length) {
        const checked = staged.git(['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], {
          input: oids.join('\n') + '\n'
        });
        let totalInflated = 0;
        for (const line of checked.split('\n')) {
          const m = /^[a-f0-9]{40}\s+(?:commit|tree|blob|tag)\s+(\d+)$/.exec(line.trim());
          if (!m) continue;
          const inflated = Number(m[1]);
          proto(Number.isSafeInteger(inflated) && inflated <= PACK_BYTES, 'git pack object exceeds 2 MiB inflated size limit');
          proto((totalInflated += inflated) <= MAX_PACK_INFLATED, 'git pack exceeds total inflated size limit');
        }
      }
      proto(staged.exists(row.tip), 'expected commit was missing from the git pack');
      staged.inspect(row.parent, row.tip);
    } finally {
      removeIfExists(sandbox, { recursive: true });
    }
  }
  return { git, exists, inspect, isAncestor, rootUrl, validatePack };
}
export async function fetchGit(repo, run, state) {
  let tip = state.tip,
    hash = state.pack,
    bytes = 0;
  const trustedTip = repo.git(['rev-parse', '--verify', REMOTE + '^{commit}'], { allow: true }) || '';
  const [pending, seen] = [[], new Set()];
  const pullSegment = async (wantTip, wantHash, visited) => {
    visited.add(wantHash);
    const row = await run({ action: 'git-get', address: state.root, hash: wantHash });
    proto(row.tip === wantTip, 'unexpected commit at this circle revision');
    bytes += row.data.length;
    proto(bytes <= 64 * 1024 * 1024, 'checkout exceeds the 64 MiB transfer limit');
    return row;
  };
  while (tip && (!repo.exists(tip) || (trustedTip && tip !== trustedTip))) {
    if (tip === trustedTip) break;
    proto(hash && !seen.has(hash) && pending.length < 1024, 'incomplete or oversized circle history');
    const row = await pullSegment(tip, hash, seen);
    pending.push(row);
    [tip, hash] = [row.parent, row.previous];
  }
  if (tip && !trustedTip) {
    const [walkSeen, segments] = [new Set(seen), []];
    for (let walkTip = tip, walkHash = hash; walkTip;) {
      if (!walkHash || walkSeen.has(walkHash) || segments.length >= 1024) {
        repo.inspect('', walkTip);
        break;
      }
      const row = await pullSegment(walkTip, walkHash, walkSeen);
      segments.push({ parent: row.parent, tip: row.tip });
      [walkTip, walkHash] = [row.parent, row.previous];
    }
    for (const seg of segments.reverse()) repo.inspect(seg.parent, seg.tip);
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
  const [review, code] = [repo.inspect(state.tip, tip), gitReviewCode(state.root, state.tip, tip)];
  const input = tip + '\n' + (state.tip ? '^' + state.tip + '\n' : '');
  const buf = repo.git(['pack-objects', '--stdout', '--revs'], { input, binary: true, limit: PACK_BYTES + 1 });
  proto(buf.length <= PACK_BYTES, 'commit pack exceeds 2 MiB. split the changes.');
  preflightPackBuffer(buf);
  const { root, tip: previous } = state;
  const max_writes = 2 + Math.ceil((4 * Math.ceil(buf.length / 3) + 512) / 32768);
  if (!confirm || dryRun) return { ...review, root, previous, tip, confirm: code, pack_bytes: buf.length, max_writes };
  ensure(confirm === code, 'commits changed. review the new push first.');
  const options = { address: root, before: previous, tip, data: buf.toString('base64'), confirm, expandOnce };
  return run({ action: 'git-put', options });
}
export async function createCheckout(run, folder, { project = true } = {}) {
  ensure(folder && typeof folder === 'string', 'provide a new checkout directory');
  const state = await run({ action: 'git-head' });
  const cwd = path.resolve(folder);
  fs.mkdirSync(cwd, { mode: 0o700 });
  const repo = gitWorkspace(cwd),
    { git } = repo;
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
    const key = name.normalize('NFC').toLowerCase();
    ensure(checkoutPath(name) && !paths.has(key), 'invalid or duplicate checkout path');
    paths.add(key);
    const dest = path.join(cwd, name);
    ensureDirSecure(path.dirname(dest));
    writeExclusive(dest, markdownText(body));
  }
  if (files.length) {
    git(['add', '--all']);
    git(['-c', 'user.name=octra', '-c', 'user.email=octra@localhost', 'commit', '-qm', 'open circle memory']);
  }
  const tip = git(['rev-parse', '--verify', 'HEAD'], { allow: true }) || '';
  const count = git(['ls-files', '-z']).split('\0').filter(Boolean).length;
  return { directory: cwd, root: state.root, tip, files: count, source: state.tip ? 'main' : 'circle records', writes: 0 };
}
export async function syncCheckout(run, cwd, opts = {}) {
  const repo = gitWorkspace(cwd),
    address = repo.rootUrl();
  const state = await run({ action: 'git-head', address });
  ensure(repo.git(['symbolic-ref', '--quiet', 'HEAD']) === MAIN, 'switch to main first');
  ensure(!repo.git(['status', '--porcelain']), 'commit or set aside local changes first');
  const result = await pushGit(repo, run, state, opts);
  if (result.tip && !result.confirm) repo.git(['update-ref', REMOTE, result.tip]);
  return result;
}
function checkedDestination(dir, name) {
  ensure(checkoutPath(name), 'unexpected checkout path');
  const parts = name.split('/');
  let current = dir;
  for (const [i, segment] of parts.entries()) {
    current = path.join(current, segment);
    const s = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!s) continue;
    const ok = !s.isSymbolicLink() && (i + 1 === parts.length ? s.isFile() && s.nlink <= 1 : s.isDirectory());
    ensure(ok, 'choose a checkout with ordinary folders and markdown files');
  }
  return current;
}
export async function refreshCheckout(run, cwd, { apply = '' } = {}) {
  const repo = gitWorkspace(cwd),
    { git } = repo,
    address = repo.rootUrl();
  const state = await run({ action: 'git-head', address });
  const tip = git(['rev-parse', '--verify', 'HEAD'], { allow: true }) || '';
  ensure(
    git(['symbolic-ref', '--quiet', 'HEAD']) === MAIN && !git(['status', '--porcelain']),
    'open main and commit or set aside local changes first'
  );
  ensure(!state.tip || (tip && repo.isAncestor(state.tip, tip)), 'pull the saved branch and reconcile changes first');
  const dir = git(['rev-parse', '--show-toplevel']);
  const files = await run({ action: 'checkout-files', address });
  const [changes, writes, seenPaths] = [[], [], new Set()];
  for (const item of files) {
    const key = String(item.name || '')
      .normalize('NFC')
      .toLowerCase();
    ensure(!seenPaths.has(key), 'two records map to one Markdown path. Export separately.');
    seenPaths.add(key);
    const [body, dest] = [markdownText(item.body), checkedDestination(dir, item.name)];
    const exists = fs.existsSync(dest),
      current = exists ? fs.readFileSync(dest) : null;
    if (current?.equals(Buffer.from(body))) continue;
    ensure(
      !exists || git(['-C', dir, 'ls-files', '--error-unmatch', '--', item.name], { allow: true }) !== null,
      'an untracked file has the name of an incoming record'
    );
    const change = { name: item.name, before: current ? sha256Hex(current) : '', after: sha256Hex(body) };
    changes.push(change);
    writes.push({ change, dest, body });
  }
  const review = sha256Hex(JSON.stringify([address, tip, changes])).slice(0, 16);
  if (!apply || !changes.length) return { root: address, changes, apply: changes.length ? review : '', writes: 0 };
  ensure(apply === review, 'checkout or circle changed. review again before applying.');
  for (const { change, dest, body } of writes) {
    checkedDestination(dir, change.name);
    ensure(!change.before || sha256Hex(fs.readFileSync(dest)) === change.before, 'local file changed. review git status.');
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    if (change.before) writeAtomic(dest, body, 0o600, { secureParent: false });
    else writeExclusive(dest, body);
  }
  return { root: address, changed: changes.map(c => c.name), writes: 0 };
}
export function checkoutNote(file, cwd = process.cwd()) {
  ensure(typeof file === 'string' && file, 'choose one committed markdown note');
  const repo = gitWorkspace(cwd);
  const dir = fs.realpathSync(repo.git(['rev-parse', '--show-toplevel']));
  const resolved = path.resolve(fs.realpathSync(cwd), file);
  let root = dir;
  if (path.isAbsolute(file) && !resolved.startsWith(dir + path.sep)) {
    let prefix = path.parse(resolved).root;
    for (const seg of resolved.slice(prefix.length).split(path.sep).slice(0, -1)) {
      prefix = path.join(prefix, seg);
      if (fs.existsSync(prefix) && fs.realpathSync(prefix) === dir) {
        root = prefix;
        break;
      }
    }
  }
  const name = path.relative(root, resolved).split(path.sep).join('/');
  const note = name.includes('/') && !name.startsWith('handoffs/') && name === name.toLowerCase();
  ensure(
    note && checkoutPath(name) && !/\s/.test(name),
    'choose a lowercase memory or project note. for jobs use octra handoff import.'
  );
  const target = checkedDestination(dir, name);
  ensure(fs.existsSync(target), 'choose an existing committed markdown note');
  const body = markdownText(fs.readFileSync(target));
  const main = repo.git(['symbolic-ref', '--quiet', 'HEAD'], { allow: true }) === MAIN;
  const committed = repo.git(['cat-file', 'blob', 'HEAD:' + name], { binary: true, allow: true });
  ensure(main && Boolean(committed?.equals(Buffer.from(body))), 'commit this exact file on main before sharing');
  return { slot: name.slice(0, -3), body, address: repo.rootUrl() };
}
