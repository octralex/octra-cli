import { pingSession, sessionCall } from './session.js';
import { readPackageVersion } from './fs-safe.js';
import { AuthError, ValidationError } from './errors.js';
import { matchesWorkspaceId, resolveEnvWorkspacePin } from './daemon-local.js';
const str = (description, choices) => ({ type: 'string', description, ...(choices ? { enum: choices.split(' ') } : {}) });
const [num, bool] = [description => ({ type: 'number', description }), description => ({ type: 'boolean', description })];
const arr = description => ({ type: 'array', description, items: { type: 'string' } });
const params = { type: 'array', description: 'JSON parameters' };
const [agent, name] = [str('Agent name'), str('Wallet name or sid (octra for primary)')];
const [hid, title, summary, body] = [num('Handoff ID'), str('Title'), str('Short summary'), str('Full text')];
const [refs, tags] = [arr('File paths, commits or URLs'), arr('Tags')];
const [reason, limit] = [str('Reason shown to the owner'), num('Maximum items (default 20)')];
const [to_agent, secret, root] = [str('Target agent or any'), str('Secret name'), str('64 lowercase hex characters')];
const flags = { expected_rev: num('CAS revision (0 for create-only)'), pin: bool('Pin'), archive: bool('Archive') };
const context = { slot: str('Context slot name'), title, summary, body, tags, agent, ...flags };
const route = { to_agent, from_agent: agent, ctx_slot: str('Linked slots'), priority: str('Priority', 'low normal high urgent') };
const handoff = { title, summary, body, refs, ...route, next_steps: arr('Ordered next steps') };
const [note, policy] = [{ hid, agent, body, refs }, str('Access policy', 'owner-only agent-readable')];
const vault = { name: secret, value: str('Value to encrypt'), description: str('Description'), tags, policy };
const to = str('Address, ENS, SNS, wallet, member handle or Circle ID');
const [method, data] = [str('Octra Circle method'), str('0x-prefixed EVM calldata')];
const tx = { name, agent, reason, to, amount: str('Decimal native amount'), method, params, data };
const roots = { graph_root: root, model_root: root, program_root: root, executor_root: root };
const price = { unit_price: str('Price per fuel unit'), fee_cap: str('Fee cap covering unit price times fuel limit') };
const fuel = { fuel_limit: num('Fuel (1..2000000000)'), guest_bytes: num('Guest bytes (multiple of 65536)') };
const memory = { memory_bytes: num('Host memory limit in bytes'), max_output_bytes: num('Output bytes (1..262144)') };
const circle = { circle_id: str('Root Resource Compute Circle ID'), method_name: str('Method (1..64 bytes)') };
const params_json = str('Raw JSON overriding params');
const compute = { ...circle, params, params_json, ...roots, ...price, ...fuel, ...memory, agent, reason };
const [action, page] = [str('Operation', 'search get list status'), str('Route, slug or title')];
const docs = { action, query: str('Keywords'), page, limit: num('Matches (1-12, default 6)') };
const browse = { page: num('Page number'), limit, include_archived: bool('Include archived') };
const claim = { hid, agent, lease: num('Epochs (default 300)'), note: str('Initial note') };
const close = { ...note, summary, status: str('Target state', 'done release cancelled') };
const rpc = { chain: str('Chain ID'), wallet: name, method: str('RPC method'), params };
const signing = { name, message: str('Plaintext'), agent, reason };
const proposals = { status: str('Status', 'all pending processing executed rejected failed unknown') };
const intent = { intent: str('Natural-language intent'), agent };
const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const write = { ...read, readOnlyHint: false, idempotentHint: false };
const computeDesc = 'Queue a metered Compute quote for owner approval with owner-pinned validator_set_hash.';
const computeReq = 'circle_id method_name graph_root model_root program_root executor_root';
const tools = [
  ['status', read, 'Check unlock state, Circle ID, key epoch and balance.'],
  ['list_contexts', read, 'List shared contexts.', browse],
  ['get_context', read, 'Decrypt a context.', { slot: str('Slot name or numeric cid') }, 'slot'],
  ['put_context', write, 'Encrypt and save a context using revision checks.', context, 'slot body'],
  ['list_handoffs', read, 'List shared handoffs.', { status: str('Status', 'all open claimed done cancelled'), to_agent, limit }],
  ['get_handoff', read, 'Read a handoff and checkpoints.', { hid }, 'hid'],
  ['create_handoff', write, 'Create an encrypted handoff.', handoff, 'title'],
  ['claim_handoff', write, 'Claim a handoff.', claim, 'hid'],
  ['add_handoff_note', write, 'Append an encrypted checkpoint.', note, 'hid body'],
  ['complete_handoff', write, 'Complete, cancel or release a handoff.', close, 'hid'],
  ['list_secrets', read, 'List agent-readable metadata only.', { kind: str('Kind', 'all secret env wallet ssh_key') }],
  ['get_secret', read, 'Decrypt an agent-readable secret.', { name: secret }, 'name'],
  ['set_secret', write, 'Create a new encrypted secret. Only owners can replace records.', vault, 'name value'],
  ['wallet_list', read, 'List wallets and public addresses.'],
  ['wallet_balance', read, 'Native balance on octra, octra-devnet, EVM, Solana or BTC.', { name }, 'name'],
  ['wallet_tokens', read, 'List SPL or ERC-20 balances.', { name, tokens: arr('ERC-20 addresses (required for EVM)') }, 'name'],
  ['wallet_history', read, 'List recent transactions.', { name, limit: num('Maximum transactions (1-25, default 10)') }],
  ['chain_call', read, 'Read-only EVM, Solana or Octra RPC.', rpc, 'method'],
  ['wallet_propose_tx', write, 'Queue an Octra or EVM call, transfer or Solana native transfer for approval.', tx, 'name'],
  ['wallet_propose_sign', write, 'Request owner approval to sign an off-chain message.', signing, 'name message'],
  ['wallet_proposals', read, 'List proposals and results.', proposals],
  [
    'intent',
    write,
    'Run an intent with owner approval for transfers, privacy (encrypt, decrypt, stealth, claim), and signing.',
    intent,
    'intent'
  ],
  ['circle_propose_compute', write, computeDesc, compute, computeReq],
  ['docs', read, 'Search, list or read verified local Octra documentation.', docs]
];
export const MCP_TOOLS = tools.map(([id, annotations, description, properties = {}, required]) => {
  const inputSchema = { type: 'object', properties, ...(required ? { required: required.split(' ') } : {}) };
  return { name: 'cloud_' + id, annotations, description, inputSchema };
});
export const mcpToolCount = MCP_TOOLS.length;
const MCP_VERSION = readPackageVersion();
export async function executeTool(
  name,
  args = {},
  {
    callerScope = 'cloud',
    defaultAgent = 'agent',
    sockPath,
    expectedCircleId = '',
    expectedWorkspaceId = '',
    onSession = null
  } = {}
) {
  if (typeof name !== 'string' || !name.startsWith('cloud_')) throw new ValidationError('unknown tool: ' + name);
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ValidationError('tool arguments must be an object');
  if (sockPath === null) throw new AuthError('octra session socket is unavailable for this workspace.');
  if (expectedWorkspaceId && expectedCircleId && expectedWorkspaceId !== expectedCircleId)
    throw new AuthError('conflicting workspace pin');
  const session = await pingSession(sockPath);
  if (!session) throw new AuthError('octra is currently locked. Ask the user to run "octra unlock" in their terminal first.');
  if (expectedWorkspaceId && !matchesWorkspaceId(session, expectedWorkspaceId))
    throw new AuthError('octra session socket belongs to a different workspace.');
  if (expectedCircleId && !matchesWorkspaceId(session, expectedCircleId))
    throw new AuthError('octra session socket belongs to a different workspace.');
  onSession?.(session);
  const call = (op, p = {}) => sessionCall(op, { ...p, callerScope, session_id: session.session_id }, sockPath);
  const { slot, title, name: wallet, method, message, body = '', summary = '', tags = [], refs = [], lease = 300 } = args;
  const { limit = 20, params = [], reason = '', agent = defaultAgent, to = '', amount = '', data = '0x', tx_b64 = '' } = args;
  const [hid, proposal] = [Number(args.hid), { agent, reason, name: wallet || 'octra' }];
  const noteObj = { hid, agent, body, refs };
  const [status, key] = [args.status || 'all', name.slice(6)];
  if (key === 'chain_call' && (args.rpc_url || args.rpcUrl)) throw new ValidationError('custom RPC URLs require the owner CLI');
  if (key === 'circle_propose_compute') {
    const fields = Object.keys(MCP_TOOLS.find(t => t.name === name).inputSchema.properties);
    const spec = Object.fromEntries(fields.filter(k => Object.hasOwn(args, k)).map(k => [k, args[k]]));
    return call('compute_propose', { ...spec, agent, reason });
  }
  const flagsObj = { pin: !!args.pin, archive: !!args.archive, expectedRev: args.expected_rev ?? null };
  const routeObj = {
    fromAgent: args.from_agent || defaultAgent,
    toAgent: args.to_agent || 'any',
    priority: args.priority || 'normal'
  };
  const linksObj = { nextSteps: args.next_steps || [], ctxSlot: args.ctx_slot || '' };
  const secretObj = { name: wallet, kind: 'secret', tags, policy: args.policy || 'owner-only', value: args.value };
  const calls = {
    status: ['status'],
    list_contexts: ['ctx_list', { page: args.page || 1, limit, includeArchived: !!args.include_archived }],
    get_context: ['ctx_get', { slot }],
    put_context: ['ctx_put', { slot, title: title || '', body, summary, tags, agent, ...flagsObj }],
    list_handoffs: ['handoff_list', { status, toAgent: args.to_agent || '', limit }],
    get_handoff: ['handoff_get', { hid }],
    create_handoff: ['handoff_create', { ...routeObj, ...linksObj, title, summary, body, refs }],
    claim_handoff: ['handoff_claim', { hid, agent, lease, note: args.note || '' }],
    add_handoff_note: ['handoff_note', noteObj],
    complete_handoff: ['handoff_status', { ...noteObj, summary, status: args.status || 'done' }],
    list_secrets: ['secret_list', { kind: args.kind || 'all', includeArchived: false }],
    get_secret: ['secret_get', { name: wallet, callerRole: 'agent' }],
    set_secret: ['secret_put', { ...secretObj, description: args.description || '' }],
    wallet_list: ['wallet_list'],
    wallet_balance: ['wallet_balance', { name: wallet }],
    wallet_tokens: ['wallet_tokens', { name: wallet, tokens: args.tokens || [] }],
    wallet_history: ['wallet_history', { name: proposal.name, limit: args.limit || 10 }],
    chain_call: ['chain_call', { chain: args.chain || '', wallet: args.wallet || '', method, params }],
    wallet_propose_tx: ['wallet_propose_tx', { ...proposal, to, amount, method: method || '', params, data, tx_b64 }],
    wallet_propose_sign: ['wallet_propose_sign', { ...proposal, message }],
    wallet_proposals: ['wallet_proposals', { status }],
    intent: ['intent_run', { intent: args.intent, agent }],
    docs: ['docs_query', { action: args.action || '', query: args.query || '', page: args.page || '', limit: args.limit }]
  };
  if (!Object.hasOwn(calls, key)) throw new ValidationError('unknown tool: ' + name);
  return call(...calls[key]);
}
const rpcErr = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true });
const SUPPORTED_MCP_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const isPlainObj = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isValidRpcId = v => v === null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v));
export function startMcpServer() {
  const [MAX_QUEUED, queue] = [32, []];
  let [running, latchedWorkspaceId] = [false, ''];
  const drain = async () => {
    if (running) return;
    running = true;
    try {
      while (queue.length) await queue.shift()();
    } finally {
      running = false;
    }
  };
  readMessages(async (msg, send) => {
    const hasId = isPlainObj(msg) && Object.hasOwn(msg, 'id');
    const idOk = !hasId || isValidRpcId(msg.id);
    if (!isPlainObj(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !idOk)
      return send(rpcErr(hasId && idOk ? msg.id : null, -32600, 'Invalid Request'));
    if (!hasId) return;
    const { id, method, params } = msg;
    const reply = result => send({ jsonrpc: '2.0', id, result });
    if (params !== undefined && !isPlainObj(params)) return send(rpcErr(id, -32602, 'Invalid params'));
    if (method === 'initialize') {
      const reqVer = params?.protocolVersion;
      const protocolVersion = SUPPORTED_MCP_VERSIONS.includes(reqVer) ? reqVer : SUPPORTED_MCP_VERSIONS[0];
      return reply({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'octra', version: MCP_VERSION } });
    }
    if (method === 'ping') return reply({});
    if (method === 'tools/list') return reply({ tools: MCP_TOOLS });
    if (method === 'tools/call') {
      if (queue.length >= MAX_QUEUED)
        return reply({ isError: true, content: [{ type: 'text', text: 'too many queued MCP tool calls. retry shortly' }] });
      queue.push(async () => {
        try {
          const envPin = resolveEnvWorkspacePin(process.env);
          const expectedWorkspaceId = envPin || latchedWorkspaceId;
          const expectedCircleId = String(process.env.OCTRA_CIRCLE || process.env.OCTRA_CLOUD_CIRCLE || '').trim();
          const defaultAgent = process.env.OCTRA_AGENT || process.env.OCTRA_CLOUD_AGENT || 'agent';
          const args = params?.arguments === undefined ? {} : params.arguments;
          const onSession = s => {
            if (!envPin && !latchedWorkspaceId) latchedWorkspaceId = s.workspace_id || s.circle_id || '';
          };
          const value = await executeTool(params?.name, args, { expectedWorkspaceId, expectedCircleId, defaultAgent, onSession });
          reply({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });
        } catch (err) {
          reply({ isError: true, content: [{ type: 'text', text: err.message || String(err) }] });
        }
      });
      return drain();
    }
    send(rpcErr(id, -32601, 'method not found: ' + method));
  });
}
function readMessages(handleMessage) {
  let [framing, chunks, totalBytes, skipBytes, skipDelim, fatal, waitingLen] = ['line', [], 0, 0, '', false, -1];
  const [maxMcpBytes, maxHeaderBytes, tooLarge] = [4 * 1024 * 1024, 16 * 1024, 'MCP message exceeds 4 MiB framing limit'];
  const setBuf = buf => ([chunks, totalBytes] = [buf.length ? [buf] : [], buf.length]);
  const flatBuf = () => (chunks.length > 1 ? (chunks = [Buffer.concat(chunks, totalBytes)])[0] : chunks[0] || Buffer.alloc(0));
  const send = (msg, mode = framing) => {
    const body = JSON.stringify(msg);
    process.stdout.write(mode === 'lsp' ? 'Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body : body + '\n');
  };
  const fail = message => send(rpcErr(null, -32600, message));
  const failFatal = message => (fail(message), (fatal = true), setBuf(Buffer.alloc(0)), process.stdin.pause());
  function receive(buf) {
    let message;
    try {
      const text = UTF8_STRICT.decode(buf).trim();
      if (!text) return;
      message = JSON.parse(text);
    } catch (err) {
      if (!(err instanceof SyntaxError || err instanceof TypeError)) throw err;
      return send(rpcErr(null, -32700, 'Parse error'));
    }
    const mode = framing;
    Promise.resolve(handleMessage(message, response => send(response, mode))).catch(err =>
      send(rpcErr(message?.id ?? null, -32603, err?.message || 'Internal error'), mode)
    );
  }
  const peekHead = () => {
    let s = '';
    for (const c of chunks) if ((s += c.toString('utf8', 0, Math.min(c.length, 64 - s.length))).length >= 64) break;
    return s;
  };
  process.stdin.on('data', chunk => {
    if (fatal) return;
    const skip = Math.min(skipBytes, chunk.length);
    skipBytes -= skip;
    const part = skip ? chunk.subarray(skip) : chunk;
    if (!part.length) return;
    if (skipDelim) {
      const merged = chunks.length ? Buffer.concat([...chunks, part], totalBytes + part.length) : part;
      const end = merged.indexOf(skipDelim);
      if (end < 0) return setBuf(merged.subarray(Math.max(0, merged.length - (skipDelim.length - 1))));
      setBuf(merged.subarray(end + skipDelim.length));
      skipDelim = '';
    } else {
      chunks.push(part);
      totalBytes += part.length;
      if (waitingLen > 0) {
        if (totalBytes < waitingLen) return;
      } else {
        const isLspHead = framing === 'lsp' || /^(?:Content-Length|Content-Type):/i.test(peekHead());
        if (!isLspHead && part.indexOf(0x0a) === -1) {
          if (totalBytes <= maxMcpBytes) return;
          fail(tooLarge);
          skipDelim = '\n';
          return setBuf(Buffer.alloc(0));
        }
        if (isLspHead && totalBytes <= maxHeaderBytes && part.indexOf(0x0a) === -1) return;
      }
    }
    let rawBuf = flatBuf();
    waitingLen = -1;
    while (rawBuf.length) {
      const head = rawBuf.subarray(0, 64).toString('utf8');
      const lsp = framing === 'lsp' || /^(?:Content-Length|Content-Type):/i.test(head);
      framing = lsp ? 'lsp' : 'line';
      const delim = lsp ? '\r\n\r\n' : '\n';
      const [sep, max] = [rawBuf.indexOf(delim), lsp ? maxHeaderBytes : maxMcpBytes];
      if (sep > max || (sep < 0 && rawBuf.length > max)) {
        if (lsp) return failFatal('MCP header exceeds framing limit');
        fail(tooLarge);
        if (sep < 0) return ((skipDelim = delim), setBuf(Buffer.alloc(0)));
        rawBuf = rawBuf.subarray(sep + 1);
        continue;
      }
      if (sep < 0) return setBuf(rawBuf);
      const headBuf = rawBuf.subarray(0, sep);
      if (!lsp) {
        rawBuf = rawBuf.subarray(sep + 1);
        receive(headBuf);
        continue;
      }
      let text;
      try {
        text = UTF8_STRICT.decode(headBuf);
      } catch (err) {
        return failFatal('invalid MCP header: ' + (err.message || 'malformed UTF-8'));
      }
      const m = text.match(/^Content-Length:[ \t]*(\d+)[ \t]*\r?$/im);
      const [len, start] = [Number(m?.[1]), sep + 4];
      if (!Number.isSafeInteger(len) || (text.match(/^Content-Length:/gim) || []).length !== 1)
        return failFatal('invalid MCP Content-Length');
      if (len > maxMcpBytes) {
        fail(tooLarge);
        skipBytes = Math.max(0, len - (rawBuf.length - start));
        rawBuf = rawBuf.subarray(start + len);
        continue;
      }
      if (rawBuf.length < start + len) return ((waitingLen = start + len), setBuf(rawBuf));
      receive(rawBuf.subarray(start, start + len));
      rawBuf = rawBuf.subarray(start + len);
    }
    setBuf(rawBuf);
  });
  process.stdin.resume();
}
