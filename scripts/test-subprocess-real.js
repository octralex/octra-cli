import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli', 'cloud.js');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

function environmentFor(home, extra = {}) {
  const env = { ...process.env, HOME: home, OCTRA_HOME: home, OCTRA_CLOUD_HOME: home };
  delete env.OCTRA_AGENT;
  delete env.OCTRA_CLOUD_AGENT;
  delete env.OCTRA_OWNER_TOKEN;
  return { ...env, ...extra };
}

async function withIsolatedHome(run) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-subprocess-real-'));
  const keys = ['HOME', 'OCTRA_HOME', 'OCTRA_CLOUD_HOME', 'OCTRA_SOCK', 'OCTRA_CLOUD_SOCK'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.OCTRA_HOME = home;
  process.env.OCTRA_CLOUD_HOME = home;
  try {
    return await run(home);
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function runCli(args, env, input = undefined) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    env,
    input,
    encoding: 'utf8',
    timeout: 10000,
    maxBuffer: 8 * 1024 * 1024
  });
  assert.equal(result.error, undefined, result.error?.message);
  return result;
}

async function waitFor(check, message, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(15);
  }
  assert.fail(message);
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close');
  child.kill('SIGTERM');
  await closed;
}

function lspFrame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.from(
    `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${body.length}\r\n\r\n`,
    'ascii'
  );
  return Buffer.concat([header, body]);
}

function readLspMessages(buffer) {
  const messages = [];
  let offset = 0;
  for (;;) {
    const separator = buffer.indexOf('\r\n\r\n', offset);
    if (separator < 0) break;
    const header = buffer.subarray(offset, separator).toString('ascii');
    const match = /(?:^|\r\n)Content-Length:\s*(\d+)\s*(?:\r\n|$)/i.exec(header);
    assert.ok(match, `missing Content-Length in ${header}`);
    const length = Number(match[1]);
    const start = separator + 4;
    if (buffer.length < start + length) break;
    messages.push(JSON.parse(buffer.subarray(start, start + length).toString('utf8')));
    offset = start + length;
  }
  return { messages, rest: buffer.subarray(offset) };
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === 'ESRCH') return false;
    throw err;
  }
}

test('real CLI version, boolean flags, and strict revision parsing', async () => {
  await withIsolatedHome(async home => {
    const env = environmentFor(home);
    const plain = runCli(['--version'], env);
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(plain.stdout, `octra ${VERSION}\n`);
    const json = runCli(['--version', '--json'], env);
    assert.equal(json.status, 0, json.stderr);
    assert.equal(json.stdout, `{"version":"${VERSION}"}\n`);
    const falseFlag = runCli(['--version', '--json=false'], env);
    assert.equal(falseFlag.status, 0, falseFlag.stderr);
    assert.equal(falseFlag.stdout, `octra ${VERSION}\n`);
    const trueFlag = runCli(['--version', '--json=true'], env);
    assert.equal(trueFlag.status, 0, trueFlag.stderr);
    assert.deepEqual(JSON.parse(trueFlag.stdout), { version: VERSION });
    const revision = runCli(['--version', '--rev', 'abc'], env);
    assert.notEqual(revision.status, 0);
    assert.match(revision.stderr, /--rev requires an integer/);
    assert.equal(revision.stdout.includes('null'), false);
  });
});

test('OCTRA_AGENT blocks owner-only commands in real subprocesses', async () => {
  await withIsolatedHome(async home => {
    const env = environmentFor(home, { OCTRA_AGENT: 'claude' });
    const commands = [['setup'], ['clear'], ['run'], ['cron', 'run'], ['handoff', 'preview'], ['handoff', 'import']];
    for (const args of commands) {
      const result = runCli(args, env);
      assert.notEqual(result.status, 0, `expected block for ${args.join(' ')}`);
      assert.match(result.stderr + result.stdout, /requires the owner terminal/);
    }
  });
});

test('live MCP line framing returns initialize version and exactly 24 tools', async () => {
  await withIsolatedHome(async home => {
    const child = spawn(process.execPath, [CLI, 'mcp-server'], { env: environmentFor(home), stdio: ['pipe', 'pipe', 'pipe'] });
    const messages = [];
    let text = '';
    let stderr = '';
    child.stdout.on('data', chunk => {
      text += chunk.toString('utf8');
      let newline = text.indexOf('\n');
      while (newline >= 0) {
        const line = text.slice(0, newline).trim();
        text = text.slice(newline + 1);
        if (line) messages.push(JSON.parse(line));
        newline = text.indexOf('\n');
      }
    });
    child.stderr.on('data', chunk => {
      stderr += chunk.toString('utf8');
    });
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
      await waitFor(() => messages.length === 2, `MCP responses missing: ${stderr}`);
      assert.equal(messages[0].result.serverInfo.version, VERSION);
      assert.equal(messages[0].result.serverInfo.name, 'octra');
      assert.equal(messages[1].result.tools.length, 24);
      assert.equal(new Set(messages[1].result.tools.map(tool => tool.name)).size, 24);
    } finally {
      await stopChild(child);
    }
  });
});

test('live MCP multi-header LSP framing survives byte-by-byte UTF-8 input', async () => {
  await withIsolatedHome(async home => {
    const child = spawn(process.execPath, [CLI, 'mcp-server'], { env: environmentFor(home), stdio: ['pipe', 'pipe', 'pipe'] });
    const messages = [];
    let pending = Buffer.alloc(0);
    let stderr = '';
    child.stdout.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      const parsed = readLspMessages(pending);
      pending = parsed.rest;
      messages.push(...parsed.messages);
    });
    child.stderr.on('data', chunk => {
      stderr += chunk.toString('utf8');
    });
    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'café東京🚀', params: {} },
      { jsonrpc: '2.0', id: 4, method: 'привет - мир 🚀', params: {} }
    ];
    try {
      const stream = Buffer.concat(requests.map(lspFrame));
      for (const byte of stream) child.stdin.write(Buffer.from([byte]));
      await waitFor(() => messages.length === requests.length, `LSP responses missing: ${stderr}`);
      assert.equal(messages[0].result.serverInfo.version, VERSION);
      assert.equal(messages[1].result.tools.length, 24);
      assert.equal(messages[2].error.code, -32601);
      assert.match(messages[2].error.message, /café東京🚀/);
      assert.equal(messages[3].error.code, -32601);
      assert.match(messages[3].error.message, /привет - мир 🚀/);
    } finally {
      await stopChild(child);
    }
  });
});

test('live Unix socket daemon roundtrips compute proposals and rejects legacy v2', async () => {
  await withIsolatedHome(async home => {
    const { generateWallet } = await import('../lib/crypto.js');
    const { ProtocolError } = await import('../lib/errors.js');
    const { lockLegacySession, SESSION_PROTOCOL, sessionCall, startSessionServer } = await import('../lib/session.js');
    const { OP_SCHEMAS, validateOpParams } = await import('../lib/wire-protocol.js');
    const owner = generateWallet();
    const sockPath = path.join(home, 'ephemeral-session.sock');
    const client = {
      circleId: owner.address,
      rpcUrl: 'https://offline.invalid',
      network: 'devnet',
      signer: { address: owner.address },
      handle: 'owner',
      keyEpoch: 1,
      primaryOctraWalletMeta() {
        return { name: 'octra', chain: 'octra-devnet', address: owner.address, is_primary: true, has_signer: true };
      },
      async getStatus() {
        return { ok: true, circle_id: owner.address, info: { name: 'Subprocess fixture' } };
      }
    };
    const server = await startSessionServer(client, { sockPath, ttlSec: 120, writePid: false });
    try {
      assert.equal(SESSION_PROTOCOL, 4);
      assert.equal(fs.statSync(sockPath).mode & 0o777, 0o600);
      const ping = await sessionCall('ping', {}, sockPath);
      assert.equal(ping.unlocked, true);
      assert.equal(ping.session_protocol, SESSION_PROTOCOL);
      const status = await sessionCall('status', {}, sockPath);
      assert.equal(status.info.name, 'Subprocess fixture');
      const spec = {
        circle_id: generateWallet().address,
        method_name: 'infer',
        params_json: ' { "prompt": "live daemon"  } ',
        graph_root: '11'.repeat(32),
        model_root: '22'.repeat(32),
        program_root: '33'.repeat(32),
        executor_root: '44'.repeat(32),
        unit_price: '1',
        fee_cap: '2000000000',
        fuel_limit: '2000000000',
        guest_bytes: '67108864',
        memory_bytes: '1073741824',
        max_output_bytes: '65536',
        expected_validator_set_hash: '55'.repeat(32),
        agent: 'claude',
        reason: 'real daemon roundtrip'
      };
      assert.ok(OP_SCHEMAS.compute_propose);
      assert.equal(validateOpParams('compute_propose', spec).params.params_json, spec.params_json);
      const proposed = await sessionCall('compute_propose', spec, sockPath);
      assert.equal(proposed.status, 'pending_owner_approval');
      assert.equal(proposed.kind, 'compute');
      const proposals = await sessionCall('wallet_proposals', { status: 'pending' }, sockPath);
      assert.equal(proposals.total, 1);
      assert.equal(proposals.proposals[0].prepared.params_json, spec.params_json);
      await assert.rejects(lockLegacySession(sockPath), err => {
        assert.ok(err instanceof ProtocolError);
        assert.match(err.message, /invalid legacy lock response|protocol version mismatch/);
        return true;
      });
      const locked = await sessionCall('lock', { owner_token: server.ownerToken }, sockPath);
      assert.equal(locked.locked, true);
    } finally {
      await server.close();
    }
  });
});

test('killProcessGroup reaps a real detached parent and its grandchild without orphans', async () => {
  await withIsolatedHome(async home => {
    const { killProcessGroup } = await import('../lib/fs-safe.js');
    const { ValidationError } = await import('../lib/errors.js');
    const pidFile = path.join(home, 'grandchild.pid');
    const source = `
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(process.argv[1], String(child.pid));
      setInterval(() => {}, 1000);
    `;
    const parent = spawn(process.execPath, ['-e', source, pidFile], { detached: true, stdio: ['ignore', 'ignore', 'ignore'] });
    const parentExited = once(parent, 'exit');
    let grandchildPid = null;
    try {
      await waitFor(() => {
        if (!fs.existsSync(pidFile)) return false;
        const text = fs.readFileSync(pidFile, 'utf8').trim();
        if (!/^\d+$/.test(text)) return false;
        grandchildPid = Number(text);
        return grandchildPid > 1;
      }, 'grandchild did not start');
      assert.equal(processExists(parent.pid), true);
      assert.equal(processExists(grandchildPid), true);
      assert.equal(killProcessGroup(parent.pid, 'SIGKILL'), true);
      await parentExited;
      await waitFor(() => !processExists(parent.pid) && !processExists(grandchildPid), 'detached process group left an orphan');
      assert.equal(processExists(parent.pid), false);
      assert.equal(processExists(grandchildPid), false);
      assert.equal(killProcessGroup(parent.pid, 'SIGKILL'), false);
      for (const pid of [1, 0, -5, true]) {
        assert.throws(() => killProcessGroup(pid), ValidationError);
      }
    } finally {
      if (parent.pid && processExists(parent.pid)) killProcessGroup(parent.pid, 'SIGKILL');
      if (grandchildPid && processExists(grandchildPid)) process.kill(grandchildPid, 'SIGKILL');
    }
  });
});
