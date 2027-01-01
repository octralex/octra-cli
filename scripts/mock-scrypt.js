import crypto from 'node:crypto';
import { after } from 'node:test';
export function installFastOfflineScrypt() {
  const origAsync = crypto.scrypt;
  const origSync = crypto.scryptSync;
  crypto.scrypt = (pw, salt, len, opts, cb) => {
    if (typeof opts === 'function') return origAsync(pw, salt, len, { N: 16384 }, opts);
    return origAsync(pw, salt, len, { ...opts, N: Math.min(opts?.N || 16384, 16384) }, cb);
  };
  crypto.scryptSync = (pw, salt, len, opts) => origSync(pw, salt, len, { ...opts, N: Math.min(opts?.N || 16384, 16384) });
  after(() => {
    crypto.scrypt = origAsync;
    crypto.scryptSync = origSync;
  });
}
