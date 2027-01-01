import { defaultStateDir, readWalletFile, readWasmBytes, readWasmUpgradePayload, writeAtomic } from './fs-safe.js';
import { registerSignerFileAdapter } from './rpc-signer.js';
registerSignerFileAdapter({ readWalletFile, readWasmUpgradePayload });
export * from './rpc-core.js';
export { defaultStateDir, readWalletFile, readWasmBytes, readWasmUpgradePayload, writeAtomic };
