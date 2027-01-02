import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { fromWireError, OctraError, ValidationError } from './errors.js';
import { registerPvacEngine } from './octra-privacy.js';
import { PVAC_AES_KAT, PVAC_PROOF_KIND } from './pvac-worker.js';
export { PVAC_AES_KAT, PVAC_PROOF_KIND };
const WORKER_URL = new URL('./pvac-worker.js', import.meta.url);
const MAX_WARM_QUEUE = 16;
const MAX_PROVE_WORKERS = Math.max(1, Math.min(3, typeof os.availableParallelism === 'function' ? os.availableParallelism() : 2));
const activeWorkers = new Set();
const proveWaiters = [];
let warm = null;
let activeProvers = 0;
const cancelledError = () => new OctraError('ERR_CANCELLED', 'cancelled');
function checkSignal(signal) {
  if (signal?.aborted) throw cancelledError();
}
function spawnWorker() {
  const worker = new Worker(WORKER_URL, { execArgv: [] });
  const state = { worker, nextId: 1, pending: new Map(), closed: false, rejectAll: null };
  const rejectAll = err => {
    state.closed = true;
    activeWorkers.delete(state);
    if (warm === state) warm = null;
    for (const { reject, onAbort } of state.pending.values()) {
      onAbort?.();
      reject(err);
    }
    state.pending.clear();
  };
  state.rejectAll = rejectAll;
  activeWorkers.add(state);
  worker.on('message', msg => {
    const entry = state.pending.get(msg?.id);
    if (!entry) return;
    state.pending.delete(msg.id);
    entry.onAbort?.();
    if (state.pending.size === 0) worker.unref();
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(fromWireError(msg.error));
  });
  worker.on('error', err =>
    rejectAll(err instanceof OctraError ? err : new OctraError('ERR_CRYPTO', err.message, { cause: err }))
  );
  worker.on('exit', code => {
    if (!state.closed) rejectAll(new OctraError('ERR_CRYPTO', `PVAC worker exited unexpectedly (code ${code})`));
  });
  worker.unref();
  return state;
}
function callWorker(state, op, args, { signal = null, maxQueue = MAX_WARM_QUEUE } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelledError());
    if (state.closed) return reject(new OctraError('ERR_CRYPTO', 'PVAC worker is closed'));
    if (maxQueue > 0 && state.pending.size >= maxQueue)
      return reject(new ValidationError('PVAC worker queue is busy. retry shortly'));
    const id = state.nextId++;
    let onAbort = null;
    if (signal) {
      const abort = () => {
        if (!state.pending.delete(id)) return;
        if (state.pending.size === 0) state.worker.unref();
        reject(cancelledError());
      };
      signal.addEventListener('abort', abort, { once: true });
      onAbort = () => signal.removeEventListener('abort', abort);
    }
    state.pending.set(id, { resolve, reject, onAbort });
    state.worker.ref();
    try {
      state.worker.postMessage({ id, op, args });
    } catch (err) {
      state.pending.delete(id);
      onAbort?.();
      if (state.pending.size === 0) state.worker.unref();
      reject(new OctraError('ERR_CRYPTO', err.message, { cause: err }));
    }
  });
}
function getWarmWorker() {
  if (!warm || warm.closed) warm = spawnWorker();
  return warm;
}
function acquireProveSlot(signal) {
  checkSignal(signal);
  if (activeProvers < MAX_PROVE_WORKERS) {
    activeProvers++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve: null, reject, cleanup: null };
    const cleanup = () => {
      const idx = proveWaiters.indexOf(waiter);
      if (idx >= 0) proveWaiters.splice(idx, 1);
      waiter.cleanup?.();
    };
    if (signal) {
      const onAbort = () => (cleanup(), reject(cancelledError()));
      signal.addEventListener('abort', onAbort, { once: true });
      waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
    }
    waiter.resolve = () => {
      waiter.cleanup?.();
      activeProvers++;
      resolve();
    };
    proveWaiters.push(waiter);
  });
}
function releaseProveSlot() {
  activeProvers = Math.max(0, activeProvers - 1);
  if (activeProvers < MAX_PROVE_WORKERS && proveWaiters.length) proveWaiters.shift().resolve();
}
async function runEphemeral(op, args, { signal = null } = {}) {
  await acquireProveSlot(signal);
  let state = null;
  let onAbort = null;
  try {
    checkSignal(signal);
    state = spawnWorker();
    if (signal) {
      const abort = () => {
        if (!state || state.closed) return;
        state.rejectAll(cancelledError());
        state.worker.terminate().catch(err => process.emitWarning('PVAC worker terminate: ' + err.message));
      };
      signal.addEventListener('abort', abort, { once: true });
      onAbort = () => signal.removeEventListener('abort', abort);
    }
    return await callWorker(state, op, { ...args, ephemeral: true }, { signal, maxQueue: 0 });
  } finally {
    onAbort?.();
    if (state) {
      if (!state.closed) state.rejectAll(new OctraError('ERR_CRYPTO', 'PVAC worker closed'));
      await state.worker.terminate();
    }
    releaseProveSlot();
  }
}
export function createNativePvacEngine() {
  const call = (op, args, opts) => callWorker(getWarmWorker(), op, args, opts);
  return {
    name: 'pvac_wasm',
    kat: opts => call('kat', {}, opts),
    derivePubkey: (privB64, opts) => call('pubkey', { privB64 }, opts),
    inspectKey: (privB64, remotePubkeyB64, opts) => call('inspect_key', { privB64, remotePubkeyB64 }, opts),
    decryptBalance: (privB64, cipher, remotePubkeyB64 = '', opts) =>
      call('decrypt_balance', { privB64, cipher, remotePubkeyB64 }, opts),
    pedersenCommit: (amountRaw, blindingHex, opts) => call('pedersen_commit', { amountRaw, blindingHex }, opts),
    encryptCipher: (args, opts) => call('encrypt_cipher', args, opts),
    subtractCipher: (args, opts) => call('subtract_cipher', args, opts),
    proveAmount: (args, opts) => runEphemeral('prove_amount', args, opts),
    async proveMany(tasks, opts = {}) {
      if (!Array.isArray(tasks) || tasks.length === 0) return [];
      const localAbort = new AbortController();
      const parentSig = opts?.signal || null;
      const forward = () => localAbort.abort();
      if (parentSig) {
        if (parentSig.aborted) throw cancelledError();
        parentSig.addEventListener('abort', forward, { once: true });
      }
      try {
        return await Promise.all(tasks.map(task => runEphemeral('prove_amount', task, { signal: localAbort.signal })));
      } catch (err) {
        localAbort.abort();
        throw err;
      } finally {
        if (parentSig) parentSig.removeEventListener('abort', forward);
      }
    }
  };
}
async function wipeIdleWorker(state) {
  if (state.closed || state.pending.size > 0) return;
  let timer = null;
  try {
    await Promise.race([
      callWorker(state, 'wipe', {}, { maxQueue: 0 }),
      new Promise(resolve => (timer = setTimeout(resolve, 250).unref()))
    ]);
  } catch (err) {
    process.emitWarning('PVAC wipe before shutdown failed: ' + err.message);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
export async function shutdownPvacWorkers() {
  const err = new OctraError('ERR_CRYPTO', 'PVAC worker shut down');
  while (proveWaiters.length) {
    const w = proveWaiters.shift();
    w.cleanup?.();
    w.reject(err);
  }
  const list = [...activeWorkers];
  warm = null;
  await Promise.allSettled(
    list.map(async state => {
      await wipeIdleWorker(state);
      if (!state.closed) state.rejectAll(err);
      await state.worker.terminate();
    })
  );
}
registerPvacEngine(createNativePvacEngine());
