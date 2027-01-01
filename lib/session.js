import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { AuthError, fromWireError, OctraError, ProtocolError, SessionError, ValidationError } from './errors.js';
import * as wire from './wire-protocol.js';
import { activeSocketPath, ensureStateDir, getDefaultSock, getStateDir } from './session-state.js';
import { startSessionServer } from './daemon-server.js';
export * from './session-state.js';
export const { SESSION_PROTOCOL } = wire;
export { startSessionServer };
function exchange(sockPath, request, timeoutMs, parse, uncertain = '') {
  const [frame, reader] = [wire.encodeFrame(request), new wire.FrameLineReader(wire.MAX_FRAME_BYTES)];
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(sockPath);
    let [done, confirmed] = [false, 0];
    function finish(err, result) {
      if (done) return;
      done = true;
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
export async function sessionCall(op, params = {}, sockPath = activeSocketPath(), timeoutMs = 180000, onProgress = null) {
  if (!params || Object.getPrototypeOf(params) !== Object.prototype) throw new ValidationError('invalid session parameters');
  const { session_id, owner_token, ...args } = params;
  if (op === 'sync_keys' && args.password !== undefined)
    throw new ValidationError('session daemon does not accept workspace passwords');
  const [progress, req_id] = [op === 'workspace_record' && Boolean(args.options?.confirm), crypto.randomUUID()];
  const request = wire.buildRequestEnvelope({ op, req_id, params: args, session_id, owner_token, progress });
  if (op !== 'ping' && request.session_id === null) {
    const session = await sessionCall('ping', { passive: true }, sockPath, Math.min(timeoutMs, 3000));
    request.session_id = session.session_id;
  }
  const check = args.action === 'git-put' ? 'octra push without --save' : 'the Circle and receipts';
  const uncertain = progress ? ' A save may still finish. Check ' + check + ' before retrying.' : '';
  const parse = raw => ({ ...wire.validateResponseEnvelope(raw, req_id, { allowProgress: progress }), notify: onProgress });
  const result = await exchange(sockPath, request, timeoutMs, parse, uncertain);
  if (op === 'ping') {
    const id = result?.session_id;
    if (result?.session_protocol !== SESSION_PROTOCOL || typeof id !== 'string' || !id || id.length > 128)
      throw new ProtocolError('invalid session ping or daemon protocol mismatch');
  }
  return result;
}
const stale = err => err.cause?.syscall === 'connect' && ['ENOENT', 'ECONNREFUSED'].includes(err.code);
export async function lockLegacySession(sockPath, timeoutMs = 3000, getToken = null) {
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
export async function createEphemeralSession(client, ttlSec = 3600) {
  ensureStateDir();
  const id = crypto.randomBytes(6).toString('hex');
  const sockPath = path.join(getStateDir(), `ephemeral-${process.pid}-${id}.sock`);
  return startSessionServer(client, { sockPath, ttlSec });
}
export async function runSessionDaemonFromStdin() {
  const { AgentCloudClient } = await import('./client.js');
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
  const client = AgentCloudClient.fromSessionState(payload.session);
  const { sockPath, ttlSec, ownerToken } = payload;
  const srv = await startSessionServer(client, { sockPath: sockPath || getDefaultSock(), ttlSec, ownerToken, writePid: true });
  process.on('SIGTERM', srv.stop);
  process.on('SIGINT', srv.stop);
}
