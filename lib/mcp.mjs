import fs from 'node:fs';
import { pingSession, sessionCall } from './session.mjs';

const MCP_VERSION = (() => {
  try { return fs.readFileSync(new URL('../VERSION', import.meta.url), 'utf8').trim() || '0.6.8'; } catch { return '0.6.8'; }
})();

const READ_ANN = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE_ANN = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

const TOOLS = [
  {
    name: 'cloud_status',
    description: 'Check unlock state, Octra Circle ID, active key epoch, primary wallet balance, and encrypted workspace metadata.',
    annotations: READ_ANN,
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'cloud_list_contexts',
    description: 'List decrypted shared contexts stored in the encrypted Octra Circle workspace.',
    annotations: READ_ANN,
    inputSchema: {
      type: 'object',
      properties: {
        page: { type: 'number', description: 'Page number (default 1)' },
        limit: { type: 'number', description: 'Items per page (default 20)' },
        include_archived: { type: 'boolean', description: 'Include archived contexts' }
      }
    }
  },
  {
    name: 'cloud_get_context',
    description: 'Fetch and decrypt a specific shared context slot by name (e.g. "project/arch") or numeric cid.',
    annotations: READ_ANN,
    inputSchema: {
      type: 'object',
      required: ['slot'],
      properties: {
        slot: { type: 'string', description: 'Context slot name or numeric cid' }
      }
    }
  },
  {
    name: 'cloud_put_context',
    description: 'Encrypt (AES-256-GCM) and store/update a shared context slot onchain with CAS revision safety.',
    annotations: WRITE_ANN,
    inputSchema: {
      type: 'object',
      required: ['slot', 'body'],
      properties: {
        slot: { type: 'string', description: 'Context slot name (e.g. "repo/architecture")' },
        title: { type: 'string', description: 'Human-readable title' },
        summary: { type: 'string', description: 'Short 1-line summary' },
        body: { type: 'string', description: 'Full markdown/text context content' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags' },
        agent: { type: 'string', description: 'Agent name publishing this update (claude, codex, kimi, agy)' },
        expected_rev: { type: 'number', description: 'Optional CAS expected revision (0 for create-only, -1 to force)' },
        pin: { type: 'boolean', description: 'Pin this context at top of list' },
        archive: { type: 'boolean', description: 'Mark context archived' }
      }
    }
  },
  {
    name: 'cloud_list_handoffs',
    description: 'List decrypted agent handoffs from the Octra Circle workspace, optionally filtered by status or target agent.',
    annotations: READ_ANN,
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['all', 'open', 'claimed', 'done', 'cancelled'], description: 'Filter by status (default all)' },
        to_agent: { type: 'string', description: 'Filter by target agent (claude, codex, kimi, agy, any)' },
        limit: { type: 'number', description: 'Max items (default 20)' }
      }
    }
  },
  {
    name: 'cloud_get_handoff',
    description: 'Fetch and decrypt a specific handoff by numeric hid, including its full encrypted checkpoint timeline.',
    annotations: READ_ANN,
    inputSchema: {
      type: 'object',
      required: ['hid'],
      properties: {
        hid: { type: 'number', description: 'Handoff ID' }
      }
    }
  },
  {
    name: 'cloud_create_handoff',
    description: 'Create an encrypted handoff onchain for another agent (claude, codex, kimi, agy, or any).',
    annotations: WRITE_ANN,
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        from_agent: { type: 'string', description: 'Originating agent (claude, codex, kimi, agy)' },
        to_agent: { type: 'string', description: 'Target agent (claude, codex, kimi, agy, any)' },
        title: { type: 'string', description: 'Concise handoff title' },
        summary: { type: 'string', description: 'High-level summary of current state' },
        body: { type: 'string', description: 'Detailed context, findings, and constraints' },
        next_steps: { type: 'array', items: { type: 'string' }, description: 'Ordered list of next steps' },
        refs: { type: 'array', items: { type: 'string' }, description: 'File paths, commit SHAs, or URLs' },
        ctx_slot: { type: 'string', description: 'Linked shared context slot name(s)' },
        priority: { type: 'string', enum: ['low', 'normal', 'high', 'urgent'], description: 'Priority level' }
      }
    }
  },
  {
    name: 'cloud_claim_handoff',
    description: 'Claim an open (or lease-expired) handoff onchain with an epoch lease.',
    annotations: WRITE_ANN,
    inputSchema: {
      type: 'object',
      required: ['hid'],
      properties: {
        hid: { type: 'number', description: 'Handoff ID to claim' },
        lease: { type: 'number', description: 'Lease duration in epochs (default 300)' },
        agent: { type: 'string', description: 'Claiming agent label' },
        note: { type: 'string', description: 'Optional initial encrypted checkpoint note' }
      }
    }
  },
  {
    name: 'cloud_add_handoff_note',
    description: 'Append an encrypted progress checkpoint note to an existing handoff.',
    annotations: WRITE_ANN,
    inputSchema: {
      type: 'object',
      required: ['hid', 'body'],
      properties: {
        hid: { type: 'number', description: 'Handoff ID' },
        agent: { type: 'string', description: 'Agent writing the checkpoint' },
        body: { type: 'string', description: 'Checkpoint content' },
        refs: { type: 'array', items: { type: 'string' }, description: 'Optional file or commit refs' }
      }
    }
  },
  {
    name: 'cloud_complete_handoff',
    description: 'Complete, cancel, or release a handoff onchain with an optional encrypted completion summary.',
    annotations: WRITE_ANN,
    inputSchema: {
      type: 'object',
      required: ['hid'],
      properties: {
        hid: { type: 'number', description: 'Handoff ID' },
        status: { type: 'string', enum: ['done', 'release', 'cancelled'], description: 'Target state (default done)' },
        agent: { type: 'string', description: 'Agent closing the handoff' },
        summary: { type: 'string', description: 'Completion summary' },
        body: { type: 'string', description: 'Detailed completion report' },
        refs: { type: 'array', items: { type: 'string' }, description: 'Output commit SHAs or artifact paths' }
      }
    }
  },
  {
    name: 'cloud_list_secrets',
    description: 'List encrypted secret metadata (names, kinds, policies, tags) from the Octra Secrets Vault. Never returns secret values.',
    annotations: READ_ANN,
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['all', 'secret', 'env', 'wallet', 'ssh_key'], description: 'Optional filter by secret kind' }
      }
    }
  },
  {
    name: 'cloud_get_secret',
    description: 'Decrypt a secret that has policy "agent-readable". Strictly refuses "owner-only" and "env-only" secrets (including wallet seeds).',
    annotations: READ_ANN,
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Secret name or numeric sid' }
      }
    }
  },
  {
    name: 'cloud_set_secret',
    description: 'Create a new encrypted secret. Replacing a record or changing a wallet requires the owner CLI.',
    annotations: WRITE_ANN,
    inputSchema: {
      type: 'object',
      required: ['name', 'value'],
      properties: {
        name: { type: 'string', description: 'Secret slot name (e.g. "api/github-dev")' },
        value: { type: 'string', description: 'Secret value to encrypt under domain-separated HKDF subkey' },
        description: { type: 'string', description: 'Short description' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags' },
        policy: { type: 'string', enum: ['owner-only', 'agent-readable'], description: 'Access policy (default owner-only)' }
      }
    }
  },
  {
    name: 'cloud_wallet_list',
    description: 'List the primary Octra wallet plus all external chain wallets stored in the encrypted vault (returns public addresses, chains, has_signer flag, and RPC URLs only, never private keys).',
    annotations: READ_ANN,
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'cloud_wallet_balance',
    description: 'Query live native balance for the primary "octra" wallet or any stored external chain wallet (octra, evm, base, arbitrum, sepolia, solana, solana-devnet, btc) using its public address only.',
    annotations: READ_ANN,
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Wallet name ("octra" for primary Octra wallet, or stored wallet name/sid)' }
      }
    }
  },
  {
    name: 'cloud_wallet_tokens',
    description: 'Query SPL token balances (Solana) or ERC-20 token balances (EVM) for a stored wallet.',
    annotations: READ_ANN,
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Stored wallet name or numeric sid' },
        tokens: { type: 'array', items: { type: 'string' }, description: 'ERC-20 contract addresses (required for EVM, optional/auto-discovered on Solana)' }
      }
    }
  },
  {
    name: 'cloud_wallet_history',
    description: 'Fetch recent onchain transaction history for the primary "octra" wallet or any imported/watch wallet (Octra, Solana, Bitcoin, Ethereum/Sepolia, and Etherscan-indexed L2s).',
    annotations: READ_ANN,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Wallet name (default "octra")' },
        limit: { type: 'number', description: 'Maximum transactions to return (1-25, default 10)' }
      }
    }
  },
  {
    name: 'cloud_chain_call',
    description: 'Run a read-only cross-chain RPC call (EVM eth_call/eth_estimateGas/eth_getTransactionReceipt, Solana getAccountInfo/getTokenAccountsByOwner/simulateTransaction, Octra octra_balance/octra_recommendedFee/octra_contractAbi/contract_call/circle_view/circle_info/octra_pvacStatus). Strictly refuses write/broadcast methods.',
    annotations: READ_ANN,
    inputSchema: {
      type: 'object',
      required: ['method'],
      properties: {
        chain: { type: 'string', description: 'Chain id (evm, base, arbitrum, sepolia, solana, solana-devnet, octra, octra-devnet)' },
        wallet: { type: 'string', description: 'Optional stored wallet name to inherit chain and RPC URL' },
        method: { type: 'string', description: 'Read-only JSON-RPC method name (e.g. eth_call, getAccountInfo, circle_view)' },
        params: { type: 'array', description: 'JSON-RPC params array' }
      }
    }
  },
  {
    name: 'cloud_wallet_propose_tx',
    description: 'Prepare and queue an Octra transfer, Octra Circle call, EVM transfer/contract call, or Solana transfer/serialized tx for explicit owner approval. Use name "octra" for the built-in Octra wallet. Recipient "to" accepts raw addresses, ENS (.eth) on EVM, SNS (.sol) on Solana, stored wallet names, or Octra member handles. Never exposes private keys or broadcasts without owner approval.',
    annotations: WRITE_ANN,
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Wallet name ("octra" for built-in primary Octra wallet, or stored signer wallet name)' },
        to: { type: 'string', description: 'Recipient address, ENS (.eth) on EVM, SNS (.sol) on Solana, contract/Circle ID, stored wallet label, or Octra member handle' },
        amount: { type: 'string', description: 'Decimal native amount (e.g. "2" OCT, "0.01" ETH, or "0.1" SOL)' },
        method: { type: 'string', description: 'Optional Octra Circle method name for circle_call proposals' },
        params: { type: 'array', description: 'Optional Octra Circle call parameters array' },
        data: { type: 'string', description: 'Optional 0x-prefixed EVM calldata hex for contract calls' },
        agent: { type: 'string', description: 'Requesting agent name (claude, codex, kimi, agy)' },
        reason: { type: 'string', description: 'Clear human-readable reason shown to the owner on the approval screen' }
      }
    }
  },
  {
    name: 'cloud_wallet_propose_sign',
    description: 'Queue an off-chain message signing request (Octra Ed25519, EVM EIP-191 personal_sign, or Solana Ed25519) for explicit owner approval. Never exposes private keys.',
    annotations: WRITE_ANN,
    inputSchema: {
      type: 'object',
      required: ['name', 'message'],
      properties: {
        name: { type: 'string', description: 'Wallet name ("octra" for primary Octra wallet, or stored signer wallet name)' },
        message: { type: 'string', description: 'Plaintext message to sign' },
        agent: { type: 'string', description: 'Requesting agent name' },
        reason: { type: 'string', description: 'Reason shown to the owner for approval' }
      }
    }
  },
  {
    name: 'cloud_wallet_proposals',
    description: 'List pending, approved/executed, or rejected Octra and cross-chain wallet proposals and their confirmed tx hashes or signatures.',
    annotations: READ_ANN,
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['all', 'pending', 'processing', 'executed', 'rejected', 'failed'], description: 'Filter by status (default all)' }
      }
    }
  },
  {
    name: 'cloud_intent',
    description: 'Execute or propose a natural-language Octra and cross-chain intent (e.g. "send 2 oct to oct...", "send 0.01 eth on base to 0x...", "check balances", "handoff to codex: ...", "remember projects/app: ...", "view circle oct... get_meta", "call circle oct... <method>"). Transfers, contract calls and signatures enter the owner approval queue. Transaction checks depend on the network and operation.',
    annotations: WRITE_ANN,
    inputSchema: {
      type: 'object',
      required: ['intent'],
      properties: {
        intent: { type: 'string', description: 'Natural-language action or wallet intent' },
        agent: { type: 'string', description: 'Requesting agent name (claude, codex, kimi, agy)' }
      }
    }
  },
  {
    name: 'cloud_circle_propose_compute',
    description: 'Prepare and queue an Octra Resource Compute request (signed metered quote for octra_circleComputeSubmit / octra_circleComputeStatus with validator-quorum certificate verification) for explicit owner approval. Never signs or runs without owner approval.',
    annotations: WRITE_ANN,
    inputSchema: {
      type: 'object',
      required: ['circle_id', 'method_name', 'graph_root', 'model_root', 'program_root', 'executor_root'],
      properties: {
        circle_id: { type: 'string', description: 'Root Resource Compute Circle ID (oct...)' },
        method_name: { type: 'string', description: 'Compute method name (1..64 bytes)' },
        params: { type: 'array', description: 'Optional JSON parameters array' },
        params_json: { type: 'string', description: 'Optional raw JSON parameters string (overrides params)' },
        graph_root: { type: 'string', description: '64-char lowercase hex graph root' },
        model_root: { type: 'string', description: '64-char lowercase hex model root' },
        program_root: { type: 'string', description: '64-char lowercase hex program root' },
        executor_root: { type: 'string', description: '64-char lowercase hex executor root' },
        unit_price: { type: 'string', description: 'Decimal price per fuel unit (default "1")' },
        fee_cap: { type: 'string', description: 'Decimal maximum fee cap covering unit_price * fuel_limit' },
        fuel_limit: { type: 'number', description: 'Fuel limit (1..2000000000, default 2000000000)' },
        guest_bytes: { type: 'number', description: 'Guest memory bytes (multiple of 65536, default 67108864)' },
        memory_bytes: { type: 'number', description: 'Host memory limit bytes (default 1073741824)' },
        max_output_bytes: { type: 'number', description: 'Max output bytes (1..262144, default 65536)' },
        agent: { type: 'string', description: 'Requesting agent name (claude, codex, kimi, agy)' },
        reason: { type: 'string', description: 'Human-readable reason shown on the approval screen' }
      }
    }
  },
  {
    name: 'cloud_docs',
    description: 'Search, list, or read official Octra documentation pages from the verified local diff-synced cache (supports bridging, contract addresses, PVAC-HFHE encryption/stealth, Circles, AML programs, and JSON-RPC 2.0). Read-only, works in strict circle-only mode without shell or web access.',
    annotations: READ_ANN,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['search', 'get', 'list', 'status'], description: 'Operation: search by keywords, get a specific page, list cached pages, or inspect cache status' },
        query: { type: 'string', description: 'Search keywords for action="search" (e.g. "bridging wOCT", "stealth claim", "circle_asset")' },
        page: { type: 'string', description: 'Doc route, slug, or title for action="get" (e.g. "/oct-docs/bridging/", "developer-docs--rpc-scheme", "bridging")' },
        limit: { type: 'number', description: 'Maximum search matches to return (1-12, default 6)' }
      }
    }
  }
];

export const MCP_TOOLS = TOOLS;
export const mcpToolCount = TOOLS.length;

export async function executeTool(name, args = {}, { callerScope = 'cloud', defaultAgent = 'agent', sockPath } = {}) {
  const session = await pingSession(sockPath);
  if (!session) {
    throw new Error('octra is currently locked. Ask the user to run "octra unlock" in their terminal first.');
  }
  if (session.session_protocol !== 3) throw new Error('restart octra before connecting agents');
  const call = (op, params = {}) => sessionCall(op, { ...params, callerScope, session_id: session.session_id }, sockPath);
  switch (name) {
    case 'cloud_status':
      return await call('status');
    case 'cloud_list_contexts':
      return await call('ctx_list', {
        page: args.page || 1,
        limit: args.limit || 20,
        includeArchived: Boolean(args.include_archived)
      });
    case 'cloud_get_context':
      return await call('ctx_get', { slot: args.slot });
    case 'cloud_put_context':
      return await call('ctx_put', {
        slot: args.slot,
        title: args.title || '',
        summary: args.summary || '',
        body: args.body || '',
        tags: args.tags || [],
        agent: args.agent || defaultAgent,
        expectedRev: args.expected_rev !== undefined ? args.expected_rev : null,
        pin: Boolean(args.pin),
        archive: Boolean(args.archive)
      });
    case 'cloud_list_handoffs':
      return await call('handoff_list', {
        status: args.status || 'all',
        toAgent: args.to_agent || '',
        limit: args.limit || 20
      });
    case 'cloud_get_handoff':
      return await call('handoff_get', { hid: Number(args.hid) });
    case 'cloud_create_handoff':
      return await call('handoff_create', {
        fromAgent: args.from_agent || defaultAgent,
        toAgent: args.to_agent || 'any',
        title: args.title,
        summary: args.summary || '',
        body: args.body || '',
        nextSteps: args.next_steps || [],
        refs: args.refs || [],
        ctxSlot: args.ctx_slot || '',
        priority: args.priority || 'normal'
      });
    case 'cloud_claim_handoff':
      return await call('handoff_claim', {
        hid: Number(args.hid),
        lease: args.lease || 300,
        agent: args.agent || defaultAgent,
        note: args.note || ''
      });
    case 'cloud_add_handoff_note':
      return await call('handoff_note', {
        hid: Number(args.hid),
        agent: args.agent || defaultAgent,
        body: args.body || '',
        refs: args.refs || []
      });
    case 'cloud_complete_handoff':
      return await call('handoff_status', {
        hid: Number(args.hid),
        status: args.status || 'done',
        agent: args.agent || defaultAgent,
        summary: args.summary || '',
        body: args.body || '',
        refs: args.refs || []
      });
    case 'cloud_list_secrets':
      return await call('secret_list', { kind: args.kind || 'all', includeArchived: false });
    case 'cloud_get_secret':
      return await call('secret_get', { name: args.name, callerRole: 'agent' });
    case 'cloud_set_secret':
      return await call('secret_put', {
        name: args.name,
        kind: 'secret',
        policy: args.policy || 'owner-only',
        value: args.value,
        description: args.description || '',
        tags: args.tags || []
      });
    case 'cloud_wallet_list':
      return await call('wallet_list');
    case 'cloud_wallet_balance':
      return await call('wallet_balance', { name: args.name });
    case 'cloud_wallet_tokens':
      return await call('wallet_tokens', { name: args.name, tokens: args.tokens || [] });
    case 'cloud_wallet_history':
      return await call('wallet_history', { name: args.name || 'octra', limit: args.limit || 10 });
    case 'cloud_chain_call':
      if (args.rpc_url || args.rpcUrl) throw new Error('custom RPC URLs require the owner CLI');
      return await call('chain_call', {
        chain: args.chain || '',
        wallet: args.wallet || '',
        method: args.method,
        params: args.params || []
      });
    case 'cloud_wallet_propose_tx':
      return await call('wallet_propose_tx', {
        name: args.name || 'octra',
        to: args.to || '',
        amount: args.amount || '',
        method: args.method || '',
        params: args.params || [],
        data: args.data || '0x',
        tx_b64: args.tx_b64 || '',
        agent: args.agent || defaultAgent,
        reason: args.reason || ''
      });
    case 'cloud_wallet_propose_sign':
      return await call('wallet_propose_sign', {
        name: args.name || 'octra',
        message: args.message,
        agent: args.agent || defaultAgent,
        reason: args.reason || ''
      });
    case 'cloud_wallet_proposals':
      return await call('wallet_proposals', { status: args.status || 'all' });
    case 'cloud_intent':
      return await call('intent_run', { intent: args.intent, agent: args.agent || defaultAgent });
    case 'cloud_circle_propose_compute':
      return await call('compute_propose', {
        circle_id: args.circle_id,
        method_name: args.method_name,
        params: args.params,
        params_json: args.params_json,
        graph_root: args.graph_root,
        model_root: args.model_root,
        program_root: args.program_root,
        executor_root: args.executor_root,
        unit_price: args.unit_price,
        fee_cap: args.fee_cap,
        fuel_limit: args.fuel_limit,
        guest_bytes: args.guest_bytes,
        memory_bytes: args.memory_bytes,
        max_output_bytes: args.max_output_bytes,
        agent: args.agent || defaultAgent,
        reason: args.reason || ''
      });
    case 'cloud_docs':
      return await call('docs_query', {
        action: args.action || '',
        query: args.query || '',
        page: args.page || '',
        limit: args.limit
      });
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

export function startMcpServer() {
  let framing = 'line';
  let rawBuf = Buffer.alloc(0);

  const send = (msg) => {
    const body = JSON.stringify(msg);
    if (framing === 'lsp') {
      const header = `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n`;
      process.stdout.write(header + body);
    } else {
      process.stdout.write(body + '\n');
    }
  };

  const handleMessage = async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const { id, method, params } = msg;
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;

    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'octra', version: MCP_VERSION }
        }
      });
      return;
    }

    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      try {
        const result = await executeTool(params?.name, params?.arguments || {});
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
          }
        });
      } catch (err) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: err.message || String(err) }]
          }
        });
      }
      return;
    }

    if (id !== undefined) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `method not found: ${method}` }
      });
    }
  };

  let skipBytes = 0;
  let skipUntilNewline = false;
  const maxMcpBytes = 4 * 1024 * 1024;
  const maxHeaderBytes = 16 * 1024;

  const pump = () => {
    while (rawBuf.length > 0) {
      const head = rawBuf.subarray(0, 64).toString('utf8');
      if (/^Content-Length:/i.test(head)) {
        framing = 'lsp';
        const sep = rawBuf.indexOf('\r\n\r\n');
        if (sep < 0) {
          if (rawBuf.length > maxHeaderBytes) {
            send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'MCP header exceeds framing limit' } });
            rawBuf = Buffer.alloc(0);
            skipUntilNewline = true;
          }
          return;
        }
        const headers = rawBuf.subarray(0, sep).toString('utf8');
        const m = headers.match(/Content-Length:\s*(\d+)/i);
        if (!m) { rawBuf = Buffer.alloc(0); return; }
        const len = Number(m[1]);
        const bodyStart = sep + 4;
        if (!Number.isSafeInteger(len) || len < 0) {
          send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid MCP Content-Length' } });
          rawBuf = Buffer.alloc(0);
          return;
        }
        if (len > maxMcpBytes) {
          send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'MCP message exceeds 4 MiB framing limit' } });
          const avail = rawBuf.length - bodyStart;
          if (avail >= len) {
            rawBuf = rawBuf.subarray(bodyStart + len);
          } else {
            skipBytes = len - avail;
            rawBuf = Buffer.alloc(0);
          }
          continue;
        }
        if (rawBuf.length < bodyStart + len) return;
        const body = rawBuf.subarray(bodyStart, bodyStart + len).toString('utf8');
        rawBuf = rawBuf.subarray(bodyStart + len);
        try { handleMessage(JSON.parse(body)); } catch {}
      } else {
        const nl = rawBuf.indexOf(0x0a);
        if (nl < 0) {
          if (rawBuf.length > maxMcpBytes) {
            send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'MCP message exceeds 4 MiB framing limit' } });
            rawBuf = Buffer.alloc(0);
            skipUntilNewline = true;
          }
          return;
        }
        if (nl > maxMcpBytes) {
          send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'MCP message exceeds 4 MiB framing limit' } });
          rawBuf = rawBuf.subarray(nl + 1);
          continue;
        }
        const line = rawBuf.subarray(0, nl).toString('utf8').trim();
        rawBuf = rawBuf.subarray(nl + 1);
        if (!line) continue;
        framing = 'line';
        try { handleMessage(JSON.parse(line)); } catch {}
      }
    }
  };

  process.stdin.on('data', (chunk) => {
    let data = chunk;
    if (skipBytes > 0) {
      if (data.length <= skipBytes) {
        skipBytes -= data.length;
        return;
      }
      data = data.subarray(skipBytes);
      skipBytes = 0;
    }
    if (skipUntilNewline) {
      const nl = data.indexOf(0x0a);
      if (nl < 0) return;
      data = data.subarray(nl + 1);
      skipUntilNewline = false;
      if (!data.length) return;
    }
    rawBuf = Buffer.concat([rawBuf, data]);
    pump();
  });
  process.stdin.resume();
}
