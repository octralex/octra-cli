import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AuthError, errorMessage, fromWireError, OctraError, ProtocolError, SessionError, ValidationError } from './errors.js';
import * as wire from './wire-protocol.js';
import { activeSocketPath, ensureStateDir, getDefaultSock, getStateDir, ownerSessionToken } from './session-state.js';
import { startSessionServer } from './daemon-server.js';
import { matchesWorkspace, resolveEnvWorkspacePin } from './daemon-local.js';
import { childEnvironment } from './process-env.js';
export * from './session-state.js';
export const { SESSION_PROTOCOL } = wire;
export { startSessionServer, resolveEnvWorkspacePin };
function exchange(sockPath, request, timeoutMs, parse, uncertain = '', signal = null) {
  const [frame, reader] = [wire.encodeFrame(request), new wire.FrameLineReader(wire.MAX_FRAME_BYTES)];
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new OctraError('ERR_CANCELLED', 'cancelled'));
    const sock = net.createConnection(sockPath);
    let [done, confirmed] = [false, 0];
    const onAbort = () => finish(new OctraError('ERR_CANCELLED', 'cancelled'));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    function finish(err, result) {
      if (done) return;
      done = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      sock.destroy();
      return err ? reject(err) : resolve(result);
    }
    const timeout = () => finish(new SessionError('session request "' + request.op + '" timed out.' + uncertain));
    const timer = setTimeout(timeout, timeoutMs);
    sock.once('connect', () => sock.write(frame));
    sock.on('data', chunk => {
      try {
        for (const line of reader.push(chunk)) {
          const response = parse(wire.decodeFrameLine(line));
          if (response.kind === 'ok') return finish(null, response.result);
          if (response.kind === 'error') return finish(fromWireError(response.error));
          if (response.progress.confirmed !== ++confirmed) throw new ProtocolError('unexpected progress sequence');
          timer.refresh();
          try {
            response.notify?.(response.progress);
          } catch (err) {
            process.emitWarning('session progress observer failed: ' + (err?.message || err));
          }
        }
      } catch (err) {
        finish(err);
      }
    });
    sock.once('error', err => {
      const msg = 'session unavailable (' + (err.code || err.message) + '). Run "octra unlock".' + uncertain;
      finish(new OctraError(err.code, msg, { cause: err }));
    });
    sock.once('end', () => finish(new ProtocolError('session closed without a response.' + uncertain)));
  });
}
export async function sessionCall(
  op,
  params = {},
  sockPath = activeSocketPath(),
  timeoutMs = 180000,
  onProgress = null,
  signal = null
) {
  if (!params || Object.getPrototypeOf(params) !== Object.prototype) throw new ValidationError('invalid session parameters');
  const { session_id, owner_token, ...args } = params;
  if (op === 'sync_keys' && args.password !== undefined)
    throw new ValidationError('session daemon does not accept workspace passwords');
  const [progress, req_id] = [op === 'workspace_record' && Boolean(args.options?.confirm), crypto.randomUUID()];
  const request = wire.buildRequestEnvelope({ op, req_id, params: args, session_id, owner_token, progress });
  if (op !== 'ping' && request.session_id === null) {
    const session = await sessionCall('ping', { passive: true }, sockPath, Math.min(timeoutMs, 3000), null, signal);
    request.session_id = session.session_id;
  }
  const check = args.action === 'git-put' ? 'octra push without --save' : 'the Circle and receipts';
  const txOp = ['wallet_approve', 'privacy_exec', 'withdraw'].includes(op);
  const uncertain = progress
    ? ' A save may still finish. Check ' + check + ' before retrying.'
    : txOp
      ? ' A transaction may still have been submitted. Check proposals or wallet history before retrying.'
      : '';
  const parse = raw => ({ ...wire.validateResponseEnvelope(raw, req_id, { allowProgress: progress }), notify: onProgress });
  const result = await exchange(sockPath, request, timeoutMs, parse, uncertain, signal);
  if (op === 'ping') {
    const id = result?.session_id;
    if (result?.session_protocol !== SESSION_PROTOCOL || typeof id !== 'string' || !id || id.length > 128)
      throw new ProtocolError('invalid session ping or daemon protocol mismatch');
  }
  return result;
}
const stale = err => err.cause?.syscall === 'connect' && ['ENOENT', 'ECONNREFUSED'].includes(err.code);
async function lockLegacyV3Session(sockPath, timeoutMs, getToken) {
  const pingId = crypto.randomUUID();
  let ping = null;
  try {
    ping = await exchange(sockPath, wire.buildLegacyV3PingEnvelope(pingId), timeoutMs, raw => {
      if (!wire.isLegacyV3Response(raw, pingId) || raw.ok !== true) throw new ProtocolError('not legacy v3 daemon');
      return { kind: 'ok', result: raw.result };
    });
  } catch (err) {
    if (stale(err)) return { ok: true, locked: true, stale: true };
    if (err instanceof ProtocolError) return null;
    throw err;
  }
  const auth = { session_id: ping?.session_id || null };
  if (typeof getToken === 'function' && ping?.session_id && ping?.circle_id && ping?.rpc_url && ping?.address)
    auth.owner_token = await getToken(ping);
  const id = crypto.randomUUID();
  try {
    return await exchange(sockPath, wire.buildLegacyV3LockEnvelope(id, auth), timeoutMs, raw => {
      if (wire.isLegacyV3Response(raw, id) && raw.ok === false) {
        const msg = typeof raw.error === 'string' ? raw.error : raw.error?.message || 'legacy v3 lock rejected';
        throw /owner approval token/i.test(msg) ? new AuthError(msg) : new ProtocolError(msg);
      }
      if (!wire.isLegacyV3Response(raw, id) || raw.ok !== true) throw new ProtocolError('invalid legacy v3 lock response');
      return { kind: 'ok', result: raw.result };
    });
  } catch (err) {
    if (stale(err)) return { ok: true, locked: true, stale: true };
    throw err;
  }
}
export async function lockLegacySession(sockPath, timeoutMs = 3000, getToken = null) {
  const v3 = await lockLegacyV3Session(sockPath, timeoutMs, getToken);
  if (v3) return v3;
  let auth = null;
  if (typeof getToken === 'function') {
    const pingId = crypto.randomUUID();
    let ping = null;
    try {
      ping = await exchange(sockPath, wire.buildLegacyPingEnvelope(pingId), timeoutMs, raw => {
        if ((raw.v !== undefined && raw.v !== wire.LEGACY_LOCK_PROTOCOL) || !wire.isLegacyLockResponse(raw, pingId))
          throw new ProtocolError('invalid legacy ping response');
        return { kind: 'ok', result: raw.result ?? raw };
      });
    } catch (err) {
      if (stale(err)) return { ok: true, locked: true, stale: true };
      if (!(err instanceof ProtocolError)) throw err;
    }
    if (ping?.session_id && ping?.circle_id && ping?.rpc_url && ping?.address)
      auth = { session_id: ping.session_id, owner_token: await getToken(ping) };
  }
  const id = crypto.randomUUID();
  try {
    return await exchange(sockPath, wire.buildLegacyLockEnvelope(id, auth), timeoutMs, raw => {
      if (raw && typeof raw === 'object' && (raw.id === id || raw.req_id === id) && raw.ok === false) {
        const msg = typeof raw.error === 'string' ? raw.error : raw.error?.message || 'legacy lock rejected';
        throw /owner approval token/i.test(msg) ? new AuthError(msg) : new ProtocolError(msg);
      }
      if ((raw.v !== undefined && raw.v !== wire.LEGACY_LOCK_PROTOCOL) || !wire.isLegacyLockResponse(raw, id))
        throw new ProtocolError('invalid legacy lock response');
      return { kind: 'ok', result: raw.result ?? raw };
    });
  } catch (err) {
    if (stale(err)) return { ok: true, locked: true, stale: true };
    throw err;
  }
}
export async function pingSession(sockPath = activeSocketPath()) {
  try {
    return await sessionCall('ping', {}, sockPath, 3000);
  } catch (err) {
    if (stale(err)) return null;
    throw err;
  }
}
export async function lockLegacy(sock, getToken = null) {
  const result = await lockLegacySession(sock, 3000, getToken);
  if (result === false || result?.ok === false || result?.locked === false || result?.error)
    throw new ProtocolError(errorMessage(result?.error || result?.message || 'not locked'));
  return result;
}
export async function lockSession(sock, getToken, timeout = 5000) {
  let existing;
  try {
    existing = await pingSession(sock);
  } catch (err) {
    if (!(err instanceof ProtocolError)) throw err;
    return { result: await lockLegacy(sock, getToken) };
  }
  if (!existing) return { result: { ok: true, locked: true, note: 'already locked' }, idle: true };
  const auth = { owner_token: await getToken(existing), session_id: existing.session_id };
  return { existing, result: await sessionCall('lock', auth, sock, timeout) };
}
const closing = err => ['EPIPE', 'ECONNRESET'].includes(err?.code || err?.cause?.code);
export async function waitSessionStopped(sockPath = activeSocketPath(), timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const p = await pingSession(sockPath);
      if (!p) return true;
    } catch (err) {
      if (!closing(err) && !(err instanceof ProtocolError)) throw err;
    }
    await delay(25);
  }
  return false;
}
export async function assertNoConflictingSession(targetId = '', { sockPath = activeSocketPath(), action = 'continue' } = {}) {
  let live = null;
  try {
    live = await pingSession(sockPath);
  } catch (err) {
    if (err instanceof ProtocolError)
      throw new AuthError(`a legacy workspace daemon is running. run "octra lock" before ${action}`, { cause: err });
    throw err;
  }
  if (!live) return null;
  const liveId = live.workspace_id || live.circle_id || '';
  if (!targetId || (liveId && liveId !== targetId))
    throw new AuthError(`another workspace session is unlocked. run "octra lock" before ${action}`);
  return live;
}
export async function lockOrRejectForeignSession(
  client,
  { session = null, getToken = null, sockPath = activeSocketPath() } = {}
) {
  let sess = session;
  if (!sess) {
    let live = null;
    try {
      live = await pingSession(sockPath);
    } catch (err) {
      if (err instanceof ProtocolError)
        throw new AuthError('a legacy workspace daemon is running. run "octra lock" first', { cause: err });
      throw err;
    }
    if (!live) return false;
    if (!matchesWorkspace(live, client)) throw new AuthError('another workspace session is unlocked. run "octra lock" first');
    sess = live;
  }
  const owner_token = typeof getToken === 'function' ? await getToken(sess) : ownerSessionToken(client, sess);
  try {
    await sessionCall('lock', { session_id: sess.session_id, owner_token }, sockPath);
  } catch (err) {
    if (!['ENOENT', 'ECONNREFUSED'].includes(err?.code)) throw err;
  }
  if (!(await waitSessionStopped(sockPath, 2000))) throw new SessionError('timed out waiting for workspace session to lock');
  return true;
}
export async function spawnSessionDaemon(client, { cliPath, ttlSec = 1800, sock = '', ownerToken = '' }) {
  ensureStateDir();
  sock ||= activeSocketPath();
  let existing = null;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const res = await lockSession(sock, p => ownerSessionToken(client, p), 3000);
      existing = res.existing || null;
      if (!res.idle) await waitSessionStopped(sock, 2000);
      break;
    } catch (err) {
      if (!closing(err) || attempt === 19) throw err;
      await delay(30);
    }
  }
  const daemonEnv = childEnvironment();
  if (process.env.ETHERSCAN_API_KEY) daemonEnv.ETHERSCAN_API_KEY = process.env.ETHERSCAN_API_KEY;
  const options = { detached: true, env: daemonEnv, stdio: ['pipe', 'ignore', 'ignore'] };
  const [child, session] = [spawn(process.execPath, [cliPath, '_daemon'], options), client.exportSessionState()];
  const payload = { sockPath: sock, ttlSec: Number(ttlSec || 1800), ownerToken: String(ownerToken || ''), session };
  child.stdin.end(JSON.stringify(payload));
  child.unref();
  for (let i = 0; i < 30; i++) {
    await delay(100);
    let p = null;
    try {
      p = await pingSession(sock);
    } catch (err) {
      if (!closing(err) && !(err instanceof ProtocolError)) throw err;
    }
    if (p?.session_protocol === SESSION_PROTOCOL && p.session_id !== existing?.session_id && matchesWorkspace(p, client))
      return p;
  }
  throw new ProtocolError('failed to start local unlock session daemon');
}
export async function createEphemeralSession(client, ttlSec = 3600) {
  ensureStateDir();
  const id = crypto.randomBytes(6).toString('hex');
  const sockPath = path.join(getStateDir(), `ephemeral-${process.pid}-${id}.sock`);
  return startSessionServer(client, { sockPath, ttlSec, wipeOnClose: false });
}
export async function runSessionDaemonFromStdin() {
  const { createSessionClient } = await import('./daemon-local.js');
  const chunks = [];
  let raw = null,
    payload;
  try {
    for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    raw = Buffer.concat(chunks);
    payload = JSON.parse(raw.toString('utf8'));
  } finally {
    raw?.fill(0);
    for (const c of chunks) c.fill(0);
  }
  const client = await createSessionClient(payload.session);
  const { sockPath, ttlSec, ownerToken } = payload;
  const srv = await startSessionServer(client, { sockPath: sockPath || getDefaultSock(), ttlSec, ownerToken, writePid: true });
  process.on('SIGTERM', srv.stop);
  process.on('SIGINT', srv.stop);
}
