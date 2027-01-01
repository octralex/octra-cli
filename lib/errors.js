export class OctraError extends Error {
  constructor(code, message, options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    super(String(message || code || 'octra error'), opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'OctraError';
    this.code = String(code || 'ERR_OCTRA');
    if (opts.details !== undefined) this.details = opts.details;
  }
}
const WIRE_CLASSES = Object.create(null);
const makeErr = (name, code) =>
  (WIRE_CLASSES[code] = class extends OctraError {
    constructor(message, options = {}) {
      super(code, message, options);
      this.name = name;
    }
  });
export const ValidationError = makeErr('ValidationError', 'ERR_VALIDATION');
export const ProtocolError = makeErr('ProtocolError', 'ERR_PROTOCOL');
export const AuthError = makeErr('AuthError', 'ERR_AUTH');
export const CryptoError = makeErr('CryptoError', 'ERR_CRYPTO');
export const RpcError = makeErr('RpcError', 'ERR_RPC');
export const BridgeError = makeErr('BridgeError', 'ERR_BRIDGE');
export const SessionError = makeErr('SessionError', 'ERR_SESSION');
export const IoError = makeErr('IoError', 'ERR_IO');
export const errorMessage = err =>
  typeof err?.message === 'string' && err.message.trim() ? err.message : String(err ?? 'unknown error');
export const errorCode = (err, fallback = 'ERR_INTERNAL') => (typeof err?.code === 'string' && err.code ? err.code : fallback);
export function parseJson(text, message = 'invalid JSON', ErrorType = ProtocolError) {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new ErrorType(message, { cause: err });
  }
}
const TRANSIENT_CODES = new Set(
  'ETIMEDOUT ECONNRESET ECONNREFUSED EHOSTUNREACH ENETUNREACH EAI_AGAIN ENOTFOUND EPIPE UND_ERR_CONNECT_TIMEOUT UND_ERR_HEADERS_TIMEOUT UND_ERR_BODY_TIMEOUT UND_ERR_SOCKET'.split(
    ' '
  )
);
const NON_TRANSIENT = new Set(['ERR_VALIDATION', 'ERR_PROTOCOL', 'ERR_AUTH', 'ERR_CRYPTO', 'ERR_BRIDGE', 'ERR_IO']);
const TRANSIENT_RE =
  /\b(timed out|timeout|aborted|fetch failed|network (?:error|failure|unreachable|timeout|lost|changed)|rate limit|http 429|http 5\d\d|socket hang up|econnreset|etimedout)\b/i;
export function isTransientNetworkError(err, seen = new Set()) {
  if (!err || typeof err !== 'object' || seen.has(err) || seen.size >= 8 || NON_TRANSIENT.has(err.code)) return false;
  seen.add(err);
  if (['AbortError', 'TimeoutError'].includes(err.name) || TRANSIENT_CODES.has(err.code)) return true;
  if (err.cause && isTransientNetworkError(err.cause, seen)) return true;
  return err.status === 429 || (err.status >= 500 && err.status <= 599) || TRANSIENT_RE.test(String(err.message || ''));
}
export const toWireError = err => ({
  code: errorCode(err, 'ERR_SESSION'),
  message: errorMessage(err).slice(0, 2048),
  ...(typeof err?.tx_hash === 'string' && err.tx_hash && { tx_hash: err.tx_hash.slice(0, 128) }),
  ...(typeof err?.state === 'string' && err.state && { state: err.state.slice(0, 32) })
});
export function fromWireError(wire) {
  const code = typeof wire?.code === 'string' && wire.code ? wire.code : 'ERR_SESSION';
  const message = typeof wire?.message === 'string' && wire.message ? wire.message : 'session error';
  const Cls = Object.hasOwn(WIRE_CLASSES, code) ? WIRE_CLASSES[code] : null;
  const err = Cls ? new Cls(message) : new OctraError(code, message);
  if (typeof wire?.tx_hash === 'string' && wire.tx_hash) err.tx_hash = wire.tx_hash;
  if (typeof wire?.state === 'string' && wire.state) err.state = wire.state;
  return err;
}
