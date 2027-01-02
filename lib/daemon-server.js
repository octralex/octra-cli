import { once } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { daemonWorkspaceIdentity, filterProposals } from './daemon-local.js';
import { ensureStateDir, getDefaultSock, getStateDir, ownerSessionToken } from './session-state.js';
import { chmodStrict, ensureDirSecure, removeIfExists, writeAtomic } from './fs-safe.js';
import { AuthError, IoError, ProtocolError, SessionError, ValidationError, errorMessage } from './errors.js';
import { shutdownPvacWorkers } from './pvac-wasm.js';
import * as wire from './wire-protocol.js';
const { isValidReqId } = wire;
function tokenMatches(token, expected) {
  if (!expected || !token || typeof token !== 'string' || token.length > 512) return false;
  const [a, b] = [Buffer.from(token), Buffer.from(expected)];
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function authorize({ op, session_id, owner_token, schema, params }, state) {
  if (state.locked || state.expired || Date.now() >= state.expiresAt) throw new SessionError('session is locked');
  if (!['public', 'shared', 'owner'].includes(schema.auth)) throw new ProtocolError('invalid session schema');
  if ((session_id !== null || schema.auth !== 'public') && session_id !== state.id)
    throw new AuthError('agent session changed. review again');
  const owner =
    !params.callerScope && (tokenMatches(owner_token, state.ownerToken) || tokenMatches(owner_token, state.reauthToken));
  if (!owner && op === 'workspace_record') throw new AuthError('workspace files require a personal owner session');
  if (!owner && op === 'wallet_approve' && params.callerScope) throw new AuthError('agents cannot approve wallet proposals');
  if (!owner && (owner_token !== undefined || schema.auth === 'owner'))
    throw new AuthError('owner approval token required. unlock in octra');
  return owner;
}
const identity = (client, session_id) => daemonWorkspaceIdentity(client, session_id);
async function dispatch(client, state, req, owner, report, reqSignal) {
  const { op } = req;
  if (op === 'ping') {
    const pending_approvals = filterProposals(state.proposals, 'pending', owner).total;
    const auth = { ok: true, unlocked: true, owner_token_required: true, session_protocol: wire.SESSION_PROTOCOL };
    const session = { ...identity(client, state.id), handle: client.handle, key_epoch: client.keyEpoch, pending_approvals };
    const expires_at = state.expiresAt,
      ttl_remaining_sec = Math.max(0, Math.round((expires_at - Date.now()) / 1000));
    return { ...auth, ...session, expires_at, ttl_remaining_sec };
  }
  if (op === 'lock') {
    state.locked = true;
    setTimeout(state.stop, 25);
    return { ok: true, locked: true };
  }
  const { dispatchRpc } = await import('./daemon-ops.js');
  if (state.locked) throw new SessionError('session is locked');
  return dispatchRpc(client, state, req, owner, report, reqSignal);
}
const [MAX_CONNECTIONS, IDLE_TIMEOUT_MS] = [64, 30000];
const [MAX_TOTAL_BUFFERED_BYTES, MAX_PENDING_PER_SOCKET] = [64 * 1024 * 1024, 16];
function serve(socket, client, state, bumpTimer, meta) {
  let [running, closed, queuedBytes, activeReqAc] = [false, false, 0, null];
  const queue = [];
  const account = delta => {
    state.bufferedBytes += delta;
    meta.buffered = reader._bufferedBytes + queuedBytes;
    if (state.bufferedBytes > MAX_TOTAL_BUFFERED_BYTES) {
      clearQueued();
      reader.reset();
      throw new ProtocolError('daemon frame buffer cap exceeded');
    }
  };
  const clearQueued = () => {
    if (queuedBytes) {
      state.bufferedBytes -= queuedBytes;
      queuedBytes = 0;
    }
    queue.length = 0;
    meta.buffered = reader._bufferedBytes;
  };
  const reader = new wire.FrameLineReader(wire.MAX_FRAME_BYTES, account);
  socket.setTimeout(IDLE_TIMEOUT_MS, () => !running && socket.destroy());
  socket
    .on('error', () => socket.destroy())
    .once('close', () => {
      closed = true;
      activeReqAc?.abort();
      clearQueued();
      reader.reset();
    });
  const send = msg => socket.writable && !socket.destroyed && socket.write(wire.encodeFrame(msg));
  async function handle(line) {
    let id = 0;
    const reqAc = new AbortController();
    const onStop = () => reqAc.abort();
    activeReqAc = reqAc;
    if (state.abortController?.signal?.aborted) reqAc.abort();
    else state.abortController?.signal?.addEventListener('abort', onStop, { once: true });
    try {
      const raw = wire.decodeFrameLine(line);
      if (isValidReqId(raw.req_id)) id = raw.req_id;
      const req = wire.validateRequestEnvelope(raw);
      const owner = authorize(req, state);
      if (owner && !req.params.passive) bumpTimer();
      const report = req.progress ? p => send(wire.buildProgressFrame(id, p)) : null;
      const result = await dispatch(client, state, req, owner, report, reqAc.signal);
      send(wire.buildOkResponse(id, result));
    } catch (err) {
      send(wire.buildErrorResponse(id, err));
    } finally {
      activeReqAc = null;
      state.abortController?.signal?.removeEventListener('abort', onStop);
    }
  }
  const failClose = err => {
    if (closed) return;
    closed = true;
    clearQueued();
    reader.reset();
    socket.pause();
    const force = setTimeout(() => socket.destroy(), 500).unref();
    socket.once('close', () => clearTimeout(force));
    socket.end(wire.encodeFrame(wire.buildErrorResponse(0, err)));
  };
  async function drain() {
    if (running || closed) return;
    running = meta.active = true;
    try {
      while (queue.length && !closed && !socket.destroyed) {
        const line = queue.shift();
        queuedBytes -= line.length;
        state.bufferedBytes -= line.length;
        meta.buffered = reader._bufferedBytes + queuedBytes;
        await handle(line);
        if (!closed && queue.length < MAX_PENDING_PER_SOCKET && !socket.destroyed) socket.resume();
      }
    } catch (err) {
      failClose(err);
    } finally {
      running = meta.active = false;
      meta.idleSince = Date.now();
      state.onIdle?.();
    }
  }
  socket.on('data', chunk => {
    if (closed) return;
    meta.idleSince = Date.now();
    try {
      const lines = reader.push(chunk, Math.max(0, MAX_PENDING_PER_SOCKET - queue.length));
      for (const line of lines) {
        queuedBytes += line.length;
        account(line.length);
        queue.push(line);
      }
      if (queue.length >= MAX_PENDING_PER_SOCKET) socket.pause();
      if (queue.length) drain();
    } catch (err) {
      failClose(err);
    }
  });
}
async function listen(server, sockPath) {
  if (process.platform !== 'win32') {
    const bytes = Buffer.byteLength(String(sockPath || ''), 'utf8');
    if (bytes >= 108) throw new ValidationError(`session socket path exceeds 107-byte Unix limit (${bytes} bytes)`);
  }
  const bind = () => once(server.listen(sockPath), 'listening');
  try {
    await bind();
  } catch (err) {
    if (err.code !== 'EADDRINUSE') throw err;
    const prior = fs.lstatSync(sockPath);
    if (!prior.isSocket()) throw err;
    const probe = net.createConnection(sockPath);
    try {
      await once(probe, 'connect', { signal: AbortSignal.timeout(1500) });
      throw err;
    } catch (cause) {
      if (cause.code !== 'ECONNREFUSED') throw err;
    } finally {
      probe.destroy();
    }
    const current = fs.lstatSync(sockPath);
    if (!current.isSocket() || current.ino !== prior.ino || current.dev !== prior.dev) throw err;
    removeIfExists(sockPath);
    await bind();
  }
}
export async function startSessionServer(client, options = {}) {
  const { sockPath = getDefaultSock(), ttlSec = 1800, writePid = false, ownerToken = '', wipeOnClose = true } = options;
  ensureStateDir();
  const stateDir = path.resolve(getStateDir());
  const sockDir = path.resolve(path.dirname(sockPath));
  if (sockDir === stateDir || sockDir.startsWith(stateDir + path.sep)) ensureDirSecure(sockDir, 0o700);
  else {
    try {
      fs.mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    } catch (err) {
      throw new IoError(`failed to create socket directory ${sockDir}: ${errorMessage(err)}`, { cause: err });
    }
  }
  const [pidFile, connections] = [path.join(getStateDir(), 'session.pid'), new Map()];
  const rawTtl = ttlSec === undefined || ttlSec === null ? 1800 : Number(ttlSec);
  if (!Number.isFinite(rawTtl) || rawTtl <= 0) throw new ValidationError('invalid session ttlSec');
  const ttlMs = Math.min(2147483000, Math.max(60, rawTtl) * 1000);
  const token = typeof ownerToken === 'string' && ownerToken ? ownerToken : crypto.randomBytes(32).toString('hex');
  const state = {
    id: crypto.randomUUID(),
    ownerToken: token,
    nextProposalId: 1,
    proposals: new Map(),
    bufferedBytes: 0,
    abortController: new AbortController(),
    expired: false,
    onIdle: null,
    stop
  };
  async function stop() {
    try {
      await close();
      if (writePid) process.exit(0);
    } catch (err) {
      console.error('session cleanup failed:', err.message);
      if (writePid) process.exit(1);
    }
  }
  let closing;
  const close = () => (closing ??= shutdown());
  async function shutdown() {
    state.locked = true;
    state.abortController.abort();
    state.ownerToken = state.reauthToken = '';
    clearTimeout(state.timer);
    state.proposals.clear();
    for (const socket of connections.keys()) socket.destroy();
    if (server.listening) await new Promise((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
    await shutdownPvacWorkers();
    if (wipeOnClose) client.wipeKeys?.();
    if (writePid && state.pidWritten) removeIfExists(pidFile);
  }
  if (client.signer?.privB64) state.reauthToken = ownerSessionToken(client, identity(client, state.id));
  const hasActive = () => [...connections.values()].some(m => m.active);
  state.onIdle = () => state.expired && !state.locked && !hasActive() && setTimeout(state.stop, 0).unref();
  const onTtl = () => {
    state.expired = true;
    if (!hasActive()) state.stop();
  };
  const bumpTimer = () => {
    state.expired = false;
    state.expiresAt = Date.now() + ttlMs;
    clearTimeout(state.timer);
    state.timer = setTimeout(onTtl, ttlMs).unref();
  };
  const evictIdle = () => {
    let oldest = null;
    for (const [sock, m] of connections) {
      if (sock.destroyed || m.active || m.buffered > 0) continue;
      if (!oldest || m.idleSince < oldest.idleSince) oldest = { sock, ...m };
    }
    if (!oldest) return false;
    connections.delete(oldest.sock);
    oldest.sock.destroy();
    return true;
  };
  const server = net.createServer(socket => {
    if (state.locked || (connections.size >= MAX_CONNECTIONS && !evictIdle())) return socket.destroy();
    const meta = { active: false, buffered: 0, idleSince: Date.now() };
    connections.set(socket, meta);
    socket.once('close', () => connections.delete(socket));
    serve(socket, client, state, bumpTimer, meta);
  });
  await listen(server, sockPath);
  try {
    chmodStrict(sockPath, 0o600);
    if (writePid) {
      writeAtomic(pidFile, String(process.pid) + '\n');
      state.pidWritten = true;
    }
    bumpTimer();
    return Object.defineProperty({ sockPath, close, stop }, 'ownerToken', { get: () => state.ownerToken });
  } catch (err) {
    await close();
    throw err;
  }
}
