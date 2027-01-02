import test, { after } from 'node:test';
import { mockPinnedHttp } from './mock-http.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import {
  clean,
  createPainter,
  CURSOR,
  edit,
  field,
  fit,
  inputLine,
  inputRows,
  plain,
  readKeys,
  theme,
  width,
  wrap
} from '../lib/terminal.js';
import { executeIntent, findWallet, guidedSend, parseIntent, signatureReview, transferWallets } from '../lib/intents.js';
import { formatDecimalUnits, parseDecimalUnits } from '../lib/chains.js';
import { fetchExternalTokens, fetchExternalTxHistory, prepareChainTxProposal } from '../lib/wallets.js';
import { AgentCloudClient } from '../lib/client.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'octui-'));
process.env.OCTRA_HOME = home;
process.env.OCTRA_SOCK = path.join(home, 'ui.sock');
const { historyDetails, walletTransactions } = await import('../lib/history.js');
const {
  createWorkspace,
  demoWorkspace,
  findItems,
  jumpList,
  nextAction,
  parseEnvValues,
  promptRoute,
  relatedRequests,
  reviewFields,
  sectionItems,
  sections
} = await import('../lib/workspace.js');
const { createActions } = await import('../lib/actions.js');
const { frame } = await import('../lib/views.js');
const { chatPreview, exampleChat } = await import('../lib/chat.js');
const { buildTurnPrompt } = await import('../lib/agents.js');
const { getStateDir, sessionCall, startSessionServer, STATE_DIR } = await import('../lib/session.js');
assert.equal(STATE_DIR, home);
assert.equal(getStateDir(), home);
const { portalFrame, renderOctraEmblem } = await import('../lib/portal.js');
const { circleMark, ringMotion, RING_FRAMES, RING_INTERVAL } = await import('../lib/ring.js');
const cli = fileURLToPath(new URL('../cli/cloud.js', import.meta.url));
after(() => fs.rmSync(home, { recursive: true, force: true }));

const modes = [
  { TERM: 'xterm-256color', COLORTERM: 'truecolor' },
  { TERM: 'xterm-256color', COLORFGBG: '0;15' },
  { TERM: 'vt100' },
  { COLORTERM: 'truecolor', OCTRA_THEME: 'light' },
  { COLORTERM: 'truecolor', OCTRA_THEME: 'dark' },
  { TERM: 'xterm-256color', OCTRA_THEME: 'terminal', COLORFGBG: '0;15' },
  { COLORTERM: 'truecolor', OCTRA_ASCII: '1' },
  { NO_COLOR: '1' },
  { NO_COLOR: '', OCTRA_ASCII: '1', OCTRA_REDUCED_MOTION: '1' },
  { TERM: 'dumb' }
];
const sizes = [
  [14, 5],
  [20, 7],
  [23, 8],
  [31, 10],
  [39, 13],
  [47, 16],
  [59, 18],
  [69, 21],
  [74, 22],
  [79, 24],
  [85, 25],
  [99, 30],
  [119, 36],
  [145, 38],
  [179, 55],
  [245, 67]
];

test('responsive frames fit every row and column with color, no color, light and ASCII', () => {
  const app = demoWorkspace('0.3.6');
  for (const env of modes) {
    const t = theme(env, true, true);
    for (const [w, h] of sizes) {
      for (const tab of sections) {
        app.tab = tab;
        const screen = frame(app, t, w, h);
        assert.ok(screen.length <= h);
        assert.ok(
          screen.every(line => width(line) <= w),
          tab + ' ' + w
        );
        const joined = screen.join('');
        if (w >= 20 && h >= 7 && tab === 'home') assert.equal(joined.split(CURSOR).length, 2);
        if (!t.depth) assert.doesNotMatch(joined, /\x1b/);
        if (t.ascii) assert.doesNotMatch(plain(joined), /[^\x00-\x7f]/);
      }
      const art = renderOctraEmblem({ t, w, h, subtitle: 'enter workspace', meta: 'devnet' });
      assert.ok(art.every(line => width(line) <= w));
    }
  }
});

test('grapheme widths, line editing and terminal controls are consistent', () => {
  const t = theme({ COLORTERM: 'truecolor' }, true);
  assert.equal(width(t.iris('a界e\u0301👩‍💻🇨🇭')), 8);
  assert.equal(plain(fit(t.sky('a界zen'), 4, '…')), 'a界…');
  assert.equal(clean('hello\x1b[2J\x1b[31m!\r\nnext'), 'hello! next');
  const f = field('🌙e\u0301界');
  edit(f, { name: 'left' });
  edit(f, { name: 'backspace' });
  assert.equal(f.text, '🌙界');
  edit(f, { name: 'home' });
  edit(f, { name: 'delete' });
  assert.equal(f.text, '界');
  edit(f, { name: 'paste', text: 'test phrase ' });
  edit(f, { name: 'word' });
  assert.equal(f.text, 'test 界');
  assert.ok(width(inputLine(t, field('好'.repeat(120)), 21)) <= 21);
  assert.doesNotMatch(inputLine(t, f, 50, '', true), /test|界/);
  const raw = '0x' + 'deaddad1'.repeat(50);
  assert.equal(wrap(raw, 19, true).join(''), raw);
});

test('input decoder handles fragmented UTF-8, CSI and bracketed paste without submitting', async () => {
  const result = [];
  const decoder = readKeys(k => result.push(k));
  const input = Buffer.from('🍵\x1b[A\x1b[200~first\nsecond\r\n\x1b[201~\x1b[Z\x1b');
  for (const b of input) decoder.feed(Buffer.from([b]));
  await delay(70);
  decoder.stop();
  assert.deepEqual(
    result.map(k => k.name),
    ['text', 'up', 'paste', 'backtab', 'esc']
  );
  assert.equal(result[0].text, '🍵');
  assert.equal(result[2].text, 'first\nsecond\r\n');
});

test('updates repaint only changed lines, clear after resize and restore the native cursor', () => {
  let output = '';
  const paint = createPainter({
    write: s => {
      output += s;
    }
  });
  paint(['first', 'abc' + CURSOR], 25, 3);
  assert.match(output, /\x1b\[2;4H\x1b\[\?25h/);
  output = '';
  paint(['first', 'abc' + CURSOR], 25, 3);
  assert.equal(output, '');
  paint(['first', 'xyz'], 25, 3);
  assert.equal(output.includes('first'), false);
  assert.match(output, /\x1b\[\?25l/);
  paint(['first'], 22, 2);
  assert.match(output, /\x1b\[2J/);
});

test('all commands and exact matches stay reachable, including secrets versus secret', () => {
  const app = demoWorkspace();
  app.input = field('/');
  const choices = jumpList(app);
  assert.ok(choices.length > 20);
  for (const c of choices) {
    app.input = field(c.label);
    assert.equal(jumpList(app)[0].label, c.label);
  }
  assert.equal(findItems(app, 'studio')[0].tab, 'wallets');
  assert.equal(findItems(app, 'release task').length, 0);
  assert.equal(findItems(app, 'release checklist')[0].id, 'release/checklist');
  assert.equal(nextAction(app).tab, 'approvals');
  app.approvals = [];
  assert.equal(nextAction(app).tab, 'handoffs');
  app.handoffs = [];
  assert.equal(nextAction(app).create, true);
});

test('small reviews can be paged through to the final byte, with cancel selected', () => {
  const t = theme({ NO_COLOR: '' }, true);
  const app = demoWorkspace();
  const p = { ...app.approvals[0], prepared: { ...app.approvals[0].prepared, data: '0x' + 'ef'.repeat(200) + '12' } };
  const rows = reviewFields(p);
  assert.equal(rows.find(([key]) => key === 'call data')[1], p.prepared.data);
  assert.ok(rows.some(([key]) => key === 'funds check'));
  app.dialog = {
    type: 'confirm',
    title: 'review',
    fields: rows,
    scroll: 0,
    index: 0,
    options: [{ label: 'cancel' }, { label: 'sign and send' }]
  };
  for (const [w, h] of sizes.slice(1)) {
    app.dialog.scroll = 0;
    const screen = frame(app, t, w, h).join('\n');
    assert.match(screen, /\[cancel\]/);
    assert.equal(app.dialog.index, 0);
    assert.match(screen, /preview|demo/);
    let pages = screen;
    while (app.dialog.scroll < app.dialog.maxScroll) {
      app.dialog.scroll = Math.min(app.dialog.maxScroll, app.dialog.scroll + Math.max(1, app.dialog.pageSize - 1));
      pages += '\n' + frame(app, t, w, h).join('\n');
    }
    assert.ok(pages.includes('fee') || pages.includes('fe\ne'));
    assert.ok(rows.findIndex(([label]) => label === 'fee estimate') < rows.findIndex(([label]) => label === 'call data'));
    assert.ok(pages.includes('reason'));
  }
});

test('secret lists never inspect the value, including in find and preview', async () => {
  const app = demoWorkspace();
  app.tab = 'secrets';
  Object.defineProperty(app.secrets[0], 'value', {
    get() {
      throw new Error('unexpected access');
    }
  });
  frame(app, theme(), 79, 24);
  assert.ok(findItems(app, 'DEPLOY_TOKEN').length);
  const messages = [];
  const ui = { info: title => messages.push(title), pick: () => 'reveal', draw() {}, notify() {}, open() {} };
  const actions = createActions(app, ui);
  await actions.activate();
  await actions.submit('/secret');
  await actions.submit('@codex hello');
  await actions.submit('send 1 ETH on base to studio');
  assert.equal(messages.length, 4);
  assert.ok(messages.every(m => m.includes('offline preview')));
});

test('zero-setup preview and help are plain when piped and never migrate or open a workspace', () => {
  const empty = fs.mkdtempSync(path.join(home, 'demo-'));
  fs.mkdirSync(path.join(empty, '.octra-cloud'));
  fs.writeFileSync(path.join(empty, '.octra-cloud/config.json'), '{"handle":"no-contact"}');
  for (const args of [
    ['demo'],
    ['demo', '--chat'],
    ['--demo'],
    ['-h'],
    ['help', 'wallet'],
    ['wallet', '--help'],
    ['privacy'],
    ['-v']
  ]) {
    const res = spawnSync(process.execPath, [cli, ...args], {
      env: { HOME: empty, TERM: 'dumb', PATH: '' },
      encoding: 'utf8',
      timeout: 5000
    });
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /[\x00\x1b]|no-contact/);
    if (args.includes('--chat')) assert.match(res.stdout, /shared chat.*4 messages.*@claude/);
    if (args.includes('wallet')) assert.match(res.stdout, /wallet balance/);
    if (args[0].includes('demo')) assert.match(res.stdout, /preview/);
  }
  assert.equal(fs.existsSync(path.join(empty, '.octra')), false);
});

test('exact unit amounts round-trip down to one lamport, satoshi and wei', () => {
  for (const [d, text] of [
    [6, '0.000001'],
    [8, '0.00000001'],
    [9, '0.000000001'],
    [18, '0.000000000000000001'],
    [18, '3.123456789012345678']
  ]) {
    assert.equal(formatDecimalUnits(parseDecimalUnits(text, d), d), text);
  }
});

test('intent selection honors native assets, exact networks, named signers and the active primary address', async () => {
  const p = { name: 'octra', chain: 'octra-devnet', is_primary: true, has_signer: true };
  const client = {
    primaryOctraWalletMeta: () => p,
    listWallets: async () => ({
      primary_wallet: p,
      wallets: [
        { name: 'main', chain: 'evm', has_signer: true },
        { name: 'watch', chain: 'base', has_signer: false },
        { name: 'l2', chain: 'arbitrum', has_signer: true }
      ]
    })
  };
  const intent = text => executeIntent(client, text, { proposeTx: async data => data });
  assert.throws(() => parseIntent('send 2 SOL on base to bob'), /native asset/);
  assert.throws(() => parseIntent('send 2 USDC on base to bob'), /unsupported asset/);
  assert.throws(() => parseIntent('send 2 OCT to bob data 0xff'), /EVM/);
  await assert.rejects(intent('send 2 ETH on base to bob'), /no signing wallet on base/);
  await assert.rejects(intent('send 2 ETH on base from main to bob'), /main is on evm/);
  await assert.rejects(intent('send 2 ETH from watch to bob'), /no signing wallet/);
  await assert.rejects(intent('send 2 OCT on octra to bob'), /no signing wallet/);
  assert.equal((await intent('send 2 OCT to bob')).result.name, 'octra');
  assert.equal((await intent('send 2 OCT from primary to bob')).result.name, 'octra');
  assert.equal((await intent('send 2 OCT on octra-devnet to bob')).result.name, 'octra');
  assert.equal((await intent('send 2 ETH from l2 to bob')).result.name, 'l2');
  assert.equal((await intent('send 2 ETH on arbitrum to bob')).result.name, 'l2');
  const rpc = new AgentCloudClient({ rpcUrl: 'https://offline.invalid', network: 'devnet' });
  rpc.signer = { address: 'demo' };
  assert.equal(rpc.primaryOctraWalletMeta().chain, 'octra-devnet');
  assert.equal(rpc.exportSessionState().network, 'devnet');
});

test('wrong chain ID stops a prepared transfer and failed SPL reads stay distinct from empty balances', async t => {
  const address = '0x' + 'ab'.repeat(20);
  const target = '0x' + 'cd'.repeat(20);
  const walletMeta = { address, chain: 'base', rpc_url: 'https://offline.invalid' };
  let chain = '0x1',
    ok = 0;
  mockPinnedHttp(t, async (_, options) => {
    const { method } = JSON.parse(options.body);
    const results = {
      eth_chainId: chain,
      eth_getTransactionCount: '0x0',
      eth_gasPrice: '0x1',
      eth_maxPriorityFeePerGas: '0x1',
      eth_call: '0x5f5e100',
      eth_estimateGas: '0x5208'
    };
    if (method === 'getTokenAccountsByOwner' && ok-- <= 0) throw new Error('offline');
    return { ok: true, json: async () => ({ result: results[method] ?? { value: [] } }) };
  });
  const prep = () => prepareChainTxProposal({ walletMeta, to: target, amount: '0.000000000000000001' });
  await assert.rejects(prep(), /expected 8453/);
  chain = '0x2105';
  const tx = await prep();
  assert.equal(tx.amount_raw, '1');
  assert.equal(tx.amount, '0.000000000000000001');
  assert.match(reviewFields({ kind: 'tx', prepared: tx })[0][1], /0\.000000000000000001 ETH/);
  const allInvalid = await fetchExternalTokens({
    chain: 'base',
    address,
    rpcUrl: 'https://offline.invalid',
    tokenAddresses: [target]
  });
  assert.equal(allInvalid.tokens[0].decimals, null);
  assert.equal(allInvalid.tokens[0].amount, null);
  assert.throws(() => formatDecimalUnits(1n, 256), /precision/);
  const query = () => fetchExternalTokens({ chain: 'solana', address: '1'.repeat(32), rpcUrl: 'https://offline.invalid' });
  await assert.rejects(query(), /unavailable/);
  ok = 1;
  assert.equal((await query()).unavailable_programs.length, 1);
  ok = 2;
  assert.deepEqual((await query()).tokens, []);
});

test('passive views leave expiry alone, a replacement session refuses a stale selection and only one approval executes', async () => {
  let count = 0,
    complete;
  const waiting = new Promise(resolve => {
    complete = resolve;
  });
  const client = {
    circleId: 'preview',
    rpcUrl: 'https://offline.invalid',
    signer: { address: 'demo' },
    async getSecret() {
      return { kind: 'wallet', name: 'sample', chain: 'evm', value: 'fixture' };
    },
    async signWalletMessage() {
      count++;
      await waiting;
      return { signature: 'fixture' };
    }
  };
  const server = await startSessionServer(client, { sockPath: process.env.OCTRA_SOCK });
  try {
    const first = await sessionCall('ping');
    await delay(20);
    await sessionCall('wallet_proposals', { passive: true });
    const next = await sessionCall('ping', { passive: true });
    assert.equal(next.expires_at, first.expires_at);
    const { proposal_id: id } = await sessionCall('wallet_propose_sign', { name: 'sample', message: 'example' });
    await assert.rejects(sessionCall('wallet_approve', { id, session_id: 'previous' }), /session changed/);
    const request = sessionCall('wallet_approve', { id, session_id: first.session_id, owner_token: server.ownerToken });
    try {
      for (let i = 0; i < 50 && !count; i++) await delay(4);
      assert.equal(count, 1);
      await assert.rejects(sessionCall('wallet_approve', { id, owner_token: server.ownerToken }), /processing/);
    } finally {
      complete();
    }
    assert.equal((await request).proposal.status, 'executed');
    assert.equal(count, 1);
  } finally {
    complete();
    await server.close();
  }
});

test('an agent prompt does not block review and a local stop uses the prompt signal', async () => {
  const app = demoWorkspace();
  app.demo = false;
  app.unrestrictedAgents.add('codex');
  const log = [];
  const actions = createActions(app, {
    client: {},
    feed: (...items) => log.push(items),
    open() {},
    draw() {},
    notify() {},
    pick: async () => 'stop',
    confirm: async () => true,
    launch: async (id, { signal }) =>
      new Promise(resolve => {
        assert.equal(id, 'codex');
        signal.addEventListener('abort', () => resolve({ code: 0, stdout: 'stopped' }));
      })
  });
  await actions.submit('@codex test prompt');
  assert.equal(app.runs.size, 1);
  assert.equal(nextAction(app).tab, 'approvals');
  app.tab = 'agents';
  app.cursor.agents = sectionItems(app, 'agents').findIndex(a => a.id === 'codex');
  await actions.activate();
  await delay(0);
  assert.equal(app.runs.size, 0);
  assert.equal(log.length, 1);
});

test('signing, approvals and a reveal require confirmation, and note edits keep their revision', async () => {
  const app = demoWorkspace();
  app.demo = false;
  let calls = 0,
    edits,
    seen;
  const ui = {
    client: {
      signWalletMessage() {
        calls++;
      },
      getSecret() {
        calls++;
      },
      putContext(spec) {
        edits = spec;
      }
    },
    ask: async () => 'sample text',
    confirm: async (title, rows) => {
      seen = rows;
      return false;
    },
    busy() {},
    draw() {},
    notify() {},
    open() {},
    feed() {},
    pick: () => 'reveal'
  };
  const actions = createActions(app, ui);
  await actions.submit('/sign octra: sample message');
  assert.equal(seen.find(([name]) => name === 'message')[1], '"sample message"');
  await actions.submit('/approve 8');
  assert.ok(seen.some(([name]) => name === 'to'));
  app.tab = 'secrets';
  await actions.activate();
  assert.equal(calls, 0);
  ui.confirm = () => true;
  ui.pick = title => (title === 'note visibility' ? 'shared' : title === 'save note' ? true : 'edit');
  ui.client.primaryOctraWalletMeta = () => app.wallets[0];
  ui.client.listSecrets = async () => ({ secrets: [] });
  ui.client.getStatus = async () => ({ balance: '1' });
  ui.client.listHandoffs = async () => ({ handoffs: [] });
  ui.client.listContexts = async () => ({ contexts: [] });
  app.tab = 'memory';
  const old = app.memory[0];
  await createActions(app, ui).activate();
  assert.equal(edits.expectedRev, old.rev);
  assert.equal(edits.slot, old.slot);
});

test('first-run option 4 in line-mode REPL opens the offline preview without creating state', () => {
  const dir = fs.mkdtempSync(path.join(home, 'first-'));
  const res = spawnSync(process.execPath, [cli, 'init', '--repl'], {
    input: '4\n',
    env: { HOME: dir, TERM: 'dumb', PATH: '' },
    encoding: 'utf8',
    timeout: 3000
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /explore offline/);
  assert.match(res.stdout, /preview/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('network, wallet and agent aliases agree across the SDK and command surfaces', async () => {
  const { canonicalAgent } = await import('../lib/agent-names.js');
  const { isPrimaryWalletAlias } = await import('../lib/wallets.js');
  assert.equal(canonicalAgent('antigravity'), 'agy');
  assert.equal(canonicalAgent('Claude Code'), 'claude');
  assert.equal(canonicalAgent('Luna'), 'Luna');
  const request = parseIntent('send 0.1 ETH to friend on base from studio');
  assert.equal(request.chain, 'base');
  assert.equal(request.wallet, 'studio');
  assert.equal(request.explicit_chain, true);
  assert.throws(() => parseIntent('send 1 ETH on base to friend on sepolia'), /one transfer network/);
  assert.equal(parseIntent('balance all').action, 'balances_all');
  assert.equal(isPrimaryWalletAlias('Octra'), true);
  const client = new AgentCloudClient({ rpcUrl: 'https://offline.invalid' });
  await assert.rejects(
    client.addWatchWallet({ name: 'octra', chain: 'evm', address: '0x' + 'ab'.repeat(20) }),
    /primary octra wallet/
  );
});

test('env form confirms names only and replaces the actual environment entries', async () => {
  assert.deepEqual(parseEnvValues('A=x=y\n# comment\nB=two'), { A: 'x=y', B: 'two' });
  assert.throws(() => parseEnvValues('wrong-format'), /NAME=value/);
  const app = demoWorkspace();
  app.demo = false;
  app.tab = 'secrets';
  const item = app.secrets[0];
  item.kind = 'env';
  const existing = { ...item, env: { SAMPLE: 'before' } };
  let data, confirmed;
  const ui = {
    client: {
      getSecret: async () => existing,
      putSecret: async params => {
        data = params;
      },
      getStatus: async () => ({}),
      listSecrets: async () => ({ secrets: [item] }),
      listHandoffs: async () => ({ handoffs: [] }),
      listContexts: async () => ({ contexts: [] }),
      primaryOctraWalletMeta: () => app.wallets[0]
    },
    pick: async title => (title.startsWith('access') ? 'env-only' : 'replace'),
    ask: async (title, hint, opts) => {
      assert.ok(opts.mask);
      return 'SAMPLE=after';
    },
    confirm: async (title, rows) => {
      confirmed = JSON.stringify(rows);
      return true;
    },
    draw() {},
    busy() {},
    open() {},
    notify() {}
  };
  await createActions(app, ui).activate();
  assert.match(confirmed, /SAMPLE/);
  assert.doesNotMatch(confirmed, /after|before/);
  assert.deepEqual(data.env, { SAMPLE: 'after' });
  assert.equal(data.expectedRev, item.rev);
});

test('CLI, SDK and MCP interoperate through the same disposable owner review queue', async () => {
  const call = promisify(execFile);
  let count = 0;
  const primary = { name: 'octra', address: 'fixture', chain: 'octra-devnet', is_primary: true };
  const client = {
    circleId: 'example',
    rpcUrl: 'https://offline.invalid',
    signer: { address: 'fixture' },
    primaryOctraWalletMeta() {
      return primary;
    },
    async listWallets() {
      return { primary_wallet: primary, wallets: [] };
    },
    async getSecret() {
      return null;
    },
    _isPrimaryWalletAlias(name) {
      return name === 'octra';
    },
    async prepareWalletTx({ name, to, amount }) {
      return {
        wallet: name,
        chain: primary.chain,
        address: primary.address,
        prepared: { family: 'octra', to, amount, unit: 'OCT', simulation_ok: true }
      };
    },
    async executePreparedWalletTx() {
      count++;
      return { tx_hash: 'mock-only' };
    },
    async signWalletMessage() {
      count++;
      return { signature: 'mock-only' };
    }
  };
  const server = await startSessionServer(client, { sockPath: process.env.OCTRA_SOCK });
  const env = {
    HOME: home,
    OCTRA_HOME: home,
    OCTRA_SOCK: process.env.OCTRA_SOCK,
    OCTRA_OWNER_TOKEN: server.ownerToken,
    PATH: ''
  };
  async function run(...args) {
    const result = await call(process.execPath, [cli, ...args], { env, timeout: 3000 });
    assert.doesNotMatch(result.stdout, /\x1b/);
    return JSON.parse(result.stdout);
  }
  try {
    const tx = await run('wallet', 'send', 'octra', '--to', 'demo', '--amount', '2.5', '--propose');
    const sig = await run('wallet', 'sign', 'octra', '--message', 'sample', '--propose');
    assert.equal(count, 0);
    assert.equal((await run('wallet', 'proposals')).total, 2);
    assert.equal((await run('do', 'reject ' + tx.proposal_id)).proposal.status, 'rejected');
    assert.equal((await run('do', 'approve ' + sig.proposal_id, '--yes')).proposal.status, 'executed');
    assert.equal(count, 1);
    await assert.rejects(run('wallet', 'ls', '--mainnet'), /different circle or endpoint/);
    const result = spawnSync(process.execPath, [cli, 'mcp-server'], {
      env,
      encoding: 'utf8',
      input:
        ['initialize', 'tools/list'].map((method, id) => JSON.stringify({ id: id + 1, jsonrpc: '2.0', method })).join('\n') + '\n'
    });
    assert.equal(result.status, 0, result.stderr);
    const [init, list] = result.stdout
      .trim()
      .split('\n')
      .map(line => JSON.parse(line).result);
    assert.equal(init.serverInfo.name, 'octra');
    assert.equal(init.serverInfo.version, fs.readFileSync(new URL('../VERSION', import.meta.url), 'utf8').trim());
    const names = list.tools.map(o => o.name);
    assert.equal(new Set(names).size, 24);
    assert.ok(
      names.includes('cloud_docs') &&
        names.includes('cloud_wallet_propose_tx') &&
        names.includes('cloud_wallet_propose_sign') &&
        names.includes('cloud_circle_propose_compute')
    );
    assert.ok(!names.includes('cloud_wallet_approve'));
  } finally {
    await server.close();
  }
});

test('multiline editing wraps wide characters and follows the cursor inside the dialog', () => {
  const t = theme({ NO_COLOR: '1' }, true);
  const f = field('🌙月\nalpha\n好🌙');
  edit(f, { name: 'up' });
  assert.equal(f.text.slice(f.pos), 'pha\n好🌙');
  edit(f, { name: 'down' });
  assert.equal(f.pos, f.text.length);
  const rows = inputRows(t, f, 4, 10);
  assert.equal(rows.join('').replace(CURSOR, ''), f.text.replaceAll('\n', ''));
  assert.equal(rows.at(-1), CURSOR);
  const keys = [];
  const decoder = readKeys(k => keys.push(k.name));
  decoder.feed('\x1b\r\n\r');
  decoder.stop();
  assert.deepEqual(keys, ['linefeed', 'linefeed', 'enter']);
  const app = demoWorkspace();
  app.dialog = { title: 'note / content', type: 'input', multiline: true, field: field('試験\n'.repeat(8) + 'text '.repeat(55)) };
  for (const [w, h] of sizes.slice(1)) {
    const lines = frame(app, t, w, h);
    assert.ok(lines.length <= h && lines.every(line => width(line) <= w));
    assert.equal(lines.join('').split(CURSOR).length, 2);
    app.dialog.mask = true;
    assert.doesNotMatch(frame(app, t, w, h).join(''), /試験|text/);
    app.dialog.mask = false;
  }
});

test('expired handoffs return to open work while active and completed claims stay out', () => {
  const app = demoWorkspace();
  app.approvals = [];
  app.handoffs = [
    {
      hid: 11,
      from_agent: 'owner',
      to_agent: 'agy',
      title: 'Update the quickstart',
      priority: 'normal',
      status: 'claimed',
      summary: 'Active claim'
    },
    { hid: 10, from_agent: 'owner', to_agent: 'claude', title: 'Draft release notes', priority: 'normal', status: 'done' }
  ];
  assert.equal(nextAction(app).create, true);
  app.handoffs[0].lease_expired = true;
  assert.equal(nextAction(app).item.hid, 11);
  app.tab = 'handoffs';
  assert.match(frame(app, theme({}, false), 90, 28).join('\n'), /claim expired/);
  app.handoffs[0].status = 'done';
  assert.equal(nextAction(app).create, true);
});

test('signature review shows the actual wallet and never returns its stored value', async () => {
  const app = demoWorkspace();
  const client = { getSecret: async () => null, primaryOctraWalletMeta: () => app.wallets[0] };
  const review = await signatureReview(client, 'primary', 'hello');
  assert.equal(review.address, app.wallets[0].address);
  assert.equal(review.chain, 'octra-devnet');
  assert.equal(findWallet(app.wallets, 'default'), app.wallets[0]);
  assert.equal(findWallet(app.wallets, 'STUDIO'), app.wallets[1]);
  client.getSecret = async () => ({ ...app.wallets[1], kind: 'wallet', value: 'dummy' });
  assert.deepEqual(await signatureReview(client, 'studio', 'hi'), {
    kind: 'sign',
    message: 'hi',
    wallet: 'studio',
    chain: 'base',
    address: app.wallets[1].address
  });
  client.getSecret = async () => ({ ...app.wallets[2], kind: 'wallet', value: '' });
  await assert.rejects(signatureReview(client, 'treasury', 'hi'), /watch-only/);
});

test('a partial token report remains visible after leaving the notification', async () => {
  const app = demoWorkspace();
  app.tab = 'wallets';
  app.cursor.wallets = 2;
  app.demo = false;
  let result = { tokens: [], unavailable_programs: ['one'] };
  const ui = {
    client: {
      getWalletTokens: async name => {
        assert.equal(name, 'treasury');
        return result;
      }
    },
    pick: async () => 'tokens',
    info() {},
    busy() {},
    notify() {}
  };
  const actions = createActions(app, ui);
  const screen = () => frame(app, theme({}, false), 98, 30).join('\n');
  await actions.activate();
  assert.match(screen(), /partial token balances/);
  assert.doesNotMatch(screen(), /no tokens found/);
  result = { tokens: [] };
  await actions.activate();
  assert.doesNotMatch(screen(), /partial token balances/);
  assert.match(screen(), /no tokens found/);
});

test('compute quote approvals render full 64-hex roots without truncation and default to cancel', () => {
  const t = theme({ NO_COLOR: '' }, true);
  const app = demoWorkspace();
  const rootHex = 'ab'.repeat(32);
  const p = {
    id: 9,
    kind: 'compute',
    agent: 'codex',
    wallet: 'octra',
    chain: 'octra-devnet',
    address: app.wallets[0].address,
    status: 'pending',
    reason: 'Run Qwen3-0.6B inference',
    prepared: {
      circle_id: 'octPreviewComputeCircleAddress00000000000000001',
      method_name: 'infer',
      params_json: '["hello"]',
      graph_root: rootHex,
      model_root: 'cd'.repeat(32),
      program_root: 'ef'.repeat(32),
      executor_root: '01'.repeat(32),
      unit_price: '1',
      fee_cap: '2000000000',
      max_quote: '2000000000',
      fuel_limit: 2000000000,
      guest_bytes: 67108864,
      memory_bytes: 1073741824,
      max_output_bytes: 65536
    }
  };
  const rows = reviewFields(p);
  assert.equal(rows.find(([k]) => k === 'graph root')[1], rootHex);
  assert.equal(rows.find(([k]) => k === 'fee cap')[1], '2000000000');
  app.dialog = {
    type: 'confirm',
    title: 'review compute quote',
    fields: rows,
    scroll: 0,
    index: 0,
    options: [{ label: 'cancel' }, { label: 'sign quote and run', danger: true }]
  };
  for (const [w, h] of sizes.slice(1)) {
    app.dialog.scroll = 0;
    const screen = frame(app, t, w, h);
    assert.ok(screen.length <= h && screen.every(line => width(line) <= w));
    assert.match(screen.join('\n'), /\[cancel\]/);
  }
});

test('the Octra surface is local to the full screen and adapts to terminal color depth', () => {
  const rgb = { COLORTERM: 'truecolor', COLORFGBG: '0;15' };
  const t = theme(rgb, true, true);
  assert.match(t.surface, /48;2;0;0;219m/);
  assert.match(t.focus(t.muted('selected')), /38;2;0;0;219;48;2;255;255;0mselected/);
  assert.match(theme({ TERM: 'xterm-256color' }, true, true).surface, /48;5;20m/);
  assert.match(theme({ TERM: 'vt100' }, true, true).surface, /;44m/);
  assert.match(theme({ ...rgb, OCTRA_THEME: 'light' }, true, true).surface, /48;2;255;255;255m/);
  for (const OCTRA_THEME of ['dark', 'terminal']) assert.equal(theme({ ...rgb, OCTRA_THEME }, true, true).surface, '');
  assert.equal(theme(rgb, true).surface, '');
  assert.equal(theme(rgb, false, true).surface, '');
  const mono = theme({ ...rgb, NO_COLOR: '1' }, true, true);
  assert.equal(mono.surface, '');
  assert.equal(mono.active('agents'), '[agents]');
});

test('the painter fills blank cells, resets inline selections and retains incremental redraws', () => {
  let bytes = '';
  const t = theme({ COLORTERM: 'truecolor' }, true, true);
  const paint = createPainter(
    {
      write(data) {
        bytes += data;
      }
    },
    t
  );
  const rows = [t.focus('1 home') + '  2 agents', '', 'x' + CURSOR];
  paint(rows, 25, 3);
  assert.ok(bytes.includes('1 home' + t.surface + '  2 agents'));
  assert.ok(bytes.includes(t.surface + ' '.repeat(25)));
  assert.ok(!bytes.includes(t.reset));
  assert.match(bytes, /\x1b\[3;2H\x1b\[\?25h/);
  bytes = '';
  paint(rows, 25, 3);
  assert.equal(bytes, '');
  paint(['', '', rows[2]], 25, 3);
  assert.ok(bytes.includes(t.surface + ' '.repeat(25)));
  assert.doesNotMatch(bytes, /\x1b\[2;1H/);
});

test('multiline selection on xterm excludes background fill and preserves message indentation', () => {
  for (const OCTRA_THEME of ['blue', 'light']) {
    const env = { TERM: 'xterm-256color', OCTRA_THEME };
    const t = theme(env, true, true);
    let bytes = '';
    const paint = createPainter(
      {
        write(data) {
          bytes += data;
        }
      },
      t
    );
    const rows = [t.focus('user') + '  first', '', '  second'];
    paint(rows, 80, 3);
    assert.ok(bytes.includes('user' + t.surface + '  first\x1b[K'));
    assert.ok(bytes.includes('\x1b[2;1H' + t.surface + '\x1b[K'));
    assert.ok(bytes.includes(t.surface + '  second\x1b[K'));
    assert.doesNotMatch(bytes, / +\x1b\[K/);
    bytes = '';
    paint(['', '', rows[2]], 80, 3);
    assert.ok(bytes.includes('\x1b[1;1H' + t.surface + '\x1b[K'));
    assert.doesNotMatch(bytes, /\x1b\[2;1H/);
    for (const override of [{ TERM: 'screen-256color' }, { TERM: 'tmux' }, { TMUX: 'active' }, { STY: 'active' }]) {
      bytes = '';
      createPainter(
        {
          write(data) {
            bytes += data;
          }
        },
        theme({ ...env, ...override }, true, true)
      )(['a'], 80, 1);
      assert.ok(bytes.includes('a' + ' '.repeat(79)));
    }
  }
});

test('setup choices and the masked unlock field fit at every tested size and palette', () => {
  for (const env of modes) {
    const t = theme(env, true, true);
    for (const [w, h] of sizes) {
      const state = {
        version: '0.3.7',
        network: 'devnet',
        workspace: 'workspace'.repeat(8),
        circleId: 'oct' + 'x'.repeat(50),
        field: field('private-sample'.repeat(6))
      };
      for (const mode of ['setup', 'unlock']) {
        const lines = portalFrame({ ...state, mode, choice: 2 }, t, w, h);
        const output = lines.join('\n');
        assert.ok(lines.length <= h && lines.every(line => width(line) <= w), mode + ' ' + w + 'x' + h);
        if (!t.depth) assert.doesNotMatch(output, /\x1b/);
        if (t.ascii) assert.doesNotMatch(plain(output), /[^\x00-\x7f]/);
        if (w < 20 || h < 7) continue;
        if (mode === 'setup') {
          assert.ok(plain(output).includes('explore offline') || plain(output).includes('demo'));
          assert.ok(plain(output).includes(t.arrow));
        } else {
          assert.doesNotMatch(output, /private|sample/);
          assert.ok(output.includes(t.mask));
          assert.equal(output.split(CURSOR).length, 2);
        }
      }
    }
  }
});

test('the header keeps critical state and exposes additional context at wider sizes', () => {
  const t = theme({ COLORTERM: 'truecolor' }, true, true);
  const app = demoWorkspace();
  const output = w => plain(frame(app, t, w, 24).join('\n'));
  assert.match(output(96), /1 home.*2 wallets.*3 agents.*4 handoffs.*5 memory.*6 secrets.*7 approvals \(1\).*8 settings/);
  assert.match(output(79), /home.*wallets.*agents.*handoffs.*memory.*secrets.*approvals \(1\).*settings/);
  const mono = theme({ NO_COLOR: '1', OCTRA_ASCII: '1' }, true, true);
  assert.match(frame(app, mono, 96, 24).join('\n'), /\[1 home\].*7 approvals.*8 settings/);
  assert.match(output(79), /devnet.*offline preview/);
  assert.match(output(79), /38\.24 OCT/);
  assert.match(output(79), /\/send.*\/receive/);
  assert.match(output(79), /wallets.*latest/);
  assert.match(output(79), /1 request to review/);
  assert.match(output(245), /38\.24 OCT.*claude code/);
  app.demo = false;
  app.activeAgent = 'onchain';
  app.session = { ttl_remaining_sec: 950 };
  app.status.meta = { key_epoch: 2 };
  assert.match(output(245), /devnet.*personal.*ep2.*38\.24 OCT.*@onchain.*16m/);
});

test('agent and wallet shortcuts select only relevant pending requests', () => {
  const app = demoWorkspace();
  const t = theme({ NO_COLOR: '1' }, true, true);
  const ids = () => relatedRequests(app).map(p => p.id);
  app.tab = 'agents';
  assert.deepEqual(ids(), []);
  app.cursor.agents = sectionItems(app, 'agents').findIndex(a => a.id === 'codex');
  assert.deepEqual(ids(), [8]);
  const screen = frame(app, t, 105, 30).join('\n');
  assert.match(screen, /a approvals/);
  assert.match(screen, /MCP . 24 tools/);
  app.tab = 'wallets';
  assert.deepEqual(ids(), [8]);
  app.cursor.wallets = 1;
  assert.deepEqual(ids(), []);
  assert.doesNotMatch(frame(app, t, 105, 30).join('\n'), /a approvals/);
  app.approvals[1].status = 'pending';
  assert.deepEqual(ids(), [7]);
  app.wallets[1].locked = true;
  assert.deepEqual(ids(), []);
});

test('the rotating Octra ring stays upright and inside a fixed box for a complete turn', () => {
  assert.equal(2 * RING_FRAMES * RING_INTERVAL, 3200);
  for (const env of modes) {
    const t = theme(env, true, true);
    for (const h of [4, 9, 19]) {
      const occupied = rows => rows.map(plain).map(line => line.replaceAll(' ', '').length);
      const front = circleMark(t, h);
      const side = circleMark(t, h, RING_FRAMES / 2);
      assert.ok(Math.max(...occupied(side)) < Math.max(...occupied(front)));
      assert.ok(occupied(side).every(n => n > 0));
      for (let i = 0; i < RING_FRAMES; i++) {
        const rows = circleMark(t, h, i);
        assert.equal(rows.length, h);
        assert.ok(rows.every(line => width(line) === h * 2));
        if (!t.depth) assert.doesNotMatch(rows.join(''), /\x1b/);
        if (t.ascii) assert.doesNotMatch(plain(rows.join('')), /[^\x00-\x7f]/);
      }
      assert.deepEqual(circleMark(t, h, RING_FRAMES), front);
    }
  }
});

test('setup and unlock position the ring inside the portal on resize', () => {
  const t = theme({ COLORTERM: 'truecolor' }, true, true);
  for (const [w, h] of sizes) {
    for (const mode of ['setup', 'unlock']) {
      let art;
      const box = { tiles: height => (art = circleMark(t, height, 9)) };
      const lines = portalFrame({ mode, field: field(), choice: 1 }, t, w, h, box);
      if (!art) {
        assert.equal(box.x, undefined);
        continue;
      }
      assert.ok(box.x >= 0 && box.y >= 0);
      assert.ok(box.x + width(art[0]) <= w && box.y + art.length <= h);
      for (const [i, row] of art.entries()) {
        const line = lines[box.y + i];
        assert.ok(line.includes(row));
        assert.equal(width(line.slice(0, line.indexOf(row))), box.x);
      }
    }
  }
});

test('unlock motion pauses during input and stops before the workspace opens', async () => {
  const state = { mode: 'unlock', field: field(), network: 'devnet', workspace: 'personal' };
  const t = theme({ COLORTERM: 'truecolor' }, true, true);
  let bytes = '';
  const out = {
    write: s => {
      bytes += s;
    }
  };
  const paint = createPainter(out, t);
  const motion = ringMotion(t, out, paint);
  const draw = () =>
    paint(
      motion.render(box => portalFrame(state, t, 105, 30, box), Boolean(state.field.text)),
      105,
      30
    );
  try {
    draw();
    bytes = '';
    await delay(RING_INTERVAL * 4);
    assert.ok(bytes.includes('\x1b7') && bytes.includes('\x1b8'));
    assert.doesNotMatch(bytes, /octra|agents|codex|request|\x1b\[K|\x1b\[2J/);
    state.field = field('fixture');
    draw();
    bytes = '';
    await delay(RING_INTERVAL * 2);
    assert.equal(bytes, '');
    out.writableNeedDrain = true;
    state.field = field();
    draw();
    bytes = '';
    await delay(RING_INTERVAL * 2);
    assert.equal(bytes, '');
    out.writableNeedDrain = false;
    motion.stop();
    paint(frame(demoWorkspace(), t, 105, 30), 105, 30, true);
    bytes = '';
    await delay(RING_INTERVAL * 2);
    assert.equal(bytes, '');
  } finally {
    motion.stop();
  }
  const still = theme({ COLORTERM: 'truecolor', OCTRA_REDUCED_MOTION: '1' }, true, true);
  const reduced = ringMotion(still, out, createPainter(out, still));
  try {
    assert.deepEqual(
      reduced.render(box => portalFrame(state, still, 105, 30, box)),
      portalFrame(state, still, 105, 30)
    );
    await delay(RING_INTERVAL * 3);
    assert.equal(bytes, '');
  } finally {
    reduced.stop();
  }
});

test('the workspace stays free of ring art across views, resize and prompt edits', () => {
  const app = demoWorkspace();
  for (const env of modes) {
    const t = theme(env, true, true);
    for (const [w, h] of [
      [20, 7],
      [53, 19],
      [79, 24],
      [105, 30],
      [245, 67]
    ]) {
      for (const tab of sections) {
        app.tab = tab;
        const lines = frame(app, t, w, h);
        assert.doesNotMatch(plain(lines.join('\n')), /[█▀▄]|#{3,}/);
        assert.deepEqual(frame(app, t, w, h), lines);
      }
    }
  }
  app.tab = 'home';
  const screen = () => plain(frame(app, theme({ COLORTERM: 'truecolor' }, true, true), 105, 30).join('\n'));
  const idle = screen();
  assert.match(idle, /1 request to review/);
  assert.match(idle, /studio/);
  app.input = field('write something');
  assert.match(screen(), /1 request to review/);
  assert.match(screen(), /studio/);
  assert.match(screen(), /write something/);
  app.input = field('');
  assert.equal(screen(), idle);
  app.feed = [{ kind: 'codex', text: 'Previous reply' }];
  app.input = field('follow up');
  assert.match(screen(), /Previous reply/);
  assert.match(screen(), /follow up/);
});

test('the desktop holds its layout through drafts, suggestions, preview and expanded chat', () => {
  const app = demoWorkspace();
  app.feed = exampleChat();
  const t = theme({ TERM: 'xterm', COLORTERM: 'truecolor' }, true, true);
  for (const [w, h] of [
    [79, 24],
    [99, 24],
    [113, 28],
    [145, 29],
    [146, 29],
    [155, 38],
    [245, 70]
  ]) {
    const render = text => {
      app.input = field(text);
      const rows = frame(app, t, w, h).map(plain);
      assert.equal(rows.join('').split(CURSOR).length, 2);
      assert.equal(rows.length, h);
      return rows;
    };
    const locate = (rows, s) => {
      const y = rows.findIndex(row => row.includes(s));
      assert.ok(y >= 0, s + ' missing at ' + w + 'x' + h);
      return [width(rows[y].split(s)[0]), y];
    };
    const first = render('');
    const items = ['studio', '1 request to review', 'both tests passed', 'shared chat'];
    if (w >= 113) items.push('release checklist');
    if (w >= 146) items.push('#12');
    const positions = items.map(s => locate(first, s));
    const [x, y] = locate(first, CURSOR);
    for (const word of ['h', 'hi', 'hello', '界'.repeat(w)]) {
      const visible = render(word);
      assert.deepEqual(
        items.map(s => locate(visible, s)),
        positions
      );
      assert.equal(locate(visible, CURSOR)[1], y);
      if (word === 'hi') assert.deepEqual(locate(visible, CURSOR), [x + 2, y]);
    }
    for (const word of ['@', '/', '/sen']) {
      const menu = render(word);
      const selected = app.targets.filter(o => o.option !== null && o.option !== undefined);
      assert.ok(selected.length > 0 && selected.length <= 6);
      assert.ok(
        selected.every(o => o.option !== null && o.option !== undefined && menu[o.y].includes(jumpList(app)[o.option].label))
      );
      assert.deepEqual(locate(menu, 'studio'), positions[0]);
      assert.deepEqual(locate(menu, '1 request to review'), positions[1]);
      locate(menu, 'both tests passed');
      assert.equal(locate(menu, CURSOR)[1], y);
    }
    const draft = render('still here');
    app.dialog = { type: 'info', ...chatPreview(app) };
    assert.match(plain(frame(app, t, w, h).join('\n')), /chat context/);
    assert.deepEqual(app.targets, []);
    app.dialog = null;
    app.showOverview = false;
    const expanded = render('still here').join('\n');
    assert.match(expanded, /both tests passed/);
    assert.doesNotMatch(expanded, /studio/);
    app.showOverview = true;
    assert.deepEqual(render('still here'), draft);
  }
});

test('desktop selection follows the layout and only opt-in left presses count as clicks', () => {
  const app = demoWorkspace();
  app.feed = exampleChat();
  const keys = [];
  const decoder = readKeys(k => keys.push(k), { clicks: true });
  decoder.feed('\x1b[<0;22;');
  decoder.feed('11M\x1b[<0;22;11m\x1b[<32;3;4M\x1b[<2;9;1M\x1b[<65;9;1M\x0f');
  decoder.stop();
  assert.deepEqual(keys, [{ name: 'click', x: 21, y: 10 }, { name: 'wheeldown' }, { name: 'zoom' }]);
  const t = theme({ NO_COLOR: '1', OCTRA_ASCII: '1' }, true, true);
  for (const [w, h] of [
    [79, 24],
    [115, 30],
    [247, 70]
  ]) {
    const rows = frame(app, t, w, h);
    const under = box => rows[box.y].slice(box.x, box.x + box.length);
    for (const [s, ok] of [
      ['studio', o => o.tab === 'wallets' && o.id === 'studio'],
      ['1 request', o => o.tab === 'approvals' && o.id === 8],
      ['* codex', o => o.agent === 'codex'],
      ['/send', o => o.insert === '/send'],
      ['shared chat', o => o.zoom]
    ])
      assert.ok(
        app.targets.some(o => ok(o) && under(o).includes(s)),
        s + ' at ' + w
      );
    assert.ok(app.targets.every(o => o.x >= 0 && o.x + o.length <= w && o.y >= 0 && o.y < h));
  }
  frame(app, t, 19, 6);
  assert.deepEqual(app.targets, []);
});

test('a sparse desktop keeps its two messages and replaces the long setup event with useful actions', () => {
  const app = demoWorkspace();
  app.wallets = app.wallets.slice(0, 1);
  app.approvals = [];
  app.handoffs = [];
  app.activeAgent = 'agy';
  app.feed = [
    { kind: 'you / antigravity', text: 'What next?' },
    { kind: 'antigravity', text: 'Review the Circle.' }
  ];
  app.memory.find(n => n.slot === 'memory/decisions').body =
    '- 2026-12-30: initialized encrypted octra workspace on mainnet (circle `octExample`).';
  app.input = field('hi');
  const t = theme({ TERM: 'xterm-256color' }, true, true);
  const view = () => plain(frame(app, t, 245, 70).join('\n'));
  const output = view();
  for (const s of [
    'What next?',
    'Review the Circle.',
    '2 messages',
    '@antigravity',
    '/make',
    'release checklist',
    'hi' + CURSOR
  ]) {
    assert.ok(output.includes(s), s);
  }
  assert.doesNotMatch(output, /initialized encrypted|octExample|try a message/);
  app.feed.push({ kind: 'local', text: 'Private test' });
  assert.match(view(), /1 local skipped/);
  app.input = field('/send');
  assert.match(view(), /octra command/);
  assert.doesNotMatch(view(), /2 messages/);
  app.feed = [];
  app.input = field('hello');
  assert.match(view(), /new handoff/);
  assert.match(view(), /@claude test who can withdraw/);
});

test('native selection is the default across screens and pointer mode is reversible', async () => {
  const { EventEmitter } = await import('node:events');
  const { enterScreen } = await import('../lib/terminal.js');
  const reports = '\x1b[<0;5;4M\x1b[<0;5;4m\x1b[<65;5;4M';
  for (const opts of [{}, { clicks: true }, { clicks: true, mouse: true }]) {
    const input = Object.assign(new EventEmitter(), {
      isRaw: false,
      setRawMode(value) {
        this.isRaw = value;
      },
      pause() {},
      resume() {}
    });
    const keys = [];
    let out = '';
    const leave = enterScreen(k => keys.push(k), {
      ...opts,
      stdin: input,
      stdout: {
        write(s) {
          out += s;
        }
      }
    });
    try {
      assert.equal(input.isRaw, true);
      assert.equal(out.includes('\x1b[?1000h'), Boolean(opts.mouse));
      assert.equal(out.includes('\x1b[?1006h'), Boolean(opts.mouse));
      assert.ok(out.includes('\x1b[?2004h'));
      input.emit('data', reports);
      assert.deepEqual(
        keys.splice(0).map(k => k.name),
        opts.mouse ? ['click', 'wheeldown'] : []
      );
      input.emit('data', '\x14\x1b[200~a\x14b\x1b[201~');
      assert.deepEqual(keys.splice(0), [{ name: 'togglemouse' }, { name: 'paste', text: 'a\x14b' }]);
      leave.setMouse(true);
      input.emit('data', reports);
      assert.deepEqual(
        keys.splice(0).map(k => k.name),
        opts.clicks ? ['click', 'wheeldown'] : ['wheeldown']
      );
      leave.setMouse(false);
      assert.ok(out.endsWith('\x1b[?1006l'));
      input.emit('data', reports + '\x1b[6~');
      assert.deepEqual(keys, [{ name: 'pagedown' }]);
      leave.setMouse(true);
    } finally {
      leave();
    }
    assert.equal(input.isRaw, false);
    assert.equal(input.listenerCount('data'), 0);
    assert.ok(out.lastIndexOf('\x1b[?1000l') > out.lastIndexOf('\x1b[?1000h'));
    assert.ok(out.endsWith('\x1b[?1049l'));
    assert.ok(!out.includes('\x1b]52;'));
    const previous = out;
    leave.setMouse(false);
    leave();
    assert.equal(out, previous);
  }
});

test('desktop scroll remains on the same lines when an agent adds a message', () => {
  const app = demoWorkspace();
  const t = theme({ NO_COLOR: '1' }, true, true);
  app.feed = Array.from({ length: 32 }, (_, i) => ({ kind: 'codex', text: 'reply ' + i }));
  app.scroll = 8;
  const slice = () => frame(app, t, 150, 31).filter(r => r.includes('reply '));
  const before = slice();
  assert.ok(before.length > 0);
  app.feed.push({ kind: 'codex', text: 'reply 32' });
  app.newLines = true;
  assert.deepEqual(slice(), before);
  app.scroll = 0;
  assert.match(slice().join('\n'), /reply 32/);
});

test('chat keeps the reading position when the 500-message window moves or a batch is merged', () => {
  for (const width of [79, 159, 245])
    for (const overview of [true, false]) {
      for (const synced of [true, false]) {
        const app = demoWorkspace();
        const t = theme({ NO_COLOR: '1' }, true, true);
        const row = i => ({
          ...(synced ? { id: 'm' + i } : {}),
          kind: 'codex',
          text: 'turn-' + i + ' ' + (i % 3 ? 'ok' : 'wide message with unicode 世界 '.repeat(8))
        });
        app.feed = Array.from({ length: 500 }, (_, i) => row(i));
        app.input = field('still typing');
        app.activeAgent = 'codex';
        app.showOverview = overview;
        const visible = () =>
          frame(app, t, width, 31)
            .map((s, i) => [i, s.match(/turn-\d+/)?.[0]])
            .filter(p => p[1]);
        visible();
        app.scroll = Math.floor(app.maxScroll / 2);
        const before = visible();
        assert.ok(before.length);
        if (synced) {
          app.feed = app.feed.slice(3).map(m => ({ ...m }));
          app.feed.splice(12, 0, row(503));
          app.feed.push(row(500), row(501));
        } else {
          app.feed.shift();
          app.feed.push(row(500));
        }
        app.newLines = true;
        assert.deepEqual(visible(), before);
        assert.equal(app.activeAgent, 'codex');
        assert.equal(app.input.text, 'still typing');
        app.scroll = 0;
        assert.equal(visible().at(-1)[1], synced ? 'turn-501' : 'turn-500');
      }
    }
});

test('desktop reflows edited messages and updates their labels and colors', () => {
  const app = demoWorkspace();
  const message = { kind: 'codex', text: 'Initial response.' };
  app.feed.push(message);
  const t = theme({ COLORTERM: 'truecolor' }, true, true);
  const tiny = theme({ NO_COLOR: '1', OCTRA_ASCII: '1' }, true, true);
  const screen = (w, mode) => frame(app, mode, w, 31).join('\n');
  assert.match(plain(screen(158, t)), /Initial response/);
  message.text = 'Updated response '.repeat(35);
  message.fileDerived = true;
  message.folder = 'sample';
  const updated = plain(screen(158, t));
  assert.doesNotMatch(updated, /Initial response/);
  assert.match(updated, /derived from sample/);
  assert.match(updated, /Updated response/);
  const narrow = screen(65, tiny);
  assert.doesNotMatch(narrow, /\x1b/);
  assert.match(narrow, /Updated response/);
  message.kind = 'local';
  message.fileDerived = false;
  const local = plain(screen(158, t));
  assert.match(local, /local only/);
  assert.doesNotMatch(local, /derived from sample/);
  app.feed = [];
  assert.doesNotMatch(screen(158, t), /Updated response/);
});

test('the compact desktop preserves the draft and menu through every responsive breakpoint', () => {
  const app = demoWorkspace();
  app.feed = exampleChat();
  for (const env of [modes[0], modes[8]]) {
    const t = theme(env, true, true);
    for (const [w, h] of [
      [20, 7],
      [26, 11],
      [39, 14],
      [50, 17],
      [72, 21],
      [74, 22],
      [103, 24],
      [104, 24],
      [145, 26],
      [146, 26],
      [246, 70]
    ]) {
      for (const draft of ['hi', '@', '/', '/se']) {
        app.input = field(draft);
        app.match = Math.max(0, jumpList(app).length - 1);
        const rows = frame(app, t, w, h).map(plain);
        const output = rows.join('\n');
        assert.equal(output.split(CURSOR).length, 2);
        assert.ok(output.includes(draft + CURSOR), w + 'x' + h + ' ' + draft);
        const choice = jumpList(app)[app.match];
        if (choice) assert.ok(output.includes(choice.label), w + 'x' + h + ' ' + choice.label);
        assert.ok(app.targets.every(o => o.x >= 0 && o.x + o.length <= w && o.y >= 0 && o.y < h));
        if (w >= 104) assert.ok(rows.every(row => width(row) <= w));
      }
    }
  }
});

test('option word keys, SGR mouse wheel, persistent chat history, and visible add-wallet row work cleanly', async () => {
  const keys = [];
  const decoder = readKeys(k => keys.push(k));
  decoder.feed('\x1bb\x1bf\x1b[1;3D\x1b[1;3C\x1b\x7f\x1bd\x1bx\x1b[<64;10;5M\x1b[<65;10;5M\x1b[<0;10;5M');
  await delay(60);
  decoder.stop();
  assert.deepEqual(
    keys.map(k => k.name),
    ['wordleft', 'wordright', 'wordleft', 'wordright', 'word', 'worddelete', 'wheelup', 'wheeldown']
  );

  const f = field('send 0.1 oct to octTarget');
  edit(f, { name: 'wordleft' });
  assert.equal(f.text.slice(f.pos), 'octTarget');
  edit(f, { name: 'wordleft' });
  assert.equal(f.text.slice(f.pos), 'to octTarget');
  edit(f, { name: 'wordright' });
  assert.equal(f.text.slice(f.pos), ' octTarget');
  edit(f, { name: 'worddelete' });
  assert.equal(f.text, 'send 0.1 oct to');

  const { loadChatHistory, saveChatHistory, clearChatHistory } = await import('../lib/session.js');
  const cid = 'octChatPersistTestCircle000000000000000000001';
  saveChatHistory(cid, [
    { kind: 'you / claude code', text: 'hello' },
    { kind: 'claude code', text: 'world' }
  ]);
  const loaded = loadChatHistory(cid);
  assert.equal(loaded.length, 2);
  assert.equal(loaded[1].text, 'world');
  clearChatHistory(cid);
  assert.deepEqual(loadChatHistory(cid), []);

  const app = demoWorkspace();
  const t = theme({ NO_COLOR: '1' }, true, true);
  app.tab = 'wallets';
  const listView = plain(frame(app, t, 105, 30).join('\n'));
  assert.match(listView, /\+ add wallet/);
  app.cursor.wallets = app.wallets.length;
  const addSelected = plain(frame(app, t, 105, 30).join('\n'));
  assert.match(addSelected, /press enter to add wallet/);

  app.tab = 'home';
  app.feed = Array.from({ length: 20 }, (_, i) => ({ kind: 'claude code', text: 'line ' + i }));
  const chatView = plain(frame(app, t, 105, 20).join('\n'));
  assert.match(chatView, /chat/);
  assert.match(chatView, /scroll/);
});

test('tagging an agent makes it the sticky recipient until switched and shows it in the prompt', async () => {
  const app = demoWorkspace();
  app.demo = false;
  app.activeAgent = 'codex';
  app.unrestrictedAgents.add('agy');
  const calls = [];
  const notices = [];
  const actions = createActions(app, {
    client: {},
    feed() {},
    open(tab) {
      app.tab = tab;
    },
    draw() {},
    notify(msg) {
      notices.push(msg);
    },
    launch: async (id, { prompt }) => {
      calls.push([id, prompt]);
      return { code: 0, stdout: 'ok' };
    }
  });

  assert.equal(promptRoute(app), 'codex');
  await actions.submit('@claude look around');
  await delay(10);
  assert.equal(app.activeAgent, 'claude');
  assert.equal(promptRoute(app), 'claude code');

  await actions.submit('yes');
  await delay(10);
  assert.deepEqual(calls, [
    ['claude', 'look around'],
    ['claude', 'yes']
  ]);

  app.input = field('@gem');
  assert.equal(jumpList(app)[0]?.label, '@antigravity');
  app.input = field('');

  await actions.submit('@gemini');
  assert.equal(app.tab, 'home');
  assert.equal(app.activeAgent, 'agy');
  assert.equal(promptRoute(app), 'antigravity');
  assert.match(notices.at(-1), /antigravity/);

  await actions.submit('check handoff #1');
  await delay(10);
  assert.deepEqual(calls.at(-1), ['agy', 'check handoff #1']);

  app.input = field('send 0.1 oct to alice');
  assert.equal(promptRoute(app), 'antigravity');
  app.input = field('receive oct');
  assert.equal(promptRoute(app), 'antigravity');
  app.input = field('/send');
  assert.equal(promptRoute(app), 'octra');
  app.input = field('/wallets');
  assert.equal(promptRoute(app), 'octra');
  app.input = field('');
  assert.equal(promptRoute(app), 'antigravity');

  const restored = createWorkspace({
    feed: [
      { kind: 'you / claude code', text: 'hi' },
      { kind: 'claude code', text: 'hello' }
    ]
  });
  assert.equal(restored.activeAgent, 'claude');

  const lateReply = createWorkspace({
    feed: [
      { kind: 'you / claude code', text: 'review docs' },
      { kind: 'you / codex', text: 'check tests' },
      { kind: 'codex', text: 'tests finished' },
      { kind: 'claude code', text: 'docs reviewed' }
    ]
  });
  assert.equal(lateReply.activeAgent, 'codex');

  const { loadActiveAgent, saveActiveAgent, saveWorkspaceConfig, loadLocalConfig, updateWorkspaceVault } =
    await import('../lib/session.js');
  const circleA = 'oct' + '1'.repeat(44);
  const circleB = 'oct' + '2'.repeat(44);
  saveWorkspaceConfig({
    network: 'devnet',
    circle_id: circleA,
    cloud_name: 'Iris',
    privacy_class: 'scoped',
    vault_v2: 'vault-a'
  });
  saveActiveAgent(circleA, 'agy');
  assert.equal(loadActiveAgent(circleA), 'agy');
  assert.equal(createWorkspace({ circleId: circleA, feed: [{ kind: 'you / codex', text: 'older' }] }).activeAgent, 'agy');
  saveActiveAgent(circleA, 'onchain');
  assert.equal(createWorkspace({ circleId: circleA, feed: [{ kind: 'you / codex', text: 'older' }] }).activeAgent, 'codex');
  assert.equal(
    createWorkspace({ circleId: circleA, computeModel: { circle_id: circleB }, feed: [{ kind: 'you / codex', text: 'older' }] })
      .activeAgent,
    'onchain'
  );
  saveActiveAgent(circleA, 'agy');
  assert.equal(updateWorkspaceVault(circleA, 'vault-a2'), true);
  assert.equal(loadLocalConfig().vault_v2, 'vault-a2');
  assert.equal(updateWorkspaceVault(circleB, 'wrong-circle'), false);
  assert.equal(loadLocalConfig().vault_v2, 'vault-a2');
  saveWorkspaceConfig({ network: 'devnet', circle_id: circleB, cloud_name: 'Orchid' });
  assert.equal(loadLocalConfig().vault_v2, undefined);
  assert.equal(loadLocalConfig().privacy_class, undefined);
  assert.equal(loadLocalConfig().cloud_name, 'Orchid');
  assert.equal(loadActiveAgent(circleA), 'agy');

  const recipient = '0x' + 'a'.repeat(40);
  assert.equal(parseIntent('send 1 ETH on base to ' + recipient + ' with data 0x1234').data, '0x1234');
  assert.equal(parseIntent('send 1 ETH to ' + recipient + ' on base with data 0x1234').data, '0x1234');
  assert.equal(parseIntent('send 1 ETH to ' + recipient + ' with data 0x1234 on base from studio').data, '0x1234');
  assert.throws(() => parseIntent('send 1 ETH on base to ' + recipient + ' with data 0x123'), /hex call data|calldata hex/);
  for (const mod of ['from', 'on', 'via', 'data', 'with data']) {
    assert.throws(() => parseIntent('send 1 ETH to alex ' + mod), /missing/i);
  }
  assert.equal(parseIntent('send 1 ETH to iris for lunch on Friday').reason, 'for lunch on Friday');
  for (const late of [
    'send 1 ETH to iris for lunch via base',
    'send 1 ETH to iris for lunch on base',
    'send 1 ETH to iris for lunch from studio'
  ]) {
    assert.throws(() => parseIntent(late), /routing|before the reason/i);
  }
  const routeClient = {
    listWallets: async () => ({
      wallets: [
        { name: 'main', chain: 'evm', has_signer: true },
        { name: 'studio', chain: 'base', has_signer: true }
      ]
    })
  };
  await assert.rejects(
    executeIntent(routeClient, 'send 1 ETH to iris for lunch from studio today', { proposeTx: async p => p }),
    /wallet routing/i
  );
  const okEarly = await executeIntent(routeClient, 'send 1 ETH to iris via base for lunch', { proposeTx: async p => p });
  assert.equal(okEarly.result.name, 'studio');
});

test('implicit OCT checks named sources in the reason before choosing the primary wallet', async () => {
  const primary = { name: 'octra', chain: 'octra-devnet', is_primary: true, has_signer: true };
  const studio = { name: 'studio', chain: 'octra-devnet', has_signer: true };
  const proposed = [];
  let reads = 0;
  const client = {
    primaryOctraWalletMeta: () => primary,
    async listWallets() {
      reads++;
      return { primary_wallet: primary, wallets: [studio] };
    }
  };
  const send = text =>
    executeIntent(client, text, {
      proposeTx: async p => {
        proposed.push(p.name);
        return p;
      }
    });
  assert.equal((await send('send 1 OCT to iris for lunch on Friday')).result.name, 'octra');
  assert.equal(reads, 0);
  await assert.rejects(send('send 1 OCT to iris for lunch from studio today'), /wallet routing/i);
  assert.deepEqual(proposed, ['octra']);
  assert.equal((await send('send 1 OCT to iris from studio for lunch today')).result.name, 'studio');
  assert.equal((await send('send 1 OCT to iris for lunch from home today')).result.name, 'octra');
});

test('agent cycling, unstuck history, plain send routing, guided /send, and /receive work end to end', async () => {
  const keys = [];
  const decoder = readKeys(k => keys.push(k));
  decoder.feed('\x1b[1;2A\x1b[1;2B\x1b[1;3A\x1b[1;3B\x1b[1;9A\x1b[1;9B\x1b\x1b[A\x1b\x1b[B');
  await delay(60);
  decoder.stop();
  assert.deepEqual(
    keys.map(k => k.name),
    ['agentprev', 'agentnext', 'agentprev', 'agentnext', 'agentprev', 'agentnext', 'agentprev', 'agentnext']
  );

  const app = demoWorkspace();
  app.demo = false;
  app.localModel = { url: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b', label: 'qwen3:8b' };
  app.computeModel = { circle_id: 'oct' + '9'.repeat(44), label: 'qwen3' };
  app.activeAgent = 'codex';
  const launched = [];
  const shown = [];
  const pickedMenus = [];
  const preparedArgs = [];
  const actions = createActions(app, {
    client: {
      circleId: 'oct' + '1'.repeat(44),
      prepareWalletTx: async params => {
        preparedArgs.push(params);
        return {
          wallet: params.name,
          chain: 'octra-devnet',
          address: app.wallets[0].address,
          prepared: { amount: params.amount, unit: 'OCT', to: params.to, family: 'octra', simulation_ok: true }
        };
      }
    },
    feed() {},
    open(tab) {
      app.tab = tab;
    },
    draw() {},
    notify() {},
    busy() {},
    info(title, desc, rows) {
      shown.push({ title, desc, rows });
    },
    pick: async (title, options) => {
      pickedMenus.push({ title, options });
      if (title.startsWith('send / choose wallet')) return options[0].value;
      if (title.startsWith('send / recipient')) return options[1].value;
      return options[0]?.value;
    },
    ask: async title => (title.includes('amount') ? '0.25' : 'octDestAddr'),
    confirm: async () => false,
    launch: async (id, { prompt }) => {
      launched.push([id, prompt]);
      return { code: 0, stdout: 'queued' };
    }
  });

  app.input = field('draft message');
  actions.cycleAgent(1);
  assert.equal(app.activeAgent, 'agy');
  assert.equal(app.input.text, 'draft message');
  actions.cycleAgent(1);
  assert.equal(app.activeAgent, 'onchain');
  actions.cycleAgent(1);
  assert.equal(app.activeAgent, 'local');
  actions.cycleAgent(-1);
  assert.equal(app.activeAgent, 'onchain');

  app.input = field('@codex');
  app.historyPos = -1;
  assert.ok(jumpList(app).some(item => item.label === '@codex'));
  app.historyPos = 0;
  assert.deepEqual(jumpList(app), []);
  app.input = field('/send');
  assert.deepEqual(jumpList(app), []);
  app.historyPos = -1;
  app.input = field('@loc');
  assert.equal(jumpList(app)[0]?.label, '@local');
  app.input = field('');

  await actions.submit('/receive octra');
  const rec = shown.at(-1);
  assert.match(rec.title, /receive and fund \/ octra/);
  assert.ok(rec.rows.some(([k, v]) => k === 'address' && v === app.wallets[0].address));
  assert.ok(rec.rows.some(([k, v]) => k === 'explorer' && v.includes('devnet.octrascan.io/address.html?addr=')));

  const done = { ...app.approvals[0], id: 9, status: 'executed' };
  app.approvals = [
    { ...done, status: 'rejected', prepared: { to: 'rejected' } },
    { ...done, status: 'pending', prepared: { to: 'pending' } },
    { ...done, chain: 'octra', prepared: { to: 'mainnet' } },
    done
  ];
  await actions.submit('/send');
  const recMenu = pickedMenus.find(m => m.title.startsWith('send / recipient'));
  assert.ok(recMenu);
  assert.deepEqual(
    recMenu.options.map(o => o.value),
    ['__custom__', 'octDemoStagingAddressForOfflinePreviewOnly']
  );
  assert.equal(preparedArgs.at(-1).to, 'octDemoStagingAddressForOfflinePreviewOnly');
  assert.equal(preparedArgs.at(-1).amount, '0.25');

  const octTarget = 'oct' + '5'.repeat(44);
  await actions.submit('/send 0.5 oct to ' + octTarget);
  assert.equal(preparedArgs.at(-1).name, 'octra');
  assert.equal(preparedArgs.at(-1).to, octTarget);
  assert.equal(preparedArgs.at(-1).amount, '0.5');

  await assert.rejects(actions.submit('/send 1 eth from ghost to 0x' + 'a'.repeat(40)), /not found/);
  await assert.rejects(actions.submit('/send ' + octTarget + ' 0'), /positive decimal/);

  app.activeAgent = 'codex';
  app.unrestrictedAgents.add('codex');
  await actions.submit('send 0.1 oct to alice');
  await delay(10);
  assert.deepEqual(launched, [['codex', 'send 0.1 oct to alice']]);

  const t = theme({ NO_COLOR: '1' }, true, true);
  const viewApp = demoWorkspace();
  viewApp.memory.push({
    cid: 9,
    slot: 'private/keys-plan',
    title: 'Private plan',
    tags: ['local-only'],
    rev: 1,
    body: 'local secret context'
  });
  viewApp.tab = 'memory';
  viewApp.cursor.memory = viewApp.memory.length - 1;
  assert.match(plain(frame(viewApp, t, 105, 30).join('\n')), /local-only/);

  viewApp.handoffs.push({
    hid: 99,
    from_agent: 'owner',
    to_agent: 'local',
    title: 'Private task',
    private: true,
    status: 'open',
    priority: 'normal',
    summary: 'stay local'
  });
  viewApp.tab = 'handoffs';
  viewApp.cursor.handoffs = viewApp.handoffs.length - 1;
  assert.match(plain(frame(viewApp, t, 105, 30).join('\n')), /local-only/);
});

test('add wallet puts import first, wallets show tx history inline and in menu, and send validates .eth/.sol upfront', async () => {
  const app = demoWorkspace();
  const t = theme({ NO_COLOR: '1' }, true, true);
  for (let i = 0; i < app.wallets.length; i++) {
    app.tab = 'wallets';
    app.cursor.wallets = i;
    const screen = plain(frame(app, t, 105, 30).join('\n'));
    assert.match(screen, /recent transactions/);
  }

  app.demo = false;
  const pickLog = [];
  const askLog = [];
  const infoLog = [];
  const prepared = [];
  const actions = createActions(app, {
    client: {
      circleId: 'oct' + '1'.repeat(44),
      resolveRecipientAddress: async (raw, family) => {
        if (raw === 'vitalik.eth' && family === 'evm') {
          return { address: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045', resolved_from: 'ens' };
        }
        throw new Error('not found: ' + raw);
      },
      prepareWalletTx: async params => {
        prepared.push(params);
        return {
          wallet: params.name,
          chain: 'base',
          address: app.wallets[1].address,
          prepared: {
            amount: params.amount,
            unit: 'ETH',
            to: params.to,
            recipient_resolved: params.recipientResolved,
            family: 'evm',
            simulation_ok: true
          }
        };
      },
      getWalletHistory: async name => ({
        name,
        chain: 'base',
        address: app.wallets[1].address,
        explorer_url: 'https://basescan.org/address/' + app.wallets[1].address,
        transactions: [
          { hash: '0x' + 'a'.repeat(64), direction: 'in', amount: '0.25', unit: 'ETH', block: 12345, status: 'confirmed' }
        ]
      })
    },
    feed() {},
    open(tab) {
      app.tab = tab;
    },
    draw() {},
    notify() {},
    busy() {},
    info(title, desc, rows) {
      infoLog.push({ title, desc, rows });
    },
    pick: async (title, options) => {
      pickLog.push({ title, values: options.map(o => o.value) });
      if (title === 'add wallet') throw new Error('stop-after-menu');
      if (title.startsWith('studio /')) return 'history';
      return options[0]?.value;
    },
    ask: async (title, hint, opts) => {
      askLog.push({ title, description: opts?.description || '', validate: opts?.validate });
      if (title.includes('amount')) return '0.01';
      if (title.includes('call data')) return '';
      return 'vitalik.eth';
    },
    confirm: async () => false
  });

  await assert.rejects(actions.newItem('wallets'), /stop-after-menu/);
  const addMenu = pickLog.find(p => p.title === 'add wallet');
  assert.deepEqual(addMenu.values, ['import', 'new', 'watch']);

  app.tab = 'wallets';
  app.cursor.wallets = 1;
  await actions.activate();
  const wMenu = pickLog.find(p => p.title.startsWith('studio /'));
  assert.ok(wMenu.values.includes('history'));
  assert.match(infoLog.at(-1).title, /transaction history \/ studio/);
  assert.ok(infoLog.at(-1).rows.some(([, v]) => String(v).includes('0x' + 'a'.repeat(64))));

  askLog.length = 0;
  await assert.rejects(actions.submit('/send 0.01 eth from studio to toly.sol'), /solana wallets/);
  assert.equal(askLog.length, 0);
  await assert.rejects(actions.submit('/send 0.01 eth from studio to nope.xyz'), /unsupported domain/);
  assert.equal(askLog.length, 0);
  await assert.rejects(actions.submit('/send 0.01 eth from studio to missing.eth'), /not found/);
  assert.equal(askLog.length, 0);

  const preparedBeforeOddHex = prepared.length;
  await assert.rejects(actions.submit('/send 0.01 eth from studio to vitalik.eth with data 0x123'), /hex call data|calldata hex/);
  assert.equal(prepared.length, preparedBeforeOddHex);

  await actions.submit('/send 0.01 eth from studio to vitalik.eth');
  assert.equal(prepared.at(-1).to, '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045');
  assert.match(prepared.at(-1).recipientResolved, /vitalik\.eth -> 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045 \(ens\)/);

  askLog.length = 0;
  await actions.submit('/send vitalik.eth');
  const amtAsk = askLog.find(a => a.title.includes('amount'));
  assert.ok(amtAsk);
  assert.match(amtAsk.description, /vitalik\.eth -> 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045 \(ens\)/);
});

test('guided send preserves the active Circle and explicit wallet, unit and network', async () => {
  const { wallets } = demoWorkspace();
  wallets.push({ name: 'savings', chain: 'octra', has_signer: true });
  const select = text => transferWallets(guidedSend(text).intent, wallets).map(w => w.name);
  assert.deepEqual(select('1 OCT to iris'), ['octra']);
  assert.deepEqual(select('1 OCT from savings to iris'), ['savings']);
  assert.deepEqual(select('1 OCT on octra to iris'), ['savings']);
  assert.deepEqual(select('0.1 ETH from studio on base to iris.eth'), ['studio']);
  assert.throws(() => select('1 SOL from studio to iris.eth'), /studio is on base/);
  assert.throws(() => select('0.1 ETH on sepolia to iris.eth'), /sepolia/);
  assert.throws(() => select('0.1 ETH on sepolia from studio to iris.eth'), /sepolia/);
  assert.throws(() => select('1 OCT to iris for lunch from savings tomorrow'), /place wallet routing/);
  assert.throws(() => guidedSend('1 OCT to iris on'), /missing network/);
  assert.throws(() => guidedSend('1 OCT to iris from'), /missing wallet/);
  assert.deepEqual(select('1 OCT'), ['octra']);
  assert.equal(guidedSend('1 OCT').to, undefined);
  assert.equal(guidedSend('iris.sol').family, 'solana');
  assert.equal(guidedSend('iris.eth 0.2').amount, '0.2');
});

test('named wallet commands do not substitute an unrelated address', async () => {
  const app = createWorkspace({ primary: demoWorkspace().wallets[0] });
  const calls = [];
  const ui = { info: (...args) => calls.push(args), pick: () => assert.fail('unexpected picker') };
  const a = createActions(app, ui);
  for (const command of ['/receive', '/fund', '/history', '/txs']) {
    await assert.rejects(a.submit(command + ' missing'), /not found/);
  }
  assert.equal(calls.length, 0);
  await a.submit('/receive primary');
  assert.equal(Object.fromEntries(calls[0][2]).address, app.wallets[0].address);
});

test('newer wallet history survives an older inline response and a later refresh', async () => {
  const app = createWorkspace({ primary: demoWorkspace().wallets[0] });
  let earlier;
  const client = {
    getWalletHistory: async (name, { limit }) =>
      limit === 8
        ? new Promise(resolve => {
            earlier = resolve;
          })
        : { transactions: [{ hash: 'new' }] }
  };
  const a = createActions(app, { client, draw() {}, info() {}, busy() {} });
  app.tab = 'wallets';
  a.loadDetail();
  await a.submit('/history octra');
  earlier({ transactions: [{ hash: 'old' }] });
  await delay(0);
  const { getWalletCache } = await import('../lib/workspace.js');
  assert.equal(getWalletCache(app, app.txHistory, app.wallets[0]).transactions[0].hash, 'new');
  app.txHistory.clear();
  a.loadDetail();
  app.txHistory.clear();
  earlier({ transactions: [{ hash: 'stale' }] });
  await delay(0);
  assert.equal(app.txHistory.size, 0);
});

test('history deduplicates submitted receipts and distinguishes wallet addresses', () => {
  const app = demoWorkspace();
  const wallet = app.wallets[1];
  const submitted = {
    wallet: wallet.name,
    chain: wallet.chain,
    address: wallet.address,
    kind: 'tx',
    status: 'submitted',
    prepared: { amount: '0.05', unit: 'ETH' },
    result: { tx_hash: '0xAB' }
  };
  app.submitted.push(submitted, { ...submitted, address: 'former address', result: { tx_hash: 'other' } });
  const out = walletTransactions(wallet, {}, app);
  assert.equal(out.length, 1);
  assert.equal(out[0].status, 'submitted');
  const indexed = { transactions: [{ hash: '0xab', status: 'confirmed' }] };
  assert.deepEqual(walletTransactions(wallet, indexed, app), indexed.transactions);
  assert.equal(historyDetails(wallet, indexed, app).filter(([label]) => label[0] === '#').length, 1);
});

test('the EVM history data model keeps wei precision', async t => {
  const address = '0x' + 'a'.repeat(40);
  mockPinnedHttp(t, async () => ({
    ok: true,
    async json() {
      return { result: ['1', '1000000000000000001'].map(value => ({ value, to: address })) };
    }
  }));
  const history = await fetchExternalTxHistory({ chain: 'evm', address });
  assert.deepEqual(
    history.transactions.map(row => row.amount),
    ['0.000000000000000001', '1.000000000000000001']
  );
});

test('Agents shows and stops a local prompt without repeating the current turn', async () => {
  const localModel = { url: 'http://127.0.0.1:11434/v1', model: 'sample', max_tool_rounds: 0 };
  const app = createWorkspace({ localModel, activeAgent: 'local' });
  app.loading = false;
  app.feed.push({ kind: 'local', text: 'previous reply' });
  let turn;
  const a = createActions(app, {
    client: {},
    draw() {},
    notify() {},
    open(tab) {
      app.tab = tab;
    },
    feed(kind, text) {
      app.feed.push({ kind, text });
    },
    runLocal(args) {
      turn = args;
      return new Promise(resolve => args.signal.addEventListener('abort', () => resolve({ code: 0, stdout: 'late' })));
    },
    async pick(title, items) {
      return items.find(o => o?.value === 'stop')?.value;
    },
    async confirm() {
      return true;
    }
  });
  assert.equal(nextAction(app).create, true);
  await a.submit('new turn');
  assert.deepEqual(
    turn.recentChat.map(o => o.text),
    ['previous reply']
  );
  await a.submit('/agents');
  app.cursor.agents = sectionItems(app).findIndex(o => o.id === 'local');
  assert.ok(app.cursor.agents >= 0);
  const page = plain(frame(app, theme({ NO_COLOR: '1' }, true, true), 79, 24).join('\n'));
  assert.match(page, /tool rounds\s+0/);
  assert.match(page, /stop this prompt/);
  await a.activate();
  assert.ok(turn.signal.aborted);
  await delay(0);
  assert.equal(app.runs.size, 0);
  assert.equal(app.feed.at(-1).text, 'new turn');
});

test('home shows wallet shortcuts once and keeps the active recipient on narrow prompts', () => {
  const app = demoWorkspace();
  app.demo = false;
  app.activeAgent = 'local';
  app.localModel = { model: 'sample', url: 'http://127.0.0.1:11434/v1' };
  const t = theme({ NO_COLOR: '1', OCTRA_ASCII: '1' }, true, true);
  const home = plain(frame(app, t, 79, 24).join('\n'));
  for (const cmd of ['/send', '/receive', '/encrypt']) assert.equal(home.split(cmd).length, 2);
  assert.match(home, /wallets.*agents.*latest/);
  assert.match(home, /enc 0 OCT/);
  assert.equal(home.split('2.5 OCT').length, 2);
  const wide = plain(frame(app, t, 131, 30).join('\n'));
  assert.equal(wide.split('release checklist').length, 2);
  assert.match(plain(frame(app, t, 20, 7).join('\n')), /send 2\.5 OCT/);
  assert.match(plain(frame(app, t, 26, 11).join('\n')), /local >/);
});

test('v0.5.0 slash commands are alphabetical with zero agents, agents stay fixed when cycling, and /clear writes a Circle tx', async () => {
  const { commands, readyAgents } = await import('../lib/workspace.js');
  const labels = commands.map(c => c.cmd);
  assert.deepEqual(
    labels,
    [...labels].sort((a, b) => a.localeCompare(b))
  );
  for (const agentCmd of ['claude', 'codex', 'kimi', 'antigravity', 'agy', 'onchain']) {
    assert.ok(!labels.includes(agentCmd), 'unexpected agent slash command: ' + agentCmd);
  }
  for (const privCmd of ['encrypt', 'decrypt', 'stealth', 'claim', 'clear', 'new', 'cron', 'model', 'do', 'local']) {
    assert.ok(labels.includes(privCmd), 'missing slash command: ' + privCmd);
  }

  const app = demoWorkspace();
  const t = theme({ NO_COLOR: '1', OCTRA_ASCII: '1' }, true, true);
  const before = plain(frame(app, t, 120, 26).join('\n'));
  const colBefore = before.slice(before.indexOf('agents'));
  const claudePosBefore = colBefore.indexOf('* claude code');
  const codexPosBefore = colBefore.indexOf('* codex');
  const agyPosBefore = colBefore.indexOf('* antigravity');
  assert.ok(claudePosBefore > 0 && codexPosBefore > claudePosBefore && agyPosBefore > codexPosBefore);

  app.demo = false;
  let clearedCircle = false;
  let clearFeedCalls = 0;
  let confirmOpts = null;
  const rejectedViaSession = false;
  const actions = createActions(app, {
    client: {
      circleId: 'oct' + '1'.repeat(44),
      async clearChatContext({ agent }) {
        clearedCircle = agent;
        return { ok: true, tx_hash: 'deadbeef12345678', session_epoch: 1, cleared_at: new Date().toISOString() };
      },
      async getStatus() {
        return app.status;
      },
      async listContexts() {
        return { contexts: app.memory };
      },
      async listHandoffs() {
        return { handoffs: app.handoffs };
      },
      async listSecrets() {
        return { secrets: [] };
      },
      primaryOctraWalletMeta() {
        return app.wallets[0];
      },
      async scanStealthOutputs() {
        return {
          scanned: 12,
          claimable: [{ id: 4, amount: '2.5', epoch: 100, sender: 'oct' + '9'.repeat(44), tx_hash: 'aa'.repeat(32) }]
        };
      },
      async getEncryptedBalance() {
        return { ok: true, status: 'zero', encrypted_balance: '0', cipher_present: false, has_pvac_pubkey: false };
      }
    },
    feed() {},
    clearFeed() {
      clearFeedCalls++;
      app.feed = [];
      app.history = [];
    },
    open(tab) {
      app.tab = tab;
    },
    draw() {},
    notify() {},
    busy() {},
    info(title, desc, rows) {
      confirmOpts = { title, desc, rows };
    },
    pick: async () => 'review',
    confirm: async (title, rows, verb, warning, opts) => {
      confirmOpts = { title, rows, verb, warning, opts };
      return opts?.rejectLabel === 'reject' ? 'reject' : true;
    }
  });

  actions.cycleAgent(1);
  const after = plain(frame(app, t, 120, 26).join('\n'));
  const colAfter = after.slice(after.indexOf('agents'));
  assert.ok(
    colAfter.indexOf('* claude code') < colAfter.indexOf('* codex') &&
      colAfter.indexOf('* codex') < colAfter.indexOf('* antigravity')
  );
  assert.ok(readyAgents(app).includes('codex'));

  await assert.rejects(actions.submit('/claude hi'), /@claude/);
  await assert.rejects(actions.submit('/codex hi'), /@codex/);
  await assert.rejects(actions.submit('/onchain hi'), /@onchain/);

  await actions.submit('/new');
  assert.equal(clearedCircle, false);
  assert.equal(clearFeedCalls, 1);

  await actions.submit('/reset-devices');
  assert.ok(clearedCircle);
  assert.equal(clearFeedCalls, 2);

  await actions.submit('/claim');
  assert.match(confirmOpts.title, /stealth outputs \/ claim/);
  assert.equal(app.stealthOutputs.length, 1);

  await actions.submit('/encrypt 1.5');
  assert.match(confirmOpts.title, /octra privacy \/ encrypt/);
  assert.match(confirmOpts.desc, /PVAC-HFHE/);

  app.demo = true;
  const pendingProposal = {
    id: 8,
    kind: 'tx',
    agent: 'codex',
    wallet: 'octra',
    chain: 'octra-devnet',
    address: app.wallets[0].address,
    status: 'pending',
    prepared: { amount: '2.5', unit: 'OCT', to: 'octDemoTarget', family: 'octra', simulation_ok: true }
  };
  app.approvals = [pendingProposal];
  await actions.submit('/approve 8');
  assert.equal(confirmOpts.opts?.rejectLabel, 'reject');
  assert.equal(pendingProposal.status, 'rejected');
  assert.equal(rejectedViaSession, false);
});

test('v0.5.0 CLI model/agent subcommands work cleanly and never touch user config', () => {
  const isoHome = fs.mkdtempSync(path.join(home, 'v050-cli-'));
  const env = { HOME: isoHome, OCTRA_HOME: isoHome, PATH: process.env.PATH };
  const run = (...args) => {
    const res = spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 5000 });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  const show1 = run('model', 'show');
  assert.equal(Object.keys(show1.agent_models)[0], 'local');
  assert.equal(Object.keys(show1.agent_models).at(-1), 'onchain');
  assert.equal(show1.agent_models.claude, 'haiku');
  assert.equal(show1.agent_models.codex, 'low');
  assert.equal(show1.agent_models.onchain, 'coming soon');
  const set1 = run('model', 'set', 'claude', 'sonnet');
  assert.equal(set1.model, 'sonnet');
  assert.equal(run('model', 'show').agent_models.claude, 'sonnet');
  assert.equal(run('model', 'clear', 'claude').default_model, 'haiku');

  const added = run('agent', 'add', 'mybot', '--name', 'My Bot', '--command', 'echo', '--args', '{{prompt}}');
  assert.equal(added.ok, true);
  assert.equal(run('agent', 'ls').count, 1);
  assert.equal(run('agent', 'rm', 'mybot').removed, true);
  assert.equal(run('agent', 'ls').count, 0);
  const initRes = run('agent', 'init', '--json');
  assert.match(initRes.prompt, /menu_actions/);
});

test('shared chat preview, audience isolation, Ctrl+G/Ctrl+N keys, and recipient chooser agree with provider prompts', async () => {
  const app = demoWorkspace();
  app.demo = false;
  app.feed = [...exampleChat(), { kind: 'you / local', text: 'local question' }, { kind: 'local sample', text: 'local answer' }];
  const cloud = chatPreview(app);
  assert.equal(cloud.title, '@claude / chat context');
  assert.match(cloud.description, /skipping 2 local messages/);
  assert.deepEqual(cloud.messages, exampleChat());
  app.input = field('@gemini test that');
  assert.equal(chatPreview(app).title, '@antigravity / chat context');
  app.input = field('@local');
  app.localModel = { model: 'sample' };
  assert.deepEqual(chatPreview(app).messages, app.feed);
  app.input = field('@onchain');
  assert.deepEqual(chatPreview(app).messages, []);
  app.input = field('draft');
  app.feed = Array.from({ length: 21 }, (_, i) => ({ kind: 'codex', text: 'turn-' + i + '!' }));
  assert.deepEqual(chatPreview(app).messages, app.feed.slice(1));
  app.feed.push({ kind: 'claude code', text: 'start ' + 'x'.repeat(5000) + ' end' });
  const preview = chatPreview(app).messages;
  const prompt = buildTurnPrompt('draft', app.feed);
  assert.equal(preview.length, 20);
  assert.match(preview.at(-1).text, /^start .*\n\[\.\.\.\]\n.* end$/);
  assert.ok(prompt.includes(preview.map(m => '[' + m.kind + ']\n' + m.text).join('\n\n')));
  assert.doesNotMatch(prompt, /turn-0!|turn-1!/);
  assert.equal(prompt.split('draft').length, 2);

  const keys = [];
  const decoder = readKeys(k => keys.push(k.name));
  decoder.feed(Buffer.from('\x07\x0e'));
  decoder.stop();
  assert.deepEqual(keys, ['context', 'newchat']);

  const demo = demoWorkspace();
  demo.feed = exampleChat();
  demo.input = field('keep this draft');
  const log = [];
  let clearCount = 0;
  const a = createActions(demo, {
    client: {},
    notify(msg) {
      log.push(msg);
    },
    previewChat() {
      log.push('preview');
    },
    open() {},
    confirm(title) {
      log.push(title);
      return false;
    },
    clearFeed() {
      clearCount++;
      demo.feed = [];
    }
  });
  await a.submit('/chat');
  assert.deepEqual(log, ['preview']);
  demo.runs.set('codex', new AbortController());
  for (const cmd of ['/clear', '/new']) {
    await a.submit(cmd);
    assert.match(log.at(-1), /wait for it to finish/);
  }
  assert.equal(clearCount, 0);
  assert.deepEqual(demo.feed, exampleChat());
  assert.equal(demo.input.text, 'keep this draft');
  demo.runs.clear();
  await a.submit('/new');
  assert.equal(clearCount, 1);
  assert.deepEqual(demo.feed, []);

  const viewApp = demoWorkspace();
  viewApp.feed = exampleChat();
  viewApp.showOverview = false;
  viewApp.input = field('@');
  const choices = jumpList(viewApp);
  const names = choices.map(c => c.label);
  viewApp.match = choices.findIndex(c => c.agent === 'claude');
  assert.equal(promptRoute(viewApp), 'claude code');
  assert.equal(chatPreview(viewApp, choices[viewApp.match]).title, '@claude / chat context');
  const t = theme({ NO_COLOR: '1', OCTRA_ASCII: '1' }, true, true);
  const picker = plain(frame(viewApp, t, 100, 24).join('\n'));
  assert.match(picker, /who replies next/);
  assert.match(picker, /@codex.*both tests passed/);
  assert.match(picker, /4 messages.*@claude/);
  viewApp.activeAgent = 'claude';
  assert.deepEqual(
    jumpList(viewApp).map(c => c.label),
    names
  );
  viewApp.input = field('');
  const thread = plain(frame(viewApp, t, 100, 24).join('\n'));
  assert.match(thread, /you .*@claude.*design a tip jar/);
  assert.match(thread, /@codex.*both tests passed/);
  assert.match(thread, /shared chat.*4 messages.*@claude.*ctrl\+g/);
});

test('shared chat applies a remote reset once and excludes replies from the old session', async () => {
  const { loadChatHistory } = await import('../lib/session.js');
  const app = demoWorkspace();
  app.demo = false;
  app.activeAgent = 'claude';
  const circleId = 'oct' + 'R'.repeat(44);
  const body = JSON.stringify({ session_epoch: 2, cleared_at: '2025-01-02T00:00:00Z' });
  let finish;
  const actions = createActions(app, {
    client: {
      circleId,
      signer: { address: 'oct' + 'A'.repeat(44) },
      async getStatus() {
        return app.status;
      },
      async listContexts() {
        return { contexts: [{ slot: 'chat/session', body }] };
      },
      async listHandoffs() {
        return { handoffs: [] };
      },
      async listSecrets() {
        return { secrets: [] };
      },
      primaryOctraWalletMeta() {
        return app.wallets[0];
      }
    },
    draw() {},
    open() {},
    notify() {},
    busy() {},
    launch() {
      return new Promise(resolve => {
        finish = resolve;
      });
    },
    feed(kind, text) {
      app.feed.push({ kind, text, ts: '2025-01-01T00:00:00Z' });
    }
  });
  await actions.submit('review the old draft');
  assert.equal(app.runs.size, 1);
  app.history = ['old draft'];
  app.contextUsage.set('codex', { used: 215 });
  app.input = field('unsent draft');
  app.feed.push({ kind: 'claude code', text: 'new result', ts: '2025-01-03T00:00:00Z' });
  await actions.refresh(false, false);
  assert.equal(app.input.text, 'unsent draft');
  assert.deepEqual(app.history, []);
  assert.equal(app.contextUsage.size, 0);
  assert.deepEqual(
    loadChatHistory(circleId).map(m => m.text),
    ['new result']
  );
  app.history = ['new command'];
  finish({ code: 0, stdout: 'late result' });
  await delay(10);
  await actions.refresh(false, false);
  assert.deepEqual(
    app.feed.map(m => m.text),
    ['new result']
  );
  assert.deepEqual(app.history, ['new command']);
  assert.equal(app.runs.size, 0);
});

test('an unconfirmed cross-device reset clears local chat and records receipt for reconciliation', async () => {
  const app = demoWorkspace();
  app.demo = false;
  app.feed = exampleChat();
  app.history = ['draft one'];
  let clearCount = 0;
  const notices = [];
  const actions = createActions(app, {
    client: {
      circleId: 'oct' + 'N'.repeat(44),
      async clearChatContext() {
        return { ok: false, tx_hash: 'deadbeef11223344' };
      }
    },
    confirm: async () => true,
    busy() {},
    open() {},
    notify(msg) {
      notices.push(msg);
    },
    clearFeed() {
      clearCount++;
      app.feed = [];
      app.history = [];
    }
  });
  await actions.submit('/reset-devices');
  assert.equal(clearCount, 1);
  assert.equal(app.pendingResetTx, 'deadbeef11223344');
  assert.equal(app.chatSession, null);
  assert.match(notices.at(-1), /check receipt/i);
});

test('run now sends the selected handoff and its claim to local and custom endpoints', async () => {
  for (const id of ['local', 'paper']) {
    const app = demoWorkspace();
    app.demo = false;
    app.localModel = { model: 'small', url: 'http://127.0.0.1:11434/v1' };
    app.customAgents = [
      {
        id: 'paper',
        label: 'Paper',
        installed: true,
        authenticated: true,
        manifest: { type: 'openai', url: 'https://offline.invalid/v1', default_model: 'sample' }
      }
    ];
    app.tab = 'handoffs';
    app.handoffs = [{ hid: 24, title: 'test a Circle', ctx_slots: ['build'], status: 'open', to_agent: id }];
    const answers = ['run_now', id];
    const calls = [];
    let approvals = 0;
    const actions = createActions(app, {
      client: {},
      pick: async () => answers.shift(),
      confirm: async () => {
        approvals++;
        return true;
      },
      open(tab) {
        app.tab = tab;
      },
      draw() {},
      notify() {},
      busy() {},
      feed() {},
      runLocal(args) {
        calls.push(args);
        return Promise.resolve({ code: 0, stdout: 'tests passed' });
      }
    });
    await actions.activate();
    assert.equal(approvals, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].handoffId, 24);
    assert.equal(calls[0].claim, true);
    assert.match(calls[0].prompt, /test a Circle/);
    if (id === 'paper') assert.equal(calls[0].callerScope, 'cloud');
    assert.equal(app.focusHandoff, 24);
    assert.equal(app.tab, 'home');
    await delay(10);
  }
});

test('the active agent stays visible in large rosters and an unknown balance stays distinct from zero', async () => {
  const { encryptedBalanceText } = await import('../lib/workspace.js');
  const app = demoWorkspace();
  app.customAgents = Array.from({ length: 12 }, (_, i) => ({
    id: 'tool' + i,
    label: 'tool' + i,
    authenticated: true,
    installed: true,
    manifest: { type: 'openai' }
  }));
  app.activeAgent = 'tool11';
  const t = theme({ NO_COLOR: '1', OCTRA_ASCII: '1' }, true, true);
  const lines = plain(frame(app, t, 94, 24).join('\n')).split('\n');
  assert.ok(lines.some(line => /> . tool11/.test(line)));
  app.status.encrypted_balance = null;
  app.status.encrypted_status = 'unavailable';
  assert.match(encryptedBalanceText(app), /unavailable/);
  app.status.encrypted_status = 'zero';
  assert.equal(encryptedBalanceText(app), 'enc 0 OCT');
  app.status.balance = '8.456789';
  app.status.encrypted_balance = '2.125';
  for (const tab of sections) {
    app.tab = tab;
    const text = plain(frame(app, t, 79, 24).join('\n'));
    assert.ok(text.includes('8.456789') && text.includes('2.125'), tab);
  }
});

test('routine schedules accept ranges and reject out-of-range times and zero steps', async () => {
  const { validateCronExpr } = await import('../lib/routines.js');
  for (const spec of ['*/15 * * * *', '0 9-17/2 * * 1-5', '5,35 0 * * 0,7']) assert.equal(validateCronExpr(spec), spec);
  for (const spec of ['*/0 * * * *', '60 * * * *', '0 24 * * *', '0 2 * 13 *', '0 9 * * 8', '0 17-9 * * *']) {
    assert.throws(() => validateCronExpr(spec), undefined, spec);
  }
});

test('fresh routine state wins over a stale manual run and control records stay out of notes', async () => {
  const app = demoWorkspace();
  app.demo = false;
  const job = { id: 'summary', name: 'Summary', task: 'list open work', agent: 'codex', schedule: '0 9 * * 1-5', enabled: true };
  const schedule = { slot: 'routines/schedule', rev: 2, body: JSON.stringify({ routines: [{ ...job, enabled: false }] }) };
  const notices = [];
  app.routines = [job];
  let launched = false;
  const actions = createActions(app, {
    client: {
      async getStatus() {
        return app.status;
      },
      async getContext() {
        return schedule;
      },
      async listContexts() {
        return { contexts: [schedule, { slot: 'chat/session', body: '{}' }, { slot: 'work', title: 'Project' }] };
      },
      async listSecrets() {
        return { secrets: [] };
      },
      async listHandoffs() {
        return { handoffs: [] };
      },
      primaryOctraWalletMeta() {
        return app.wallets[0];
      }
    },
    launch: async () => {
      launched = true;
      return { code: 0 };
    },
    draw() {},
    busy() {},
    open() {},
    feed() {},
    notify(msg) {
      notices.push(msg);
    }
  });
  await actions.submit('/cron run summary');
  assert.equal(launched, false);
  assert.match(notices.at(-1), /paused/);
  await actions.refresh(false, false);
  assert.equal(app.routines[0].enabled, false);
  assert.deepEqual(
    app.memory.map(o => o.slot),
    ['work']
  );
});

test('run receipts preserve unrelated updates and skip an edited task', async () => {
  const { recordRoutineResult, saveRoutines } = await import('../lib/routines.js');
  const job = { id: 'review', name: 'Review', agent: 'codex', task: 'test roles', schedule: '0 9 * * *' };
  let latest = [
    { ...job, enabled: false },
    { ...job, id: 'other' }
  ];
  const writes = [];
  const client = {
    async getContext() {
      return { rev: 7, body: JSON.stringify({ routines: latest }) };
    },
    async putContext(o) {
      writes.push(o);
      return { ok: true };
    }
  };
  const next = await recordRoutineResult(client, job, 'error', 'owner');
  assert.equal(writes[0].expectedRev, 7);
  assert.equal(next[0].enabled, false);
  assert.equal(next[0].last_status, 'error');
  assert.equal(next[1].id, 'other');
  latest = [{ ...job, task: 'new work' }];
  await assert.rejects(recordRoutineResult(client, job, 'ok', 'owner'), /changed/);
  assert.equal(writes.length, 1);
  client.putContext = async () => ({ ok: false });
  await assert.rejects(saveRoutines(client, latest, 7), /did not confirm/);
});

test('rendered interface chrome, help and privacy briefing stay lowercase except for acronyms', () => {
  const acronyms = new Set([
    'OCT',
    'ETH',
    'SOL',
    'BTC',
    'RPC',
    'MCP',
    'CLI',
    'SDK',
    'TUI',
    'API',
    'URL',
    'URLs',
    'ID',
    'IDs',
    'JSON',
    'UTF',
    'SHA',
    'SHAs',
    'AES',
    'GCM',
    'HMAC',
    'HKDF',
    'CAS',
    'PVAC',
    'HFHE',
    'WASM',
    'RAM',
    'VPS',
    'SSH',
    'OS',
    'UI',
    'TTY',
    'ASCII',
    'ANSI',
    'SGR',
    'MIT',
    'YAML',
    'OU',
    'KB',
    'MB',
    'MiB',
    'KiB',
    'V2',
    'E2E3',
    'PW1',
    'W1',
    'ECDH',
    'AAD',
    'KV',
    'UTC',
    'ISO',
    'HTTP',
    'HTTPS',
    'IP',
    'DNS',
    'TLS',
    'LLM',
    'MLX',
    'LM',
    'ERC',
    'SPL',
    'EVM',
    'ENS',
    'SNS',
    'YES',
    'NO',
    'OK',
    'AGY',
    'N',
    '1M',
    'OCTRA_PVAC_URL',
    'OCTRA_CIRCLE',
    'OCTRA_SOCK',
    'OCTRA_HOME',
    'HOME',
    'PATH',
    'TERM',
    'NAME'
  ]);
  const stray = text => {
    const stripped = plain(text)
      .replace(/`[^`]+`/g, '')
      .replace(/\boct[0-9A-Za-z…]{5,}/g, '')
      .replace(/\b0x[0-9a-fA-F]+\b/g, '')
      .replace(/\bSo1ana[0-9A-Za-z…]+\b/g, '')
      .replace(/\b445yTAAk[0-9A-Za-z…]+\b/g, '')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/\boctra_[a-zA-Z0-9_]+\b/g, '')
      .replace(/[A-Za-z0-9]+…[A-Za-z0-9]+/g, '');
    const hits = stripped.match(/\b[A-Za-z]*[A-Z][a-z][A-Za-z]*\b/g) || [];
    return [...new Set(hits.filter(w => !acronyms.has(w)))];
  };
  const t = theme({ NO_COLOR: '1' }, true, true);
  const app = demoWorkspace('0.6.4');
  app.feed = exampleChat();
  for (const tab of sections) {
    app.tab = tab;
    assert.deepEqual(stray(frame(app, t, 155, 38).join('\n')), [], tab + ' wide');
    assert.deepEqual(stray(frame(app, t, 79, 24).join('\n')), [], tab + ' compact');
  }
  app.tab = 'home';
  app.showOverview = false;
  assert.deepEqual(stray(frame(app, t, 120, 30).join('\n')), [], 'expanded chat');
  app.showOverview = true;
  app.feed = [];
  assert.deepEqual(stray(frame(app, t, 155, 38).join('\n')), [], 'empty desktop');
  assert.deepEqual(
    stray(portalFrame({ mode: 'setup', choice: 0, version: '0.6.4', network: 'devnet', field: field() }, t, 100, 30).join('\n')),
    [],
    'setup portal'
  );
  assert.deepEqual(
    stray(
      portalFrame(
        {
          mode: 'unlock',
          version: '0.6.4',
          network: 'mainnet',
          workspace: 'personal',
          circleId: 'oct2jeRiBV8mwNDPPUnfZCL9ZfQUVUFaJPQax9crboLYN3H',
          field: field()
        },
        t,
        100,
        30
      ).join('\n')
    ),
    [],
    'unlock portal'
  );
  const cp = chatPreview(app);
  assert.deepEqual(stray([cp.title, cp.description, ...cp.fields.flat()].join(' ')), [], 'chat preview');
  for (const args of [['help'], ['help', 'all'], ['privacy'], ['docs']]) {
    const res = spawnSync(process.execPath, [cli, ...args], {
      env: { HOME: home, OCTRA_HOME: home, TERM: 'dumb', PATH: '' },
      encoding: 'utf8',
      timeout: 5000
    });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(stray(res.stdout), [], args.join(' '));
  }
});

test('home desktop fills full terminal consistently with other tabs and wallets fields stay aligned inline', () => {
  const t = theme({ TERM: 'xterm-256color', COLORTERM: 'truecolor' }, true, true);
  const app = demoWorkspace('0.6.4');
  app.feed = exampleChat();
  for (const [w, h] of [
    [155, 38],
    [245, 70]
  ]) {
    app.tab = 'home';
    app.showOverview = true;
    const homeRows = frame(app, t, w, h).map(plain);
    app.tab = 'wallets';
    const walletRows = frame(app, t, w, h).map(plain);
    const homeTopY = homeRows.findIndex(r => r.includes('octra cli'));
    const walletTopY = walletRows.findIndex(r => r.includes('octra cli'));
    assert.equal(homeTopY, walletTopY, 'top bar row matches at ' + w + 'x' + h);
    assert.equal(
      homeRows[homeTopY].indexOf('○ octra cli'),
      walletRows[walletTopY].indexOf('○ octra cli'),
      'left margin matches at ' + w + 'x' + h
    );
    const homeFooterY = homeRows.findLastIndex(r => r.trim().length > 0);
    const walletFooterY = walletRows.findLastIndex(r => r.trim().length > 0);
    assert.equal(homeFooterY, walletFooterY, 'footer row matches at ' + w + 'x' + h);
    const pubRow = walletRows.find(r => r.includes('public balance'));
    assert.ok(pubRow && /public balance\s+38\.24 OCT/.test(pubRow), 'public balance inline at ' + w + 'x' + h);
    const encRow = walletRows.find(r => r.includes('encrypted') && r.includes('0 OCT'));
    assert.ok(encRow, 'encrypted balance inline at ' + w + 'x' + h);
    assert.equal(
      pubRow.lastIndexOf('38.24 OCT'),
      encRow.lastIndexOf('0 OCT'),
      'wallet values align on same column at ' + w + 'x' + h
    );
  }
});

test('v0.6.8 mouse scrolling defaults on, ctrl+t hint flips, and /copy copies replies or full chat', async () => {
  const { copyTextToClipboard } = await import('../lib/recovery.js');
  assert.equal(copyTextToClipboard('').ok, false);
  assert.equal(copyTextToClipboard('x'.repeat(300 * 1024), { maxBytes: 1024 }).ok, false);

  const app = demoWorkspace();
  app.mouse = true;
  const t = theme({ NO_COLOR: '1' }, true, true);
  const homeFooter =
    frame(app, t, 140, 30)
      .map(plain)
      .findLast(r => r.trim().length > 0) || '';
  assert.match(homeFooter, /ctrl\+t select text/);

  const copied = [];
  const notices = [];
  app.feed = [
    { kind: 'you / codex', text: 'check balances' },
    { kind: 'codex', text: 'line one\nline two' },
    { kind: 'you / codex', text: 'thanks' }
  ];
  const actions = createActions(app, {
    client: {},
    feed() {},
    open() {},
    draw() {},
    notify(msg) {
      notices.push(msg);
    },
    copyText(val) {
      copied.push(val);
      return { ok: true, method: 'mock' };
    }
  });
  await actions.submit('/copy');
  assert.equal(copied.at(-1), 'line one\nline two');
  assert.match(notices.at(-1), /copied last reply/);

  await actions.submit('/copy all');
  assert.match(copied.at(-1), /you \/ codex: check balances/);
  assert.match(copied.at(-1), /codex: line one\nline two/);
  assert.match(notices.at(-1), /copied 3 chat messages/);

  app.feed = [
    { kind: 'you / codex', text: 'only user prompt' },
    { kind: 'error', text: 'rpc error' }
  ];
  await actions.submit('/copy');
  assert.match(notices.at(-1), /no reply to copy/i);
  assert.equal(copied.length, 2);
});

test('v0.6.8 in-TUI /upgrade checks WASM version, upgrades in place, and migrates locked legacy wallets without exposing keys', async () => {
  const { generateWallet, createVaultV2 } = await import('../lib/crypto.js');
  const { saveLocalConfig } = await import('../lib/session.js');
  const ownerWallet = generateWallet();
  const otherWallet = generateWallet();
  const circleId = generateWallet().address;
  const legacyKey = '0x' + '11'.repeat(32);
  let curVersion = 'octracloud-wasm/1.2';
  let upgradedCalls = 0;
  let migratedPayload = null;
  let lockedItems = [
    { sid: 1, rev: 1, sec_tag: 'tag1', locked: true, name: '#1', kind: 'wallet', policy: 'locked', has_signer: false }
  ];

  const app = createWorkspace({
    network: 'mainnet',
    workspace: 'alex',
    circleId,
    privacyClass: 'public',
    primary: { name: 'octra', chain: 'octra', address: ownerWallet.address, is_primary: true, has_signer: true }
  });
  app.status = {
    circle_id: circleId,
    address: ownerWallet.address,
    balance: '9.5',
    encrypted_status: 'zero',
    meta: { owner: ownerWallet.address, version: curVersion, key_epoch: 1 }
  };
  app.wallets = [
    { name: 'octra', chain: 'octra', address: ownerWallet.address, is_primary: true, has_signer: true },
    ...lockedItems
  ];
  const t = theme({ NO_COLOR: '1' }, true, true);

  app.tab = 'home';
  const homeV12 = plain(frame(app, t, 140, 32).join('\n'));
  assert.match(homeV12, /circle update ready · run \/upgrade/);

  app.tab = 'wallets';
  app.cursor.wallets = 1;
  const lockedV12 = plain(frame(app, t, 120, 30).join('\n'));
  assert.match(lockedV12, /locked \/ unverified/);
  assert.match(lockedV12, /upgrade your circle with[\s\S]*\/upgrade/);

  const confirmCalls = [];
  const infoCalls = [];
  const feedItems = [];
  const notices = [];
  let pickReply = 'migrate';
  let askReply = '';

  const mockClient = {
    circleId,
    network: 'mainnet',
    rpcUrl: 'https://octra.network/rpc',
    handle: 'owner',
    signer: { address: ownerWallet.address },
    rpc: {
      async resolveFee(_op, fb) {
        return String(fb);
      }
    },
    primaryOctraWalletMeta() {
      return { name: 'octra', chain: 'octra', address: ownerWallet.address, is_primary: true, has_signer: true };
    },
    async getStatus() {
      return {
        circle_id: circleId,
        address: ownerWallet.address,
        balance: '9.0',
        encrypted_status: 'zero',
        meta: { owner: ownerWallet.address, version: curVersion, key_epoch: 1 }
      };
    },
    async listContexts() {
      return { contexts: [] };
    },
    async listHandoffs() {
      return { handoffs: [] };
    },
    async listSecrets() {
      return { secrets: lockedItems };
    },
    async upgradeProgram() {
      upgradedCalls++;
      curVersion = 'octracloud-wasm/1.3';
      return { ok: true, tx_hash: 'tx-up-13', epoch: 100 };
    },
    async recoverLegacySecret(sid) {
      assert.equal(sid, 1);
      return {
        sid: 1,
        rev: 1,
        name: 'base-wallet',
        kind: 'wallet',
        policy: 'owner-only',
        author: ownerWallet.address,
        last_editor: ownerWallet.address,
        chain: 'base',
        address: '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A',
        rpc_url: '',
        has_signer: true,
        value: legacyKey,
        env: null,
        description: 'legacy base',
        tags: [],
        extra: null
      };
    },
    async putSecret(payload) {
      migratedPayload = payload;
      lockedItems = [
        {
          sid: 1,
          rev: 2,
          name: payload.name,
          kind: 'wallet',
          policy: payload.policy,
          chain: payload.chain,
          address: payload.address,
          has_signer: true
        }
      ];
      return { ok: true, sid: 1, rev: 2 };
    }
  };

  const keychainCalls = [];
  const actions = createActions(app, {
    client: mockClient,
    draw() {},
    busy() {},
    open(tab, id) {
      app.tab = tab;
      if (id)
        app.cursor[tab] = Math.max(
          0,
          app[tab].findIndex(x => x.name === id)
        );
    },
    feed(kind, text) {
      feedItems.push({ kind, text });
    },
    notify(msg) {
      notices.push(msg);
    },
    async pick(_title, items) {
      return items.find(i => i.value === pickReply)?.value || items[0]?.value;
    },
    async ask() {
      return askReply;
    },
    async confirm(title, rows) {
      confirmCalls.push({ title, rows });
      return true;
    },
    async info(title, body, rows) {
      infoCalls.push({ title, body, rows });
    },
    saveKeychain(args) {
      keychainCalls.push(args);
      return { ok: true, service: 'octra-cli', account: `${args.network}:${args.circleId}`, label: args.label };
    }
  });

  await actions.submit('/upgrade');
  assert.equal(upgradedCalls, 1);
  assert.equal(curVersion, 'octracloud-wasm/1.3');
  assert.match(confirmCalls.at(-1).title, /upgrade circle program/);
  assert.match(infoCalls.at(-1).body, /press enter on any locked legacy record/i);

  await actions.submit('/upgrade');
  assert.equal(upgradedCalls, 1);
  assert.match(infoCalls.at(-1).title, /up to date/);

  curVersion = 'octracloud-wasm/1.4';
  await actions.submit('/upgrade');
  assert.equal(upgradedCalls, 1);
  assert.match(infoCalls.at(-1).title, /up to date/);
  assert.match(infoCalls.at(-1).body, /octracloud-wasm\/1\.4/);

  curVersion = '';
  await actions.submit('/upgrade');
  assert.equal(upgradedCalls, 1);
  assert.match(infoCalls.at(-1).title, /version unknown/);

  curVersion = 'octracloud-wasm/1.2';
  const unconfirmedClient = {
    ...mockClient,
    async upgradeProgram() {
      return { ok: true, tx_hash: 'tx-pending-13', epoch: 101 };
    }
  };
  const pendingInfos = [];
  const pendingActions = createActions(app, {
    client: unconfirmedClient,
    draw() {},
    busy() {},
    open() {},
    feed() {},
    notify() {},
    async confirm() {
      return true;
    },
    async info(title, body, rows) {
      pendingInfos.push({ title, body, rows });
    }
  });
  await pendingActions.submit('/upgrade');
  assert.match(pendingInfos.at(-1).title, /pending verification/i);
  assert.match(JSON.stringify(pendingInfos.at(-1).rows), /tx-pending-13/);
  curVersion = 'octracloud-wasm/1.3';
  app.status.meta.version = curVersion;

  app.tab = 'wallets';
  app.cursor.wallets = 1;
  pickReply = 'migrate';
  await actions.activate();
  assert.ok(migratedPayload);
  assert.equal(migratedPayload.name, 'base-wallet');
  assert.equal(migratedPayload.policy, 'owner-only');
  assert.equal(migratedPayload.expectedRev, 1);
  assert.equal(migratedPayload.value, legacyKey);
  assert.equal(JSON.stringify(confirmCalls).includes(legacyKey), false);
  assert.equal(JSON.stringify(feedItems).includes(legacyKey), false);
  assert.equal(
    app.wallets.some(w => w.locked),
    false
  );
  assert.match(notices.at(-1), /migrated base-wallet to owner vault/);

  const nonOwnerClient = { ...mockClient, signer: { address: otherWallet.address } };
  const nonOwnerActions = createActions(app, {
    client: nonOwnerClient,
    draw() {},
    busy() {},
    open() {},
    feed() {},
    notify() {},
    async pick() {
      return 'migrate';
    },
    async confirm() {
      return true;
    },
    async info() {}
  });
  await assert.rejects(() => nonOwnerActions.submit('/upgrade'), /only the circle owner/i);

  if (process.platform === 'darwin') {
    const pw = 'correct-horse-battery-staple';
    saveLocalConfig({ network: 'mainnet', circle_id: circleId, owner: ownerWallet.address });
    pickReply = 'keychain';
    askReply = pw;
    await assert.rejects(() => actions.submit('/recovery'), /could not verify password/i);
    assert.equal(keychainCalls.length, 0);

    const vaultV2 = createVaultV2(ownerWallet, pw);
    saveLocalConfig({ network: 'mainnet', circle_id: circleId, vault_v2: vaultV2, owner: ownerWallet.address });
    askReply = 'wrong-password-12345';
    await assert.rejects(() => actions.submit('/recovery'), /did not unlock/i);
    assert.equal(keychainCalls.length, 0);
    askReply = pw;
    await actions.submit('/recovery');
    assert.equal(keychainCalls.length, 1);
    assert.equal(keychainCalls[0].circleId, circleId);
    assert.equal(keychainCalls[0].password, pw);
  }
});

test('portal layout avoids collisions/clipping, keeps inputs in full-screen portal, newlines numbered lists, and uses zero semicolons', async () => {
  const { portalSelectFrame, portalInputFrame } = await import('../lib/portal.js');
  const t = theme({ NO_COLOR: '1' }, true, true);

  for (const [w, h] of [
    [80, 24],
    [100, 30],
    [140, 36]
  ]) {
    const welcome = portalFrame({ mode: 'setup', version: '0.7.0', choice: 0 }, t, w, h).map(plain);
    const joined = welcome.join('\n');
    assert.equal(joined.includes(';'), false, 'no semicolons in welcome at ' + w + 'x' + h);
    assert.match(
      joined,
      /create local workspace\s{3,}free, instant, encrypted on this device/,
      'gap between label and detail at ' + w + 'x' + h
    );
    assert.match(joined, /restore or join\s{3,}encrypted backup file or circle password/, 'unclipped detail at ' + w + 'x' + h);
    for (const row of welcome) assert.ok(width(row) <= w, 'welcome width within ' + w);
  }

  const fundScreen = portalSelectFrame(
    {
      title: 'fund your octra wallet',
      subtitle: 'send at least 2 OCT (5 OCT recommended) or bridge wOCT from ethereum.',
      body: ['deployment starts only after OCT arrives and you review fees and confirm.'],
      fields: [
        ['network', 'octra mainnet (real OCT)'],
        ['octra address', 'oct857CQvk6kEvXugkxrhG6cDWjA7rvRr9M9trtQypBjrXF'],
        ['minimum', '2 OCT (5 OCT recommended)'],
        ['bridge app', 'https://bridge.octra.org/'],
        ['sending guide', 'https://docs.octra.org/user-docs/sending-transactions/']
      ],
      choices: [
        { value: 'wait', label: 'wait for OCT arrival', hint: 'poll balance every 3s until funded' },
        { value: 'bridge', label: 'bridge wOCT from ethereum', hint: 'bridge steps and optional ETH check' },
        { value: 'copy', label: 'copy octra address', hint: 'single field to system clipboard' },
        { value: 'pause', label: 'pause setup', hint: 'wallet stays saved locally, resume anytime' }
      ],
      index: 0,
      version: '0.7.0',
      network: 'mainnet'
    },
    t,
    120,
    32
  ).map(plain);
  const fundText = fundScreen.join('\n');
  assert.equal(fundText.includes(';'), false);
  assert.match(fundText, /minimum\s{3,}2 OCT \(5 OCT recommended\)/);
  assert.match(fundText, /bridge wOCT from ethereum\s{3,}bridge steps and optional ETH check/);
  assert.match(fundText, /pause setup\s{3,}wallet stays saved locally, resume anytime/);

  const bridgeScreen = portalSelectFrame(
    {
      title: 'bridge wOCT -> OCT on mainnet',
      subtitle: 'bridge wOCT from ethereum directly to your new octra wallet address.',
      body: [
        '1. open the official bridge app with your ethereum wallet.',
        '2. enter the octra destination address below and bridge at least 5 OCT.',
        '3. return here to wait for arrival.'
      ],
      fields: [
        ['target address', 'oct857CQvk6kEvXugkxrhG6cDWjA7rvRr9M9trtQypBjrXF'],
        ['bridge app', 'https://bridge.octra.org/'],
        ['bridging docs', 'https://docs.octra.org/oct-docs/bridging/'],
        ['contracts', 'https://docs.octra.org/oct-docs/contract-addresses/']
      ],
      choices: [
        { value: 'wait', label: 'wait for OCT arrival', hint: 'poll your octra balance for bridged OCT' },
        { value: 'check_evm', label: 'check ETH / base balance', hint: 'read-only check, no private key needed' },
        { value: 'copy', label: 'copy target address', hint: 'paste as destination in bridge.octra.org' },
        { value: 'back', label: 'back to funding options', hint: 'return to previous screen' }
      ],
      index: 0,
      version: '0.7.0',
      network: 'mainnet'
    },
    t,
    120,
    32
  ).map(plain);
  const line1 = bridgeScreen.findIndex(r => r.includes('1. open the official bridge app'));
  const line2 = bridgeScreen.findIndex(r => r.includes('2. enter the octra destination address'));
  const line3 = bridgeScreen.findIndex(r => r.includes('3. return here to wait for arrival.'));
  assert.ok(line1 > 0 && line2 > line1 && line3 > line2, 'numbered steps each start on a new line');
  assert.match(bridgeScreen.join('\n'), /target address\s{3,}oct857CQvk6kEvXugkxrhG6cDWjA7rvRr9M9trtQypBjrXF/);
  assert.match(bridgeScreen.join('\n'), /check ETH \/ base balance\s{3,}read-only check, no private key needed/);

  const inputScreen = portalInputFrame(
    {
      title: 'name your workspace',
      subtitle: 'encrypted client-side inside your circle metadata.',
      fields: [['network', 'octra mainnet (real OCT)']],
      label: 'workspace name',
      defaultValue: 'my octra workspace',
      inputState: field('alex'),
      version: '0.7.0',
      network: 'mainnet'
    },
    t,
    120,
    32
  ).map(plain);
  const inputText = inputScreen.join('\n');
  assert.match(inputText, /octra cli/);
  assert.match(inputText, /name your workspace/);
  assert.match(inputText, /workspace name\s+▸\s+alex/);
  assert.match(inputText, /enter continue/);
  assert.equal(inputText.includes(';'), false);
});

test('one alternate screen spans setup, password entry, progress and workspace', async () => {
  const { EventEmitter } = await import('node:events');
  const { enterScreen, holdScreen, screenActive, screenPainter } = await import('../lib/terminal.js');
  const signals = ['exit', 'SIGINT', 'SIGHUP', 'SIGTERM'];
  const listeners = () => signals.map(sig => process.listenerCount(sig));
  for (const wasRaw of [false, true]) {
    const before = listeners();
    let data = '';
    const stdin = Object.assign(new EventEmitter(), {
      isRaw: wasRaw,
      setRawMode(v) {
        this.isRaw = v;
      },
      pause() {},
      resume() {}
    });
    const stdout = {
      write(chunk) {
        data += chunk;
      }
    };
    const release = holdScreen({ stdin, stdout });
    try {
      const paint = screenPainter(stdout, theme(modes[0], true, true));
      for (const text of ['welcome', 'choose network', 'working', 'desktop']) {
        const leave = enterScreen(() => {}, { stdin, stdout, mouse: text === 'desktop' });
        paint([text], 79, 24);
        leave();
        leave();
        assert.equal(stdin.listenerCount('data'), 0);
        assert.ok(screenActive(stdout) && stdin.isRaw);
        assert.equal(screenPainter(stdout), paint);
        assert.ok(!data.includes('\x1b[?1049l'));
      }
      assert.equal((data.match(/\x1b\[2J/g) || []).length, 1);
    } finally {
      release();
      release();
    }
    assert.equal((data.match(/\x1b\[\?1049h/g) || []).length, 1);
    assert.equal((data.match(/\x1b\[\?1049l/g) || []).length, 1);
    assert.ok(data.endsWith('\x1b[?25h\x1b[?1049l'));
    assert.doesNotMatch(data, /[\n\r]/);
    assert.equal(stdin.isRaw, wasRaw);
    assert.equal(screenActive(stdout), false);
    assert.deepEqual(listeners(), before);
  }
});

test('setup and workspace use the full terminal grid for navigation, inputs and selections', async () => {
  const { portalInputFrame, portalSelectFrame, portalWaitFrame } = await import('../lib/portal.js');
  const { geometry } = await import('../lib/screen-layout.js');
  const app = demoWorkspace('test');
  const fields = [
    ['circle ID', 'oct' + 'K'.repeat(44)],
    ['session', 'this device']
  ];
  const choices = [
    { value: 'back', label: 'back' },
    { value: 'go', label: 'save', review: true }
  ];
  for (const env of [modes[0], modes[3], modes[8]]) {
    const t = theme(env, true, true);
    for (const [w, h] of sizes.filter(([w, h]) => w >= 20 && h >= 7)) {
      const { rim, inner, margin, edge, inset } = geometry(w, h);
      const state = { title: 'test', fields, version: 'test', network: 'devnet' };
      const draws = [
        portalFrame({ ...state, mode: 'setup', choice: 1 }, t, w, h),
        portalFrame({ ...state, mode: 'unlock', field: field('') }, t, w, h),
        portalInputFrame({ ...state, label: 'name' }, t, w, h),
        portalSelectFrame({ ...state, choices, index: 1 }, t, w, h),
        portalWaitFrame({ ...state, status: 'checking 1 / 3' }, t, w, h)
      ];
      for (const type of ['pick', 'find', 'confirm', 'info', 'input']) {
        app.dialog = {
          ...state,
          type,
          index: 0,
          options: choices,
          field: ['input', 'find'].includes(type) ? field('abc') : null
        };
        draws.push(frame(app, t, w, h));
        assert.deepEqual(app.targets, []);
      }
      for (const lines of draws) {
        assert.equal(lines.length, h);
        assert.ok(lines.every(l => width(l) <= w && !/[\r\n]/.test(l)));
        if (h >= 12) {
          const rail = ' '.repeat(margin) + t.lineChar.repeat(inner);
          assert.equal(plain(lines[rim + 1]), rail);
          assert.equal(plain(lines[h - rim - 2]), rail);
          if (lines !== draws[0] && lines !== draws[1]) {
            const title = plain(lines[edge + inset]);
            assert.equal(title.length - title.trimStart().length, margin);
          }
          if (lines === draws[0] || lines === draws[3] || lines === draws[5]) {
            assert.ok(lines.slice(edge, -edge).some(row => plain(row).includes(t.arrow) && width(row) === w - margin));
          }
        }
      }
    }
  }
});

test('paging keeps the final funding fields readable on short displays', async () => {
  const { portalSelectFrame, portalInputFrame } = await import('../lib/portal.js');
  const t = theme(modes[0], true, true);
  for (const [w, h] of [
    [20, 7],
    [26, 10],
    [39, 12],
    [79, 24]
  ]) {
    for (const draw of [portalSelectFrame, portalInputFrame]) {
      const state = {
        title: 'review',
        review: true,
        index: 1,
        inputState: field('YES'),
        label: 'type YES',
        choices: [{ label: 'pause' }, { label: 'confirm', review: true }],
        body: Array.from({ length: 32 }, (_, i) => 'item-' + (100 + i)),
        fields: [
          ['network', 'devnet'],
          ['estimated fee', '0.3 OCT'],
          ['remaining', 'final marker']
        ]
      };
      const metrics = {};
      let seen = '';
      for (;;) {
        const rows = draw(state, t, w, h, metrics);
        const text = rows.map(plain).join('\n');
        seen += '\n' + text;
        assert.ok(metrics.pageSize >= 1 && metrics.pageStep >= 1 && metrics.pageStep <= metrics.pageSize);
        if (draw === portalInputFrame) assert.ok(text.includes(CURSOR) && text.includes('YES'));
        else assert.match(text, /confirm/);
        if (metrics.lastPage === metrics.scroll) break;
        assert.match(text, /enter/);
        state.scroll = metrics.scroll + metrics.pageStep;
      }
      for (const line of [...state.body, '0.3 OCT', 'final marker']) assert.ok(seen.includes(line), line);
    }
  }
});

test('menu focus moves without shifting neighboring rows or losing long labels', async () => {
  const { portalSelectFrame } = await import('../lib/portal.js');
  const t = theme(modes[0], true, true);
  const choices = [
    { label: 'first', hint: 'no changes' },
    { label: 'second', hint: 'review what your agent will receive before sending a message' },
    { label: 'third', note: 'more information '.repeat(8) + 'end' }
  ];
  for (const [w, h] of [
    [31, 12],
    [39, 14],
    [79, 24],
    [133, 36]
  ]) {
    let firstRow;
    for (const index of choices.keys()) {
      const rows = portalSelectFrame({ title: 'review setup', choices, index }, t, w, h).map(plain);
      const top = rows.findIndex(l => l.includes('1  first'));
      assert.ok(top > 0);
      firstRow ??= top;
      assert.equal(top, firstRow);
      const stride = h >= 24 ? 2 : 1;
      assert.ok(rows[top + index * stride].includes(t.arrow));
      if (stride === 2) assert.equal(rows[top + 1].trim(), '');
    }
  }
});

test('the waiting indicator appears once and password fields stay masked through resizes', async () => {
  const { portalInputFrame, portalWaitFrame } = await import('../lib/portal.js');
  const t = theme(modes[0], true, true);
  for (const [w, h] of sizes.filter(([w, h]) => w >= 20 && h >= 7)) {
    const stats = {};
    const waiting = { title: 'checking balance', status: '1.25 / 2 OCT · checking every 3s', spin: 0 };
    portalWaitFrame(waiting, t, w, h, stats);
    const text = portalWaitFrame({ ...waiting, scroll: stats.lastPage }, t, w, h)
      .map(plain)
      .join('\n');
    assert.equal(text.split('◐').length - 1, 1);
    const draw = value =>
      portalInputFrame(
        { title: 'unlock', mask: true, label: 'workspace password', inputState: field(value), body: ['check your details'] },
        t,
        w,
        h
      ).map(plain);
    const shown = draw('sample-secret-phrase'.repeat(7));
    assert.doesNotMatch(shown.join('\n'), /sample|phrase|secret/);
    assert.equal(
      shown.findIndex(s => s.includes(CURSOR)),
      draw('').findIndex(s => s.includes(CURSOR))
    );
  }
});

test('compact lists retain useful values and clearly label pending approvals', () => {
  const app = demoWorkspace('test');
  app.feed = exampleChat();
  const t = theme(modes[0], true, true);
  app.tab = 'wallets';
  const wallet = frame(app, t, 39, 12).map(plain).join('\n');
  assert.match(wallet, /public balance +38\.24 OCT/);
  app.tab = 'secrets';
  assert.match(frame(app, t, 39, 12).map(plain).join('\n'), /access +env-only/);
  app.tab = 'home';
  const tiny = frame(app, t, 20, 7).map(plain).join('\n');
  assert.match(tiny, /review #8\s+send 2\.5 OCT/);
});

test('word wrapping preserves intentional breaks and never adds whitespace-only lines', () => {
  for (let w = 2; w < 60; w++) {
    const token = 'x'.repeat(w);
    assert.deepEqual(wrap(token + '    ' + token, w), [token, token]);
    assert.deepEqual(wrap(token + '\n\n' + token, w), [token, '', token]);
    const exact = token + '  ' + '漢'.repeat(40) + ' café';
    assert.equal(wrap(exact, w, true).join(''), exact);
  }
});

test('short approval forms use one separator and one cancel hint', async () => {
  const { portalInputFrame } = await import('../lib/portal.js');
  for (const mode of [{ TERM: 'xterm-256color' }, { OCTRA_ASCII: '1', NO_COLOR: '1' }]) {
    const t = theme(mode, true, true);
    for (const h of [10, 12, 14, 18, 24, 32]) {
      const opts = {
        title: 'review signature',
        subtitle: 'type YES to sign or leave blank to cancel.',
        label: 'type YES',
        review: true,
        optional: true,
        details: () => Array(35).fill('details')
      };
      const empty = portalInputFrame(opts, t, 79, h).map(line => plain(line).trim());
      const filled = portalInputFrame({ ...opts, inputState: field('YES') }, t, 79, h).map(line => plain(line).trim());
      assert.ok(empty.some(line => line.includes('enter/esc cancel')));
      assert.ok(filled.some(line => line.includes('enter read more')));
      for (const frame of [empty, filled]) {
        assert.doesNotMatch(frame.join('\n'), /(?:─{8,}|-{8,})\n(?:─{8,}|-{8,})/);
      }
    }
  }
});

test('the command guide keeps all 13 topics in place at 80 x 24', async () => {
  const { portalSelectFrame } = await import('../lib/portal.js');
  const t = theme({ NO_COLOR: '1' }, true, true);
  const choices = Array.from({ length: 13 }, (_, i) => ({ label: 'topic ' + i, value: i, hint: 'commands in this section' }));
  let first;
  for (let index = 0; index < choices.length; index++) {
    const rows = portalSelectFrame(
      { title: 'command guide', subtitle: 'choose a topic or run octra help <topic> from the shell.', choices, index },
      t,
      79,
      24
    ).map(plain);
    const positions = choices.map((_, i) => rows.findIndex(row => row.includes('topic ' + i + ' ')));
    assert.ok(positions.every(n => n >= 0));
    assert.deepEqual(positions, (first ||= positions));
    assert.ok(rows[positions[index]].includes(t.arrow));
  }
});

test('compact funding and recovery menus preserve context above their selection', async () => {
  const { portalSelectFrame } = await import('../lib/portal.js');
  const t = theme({ NO_COLOR: '1' }, true, true);
  const choices = ['watch for OCT', 'bridge wOCT', 'ask an agent', 'copy address', 'pause setup'].map(label => ({ label }));
  for (const [index, choice] of choices.entries()) {
    const metrics = {};
    const state = {
      title: 'setup · step 5 of 6 · fund your octra wallet',
      network: 'mainnet',
      subtitle: '2 OCT minimum · 5 OCT recommended',
      body: ['review the fee before deployment.'],
      fields: [['octra address', 'oct' + 'A'.repeat(44)]],
      choices,
      index
    };
    const lines = portalSelectFrame(state, t, 39, 12, metrics).map(plain);
    assert.ok(metrics.pageSize >= 3);
    assert.ok(lines.some(line => line.includes('2 OCT minimum') && line.includes('5 OCT recommended')));
    assert.ok(lines.some(line => line.includes(choice.label) && line.includes(t.arrow)));
  }
});

test('a long single-line draft marks both hidden ends without losing cursor context', () => {
  for (const mode of [{ NO_COLOR: '1' }, { OCTRA_ASCII: '1' }, { TERM: 'xterm-256color', COLORTERM: 'truecolor' }]) {
    const t = theme(mode, true, true);
    const input = field('1234567890'.repeat(8));
    const narrow = () => plain(inputLine(t, input, 21));
    assert.ok(narrow().startsWith(t.more));
    input.pos = 20;
    assert.ok(narrow().startsWith(t.more) && narrow().endsWith(t.more));
    assert.ok(narrow().includes('90' + CURSOR + '12'));
    input.pos = 0;
    assert.ok(narrow().startsWith(CURSOR) && narrow().endsWith(t.more));
    input.text = 'word🍵编辑'.repeat(6);
    for (let w = 4; w <= 40; w++) {
      const encoded = inputLine(t, input, w, '', true);
      assert.ok(width(encoded) <= w);
      assert.doesNotMatch(plain(encoded), /word|编辑|🍵/);
    }
  }
});

test('errors stay out of shared chat without being counted as private messages', async () => {
  const { chatExcerpt } = await import('../lib/chat.js');
  const app = demoWorkspace('0.7.1');
  app.feed = [
    { kind: 'claude', text: 'draft ready' },
    { kind: 'error', text: 'retry' }
  ];
  assert.equal(chatExcerpt(app.feed).skippedLocal, 0);
  assert.doesNotMatch(chatPreview(app).description, /skipping/);
  const draw = () => frame(app, theme({ NO_COLOR: '1' }, true, true), 153, 41).join('\n');
  assert.doesNotMatch(draw(), /local skipped/);
  app.feed.push({ kind: 'local', text: 'only here' });
  assert.equal(chatExcerpt(app.feed).skippedLocal, 1);
  assert.match(chatPreview(app).description, /skipping 1 local message\./);
  assert.match(draw(), /1 local skipped/);
  const local = chatExcerpt(app.feed, { includeLocal: true });
  assert.equal(local.skippedLocal, 0);
  assert.deepEqual(
    local.items.map(o => o.text),
    ['draft ready', 'only here']
  );
});

test('loading empty sections do not advertise creation until the read completes', () => {
  const app = demoWorkspace('0.7.1');
  const t = theme({ NO_COLOR: '1' }, true, true);
  for (const tab of ['handoffs', 'wallets', 'memory', 'secrets']) {
    app.tab = tab;
    app[tab] = [];
    const footer = () => frame(app, t, 99, 26).map(plain).filter(Boolean).at(-1);
    app.loading = true;
    assert.doesNotMatch(footer(), /enter +(new|add)|n +(new|add)/);
    app.loading = false;
    assert.match(footer(), /enter +(new|add)/);
  }
});

test('wide and portrait displays keep menus on the workspace grid and add space between choices', async () => {
  const { portalSelectFrame, portalInputFrame, portalWaitFrame } = await import('../lib/portal.js');
  const { geometry } = await import('../lib/screen-layout.js');
  const choices = [{ label: 'devnet' }, { label: 'mainnet' }, { label: 'privacy' }];
  const t = theme(modes[0], true, true);
  const app = demoWorkspace('test');
  for (const [w, h] of [
    [39, 44],
    [79, 24],
    [245, 70],
    [319, 12],
    [511, 120]
  ]) {
    const { edge, margin } = geometry(w, h);
    const state = { title: 'choose network', choices, index: 0 };
    const menu = portalSelectFrame(state, t, w, h).map(plain);
    const first = menu.findIndex(l => l.includes('devnet'));
    assert.ok(first >= edge);
    assert.equal(menu[first].indexOf(t.arrow), margin);
    assert.equal(width(menu[first]), w - margin);
    assert.equal(menu[first + 1].trim(), '');
    assert.ok(menu[first + 2].includes('mainnet'));
    const active = portalSelectFrame({ ...state, index: 1 }, t, w, h).map(plain);
    assert.equal(active[first + 2].indexOf(t.arrow), margin);
    app.dialog = { type: 'pick', index: 0, title: 'choose network', options: choices };
    const rows = frame(app, t, w, h).map(plain);
    assert.equal(rows[first].indexOf(t.arrow), margin);
    assert.equal(width(rows[first]), w - margin);
    assert.equal(rows[first + 1].trim(), '');
    assert.ok(rows[first + 2].includes('mainnet'));
  }
  for (const [w, h] of [
    [11, 1],
    [16, 5],
    [19, 47],
    [245, 6]
  ]) {
    for (const rows of [
      frame(app, t, w, h),
      portalFrame({ mode: 'setup' }, t, w, h),
      portalSelectFrame({}, t, w, h),
      portalWaitFrame({}, t, w, h),
      portalInputFrame({}, t, w, h)
    ]) {
      assert.equal(rows.length, h);
      assert.match(rows[0], /resize|min/);
      assert.ok(rows.every(line => width(line) <= w));
      assert.ok(rows.slice(2).every(line => !line));
    }
  }
});

test('roomy reviews group the parties, amounts and agent without hiding a field or adding pages', async () => {
  const { prose } = await import('../lib/screen-layout.js');
  const app = demoWorkspace('test');
  const t = theme(modes[0], true, true);
  const fields = reviewFields(app.approvals[0]);
  app.dialog = {
    type: 'confirm',
    review: true,
    title: 'review transaction',
    index: 0,
    fields,
    options: [{ label: 'cancel' }, { label: 'reject' }, { label: 'sign and send' }]
  };
  const rows = frame(app, t, 79, 24).map(l => plain(l).trim());
  for (const key of ['from', 'amount', 'agent']) {
    const at = rows.findIndex(row => row.startsWith(key + ' '));
    assert.ok(at > 0);
    assert.equal(rows[at - 1], '');
  }
  for (const [, value] of fields) assert.ok(rows.join(' ').includes(value));
  assert.equal(app.dialog.maxScroll, 0);
  assert.ok(rows.some(l => l.includes('sign and send')));
  const address = 'x'.repeat(110);
  assert.deepEqual(prose(address, 199), [address]);
  const words = 'a clear paragraph with short words '.repeat(12).trim();
  const lines = prose(words, 199);
  assert.ok(lines.length > 1 && lines.every(l => width(l) <= 88));
  assert.equal(lines.join(' '), words);
});

test('short welcome and portrait confirmation spend spare rows on separated choices', () => {
  const app = demoWorkspace('test');
  for (const env of [modes[0], { NO_COLOR: '1', OCTRA_ASCII: '1' }]) {
    const t = theme(env, true, true);
    const welcome = portalFrame({ mode: 'setup', choice: 0 }, t, 39, 12).map(plain);
    const first = welcome.findIndex(line => line.includes('create local'));
    assert.ok(first > 0);
    assert.match(welcome[first + 1], /create encrypted/);
    assert.match(welcome[first + 2], /restore or join/);
    assert.match(welcome[first + 3], /explore offline/);
    const fields = reviewFields(app.approvals[0]);
    const options = [{ label: 'cancel' }, { label: 'reject', value: 'reject' }, { label: 'sign and send' }];
    let top;
    for (const index of [0, 1, 2]) {
      app.dialog = { type: 'confirm', title: 'review transaction', fields, options, index, review: true };
      const rows = frame(app, t, 39, 42).map(plain);
      const at = rows.findIndex(line => /^(?:▸ )?\[?cancel\]?$/.test(line.trim()));
      assert.ok(at > 0);
      top ??= at;
      assert.equal(at, top);
      assert.equal(rows[at + 1].trim(), '');
      assert.match(rows[at + 2], /reject/);
      assert.equal(rows[at + 3].trim(), '');
      assert.match(rows[at + 4], /sign and send/);
      const focused = rows[at + index * 2];
      if (t.depth) assert.equal(focused.indexOf(t.arrow), 2);
      else assert.equal(focused.trim(), '[' + options[index].label + ']');
      assert.equal(width(rows[at + index * 2]), 37);
      assert.equal(app.dialog.maxScroll, 0);
      for (const name of ['from', 'to', 'details', 'reason']) {
        const labelAt = rows.findIndex(row => row.trim() === name);
        assert.ok(labelAt > 0, name);
        assert.equal(rows[labelAt - 1].trim(), '', name);
      }
      assert.match(rows.at(-2), /tab/);
      const compact = frame(app, t, 39, 12).map(plain);
      const pos = compact.findIndex(line => /^(?:▸ )?\[?cancel\]?$/.test(line.trim()));
      assert.ok(pos > 0);
      assert.match(compact[pos + 1], /reject/);
      assert.match(compact[pos + 2], /sign and send/);
      assert.ok(app.dialog.maxScroll > 0);
    }
  }
});
