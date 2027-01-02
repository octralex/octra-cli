import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { killProcessGroup } from './fs-safe.js';
import { AuthError, IoError, ValidationError } from './errors.js';
const credential =
  /^(?:OCTRA_(?:CLOUD_)?(?:OWNER_TOKEN|PASSWORD|NEW_PASSWORD|VAULT|PRIVATE_KEY|WALLET_KEY|SECRET|PASSPHRASE)|ETHERSCAN_API_KEY)$/i;
const reserved =
  /^(?:OCTRA_|LD_|DYLD_|NODE_|NPM_CONFIG_|BASH|ZDOTDIR|SHELLOPTS|ZSH|KSH|PERL|PYTHON|RUBY|GEM_|JAVA_|JDK_|_JAVA_|GIT_|SSH_|GPG_|XDG_|COMSPEC|PS[0-9]|LUA_|RUST|CARGO_|OPENSSL_|SSL_CERT|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|[A-Z0-9_]*PATH$|HOME$|ENV$|SHELL$|PWD$|IFS$|CDPATH$|TMPDIR$|__PROTO__$|CONSTRUCTOR$|PROTOTYPE$)/i;
const allowedSecretEnv = new Set(['NPM_TOKEN', 'CARGO_REGISTRY_TOKEN', 'RUST_LOG']);
const allowedSecretPattern = /^CARGO_REGISTRIES_[A-Z0-9_]+_TOKEN$/i;
export const childEnvironment = (source = process.env) =>
  Object.fromEntries(Object.entries(source).filter(([name]) => !credential.test(name)));
export function addSecretEnvironment(target, record) {
  const valid = record && !record.archived && !record.legacy && ['secret', 'env'].includes(record.kind);
  if (!valid || !['env-only', 'agent-readable'].includes(record.policy))
    throw new AuthError('exec requires an env-only or agent-readable secret');
  const upperName = String(record.name).toUpperCase();
  const name = upperName.replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const entries = record.env ?? { [name]: record.value };
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new ValidationError('invalid secret environment');
  const vars = Object.entries(entries);
  for (const [key, value] of vars) {
    const upper = key.toUpperCase();
    const isAllowed = allowedSecretEnv.has(upper) || allowedSecretPattern.test(key);
    const validKey = /^[a-z_][a-z0-9_]{0,127}$/i.test(key) && (isAllowed || !reserved.test(key));
    if (!validKey || typeof value !== 'string' || value.includes('\0'))
      throw new ValidationError('exec refused a reserved or invalid environment variable');
  }
  for (const [key, value] of vars) target[key] = value;
  return target;
}
import { isLocalWorkspaceId } from './local-store-format.js';
export function agentEnvironment(id, sock, workspaceOrCircle, circle = undefined) {
  const env = childEnvironment();
  const wsId = String(workspaceOrCircle || '').trim();
  const isLocal = isLocalWorkspaceId(wsId);
  const circleId = circle !== undefined ? String(circle || '').trim() : isLocal ? '' : wsId;
  for (const p of ['OCTRA_', 'OCTRA_CLOUD_']) {
    env[p + 'AGENT'] = id;
    env[p + 'SOCK'] = sock;
    if (circleId && !isLocal) env[p + 'CIRCLE'] = circleId;
    else delete env[p + 'CIRCLE'];
  }
  if (wsId) env.OCTRA_WORKSPACE = wsId;
  else delete env.OCTRA_WORKSPACE;
  return env;
}
function scanDescendantGroups(rootPid) {
  if (process.platform === 'win32' || !Number.isSafeInteger(rootPid) || rootPid <= 1) return [];
  const res = spawnSync('ps', ['-axo', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: 2000 });
  if (res.status !== 0 || !res.stdout) return [];
  const [children, byPgid, pgidOf] = [new Map(), new Map(), new Map()];
  const add = (m, k, v) => (m.get(k) || m.set(k, []).get(k)).push(v);
  for (const line of res.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const [pid, ppid, pgid] = [Number(m[1]), Number(m[2]), Number(m[3])];
    pgidOf.set(pid, pgid);
    add(children, ppid, pid);
    add(byPgid, pgid, pid);
  }
  const [ownPgid, seen, pgids, queue] = [pgidOf.get(process.pid), new Set([rootPid]), new Set(), [rootPid]];
  while (queue.length) {
    const cur = queue.shift();
    const pg = pgidOf.get(cur);
    if (pg > 1 && pg !== ownPgid && pg !== rootPid) pgids.add(pg);
    const peers = pg > 1 && pg !== ownPgid ? byPgid.get(pg) || [] : [];
    for (const next of [...(children.get(cur) || []), ...peers])
      if (next > 1 && next !== process.pid && !seen.has(next)) seen.add(next) && queue.push(next);
  }
  return [...pgids];
}
export const runProcess = (
  cmd,
  args,
  { cwd, env = childEnvironment(), printMode = true, signal, timeoutMs, maxBytes = 4194304, onChild, timeoutMessage } = {}
) =>
  new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const detached = printMode && process.platform !== 'win32';
    const child = spawn(cmd, args, { env, cwd, detached, stdio: printMode ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
    onChild?.(child);
    let failure, timer, force, drain, done;
    const extraGroups = new Set();
    const kill = sig => {
      if (detached && child.pid) for (const pg of scanDescendantGroups(child.pid)) extraGroups.add(pg);
      const targets = detached ? [child.pid, ...extraGroups] : [null];
      for (const pg of targets) {
        try {
          if (pg === null) child.kill(sig);
          else killProcessGroup(pg, sig);
        } catch (err) {
          failure ??= err;
        }
      }
    };
    function finish(code, sig) {
      if (done) return;
      done = true;
      if (detached) kill('SIGKILL');
      for (const t of [timer, force, drain]) clearTimeout(t);
      signal?.removeEventListener('abort', cancel);
      onChild?.(null);
      if (failure) return reject(failure);
      resolve({ code: code ?? 1, signal: sig || null, stdout: stdout(), stderr: stderr() });
    }
    function stop(err) {
      if (done || failure) return;
      failure = err;
      kill('SIGTERM');
      force = setTimeout(() => kill('SIGKILL'), Math.min(2000, Math.max(150, (timeoutMs || 4000) / 2))).unref();
    }
    const cancel = () => stop(signal.reason || new IoError('cancelled'));
    function collect(stream) {
      let size = 0;
      const chunks = [];
      stream?.on('data', chunk => {
        size += chunk.length;
        if (size > maxBytes) stop(new IoError(cmd + ' output exceeds limit'));
        else chunks.push(chunk);
      });
      return () => Buffer.concat(chunks).toString('utf8').trim();
    }
    const [stdout, stderr] = [collect(child.stdout), collect(child.stderr)];
    child.once('error', err => {
      failure = err;
      finish(null, null);
    });
    child.once('exit', (code, sig) => {
      if (done || !detached) return;
      kill('SIGKILL');
      drain = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code, sig);
      }, 500).unref();
    });
    child.once('close', finish);
    signal?.addEventListener('abort', cancel, { once: true });
    if (timeoutMs) timer = setTimeout(() => stop(new IoError(timeoutMessage || cmd + ' timed out')), timeoutMs).unref();
  });
export function resolveExecutable(cmd, env = process.env) {
  const name = String(cmd || '').trim();
  if (!name || /[\x00-\x1f\x7f]/.test(name)) return null;
  const isExec = file => {
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) return false;
      fs.accessSync(file, fs.constants.X_OK);
      return true;
    } catch (err) {
      if (['ENOENT', 'EACCES', 'EPERM', 'EIO', 'ESTALE', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG'].includes(err?.code)) return false;
      throw err;
    }
  };
  if (name.includes('/') || name.includes(path.sep)) return isExec(name) ? name : null;
  for (const dir of String(env?.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (isExec(candidate)) return candidate;
  }
  return null;
}
