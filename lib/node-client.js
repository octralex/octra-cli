import './pvac-wasm.js';
import { readWasmBytes, readWasmUpgradePayload } from './fs-safe.js';
import { AgentCloudClient as PureClient } from './client.js';
export * from './client.js';
export class AgentCloudClient extends PureClient {
  static async deployNew(opts = {}) {
    const { wasmPath, wasmPayload, wasmBytes, ...rest } = opts;
    const deployDone = opts.resumeState?.steps?.deploy?.status === 'confirmed';
    const resolved = wasmPayload || wasmBytes || !wasmPath || deployDone ? opts : { ...rest, wasmBytes: readWasmBytes(wasmPath) };
    return super.deployNew(resolved);
  }
  async upgradeProgram(wasmInput) {
    return super.upgradeProgram(typeof wasmInput === 'string' ? readWasmUpgradePayload(wasmInput) : wasmInput);
  }
  async rollover(wasmInput, password = this.password) {
    return super.rollover(typeof wasmInput === 'string' ? readWasmUpgradePayload(wasmInput) : wasmInput, password);
  }
}
