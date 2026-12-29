import { pingSession, sessionCall } from './session.mjs';

const READ_ANN = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE_ANN = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

const TOOLS = [
  {
    name: 'cloud_status',
    description: 'Check unlock state, Octra devnet Circle ID, active key epoch, member balance, and encrypted cloud metadata.',
    annotations: READ_ANN,
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'cloud_list_contexts',
    description: 'List decrypted shared contexts stored in the private password-protected Octra Agent Cloud.',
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
    description: 'Encrypt (E2E3) and store/update a shared context slot onchain with CAS revision safety.',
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
    description: 'List decrypted agent handoffs from the Octra Agent Cloud, optionally filtered by status or target agent.',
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
    description: 'Store an encrypted secret in the Octra Secrets Vault (defaults to owner-only policy; wallet kinds require owner CLI).',
    annotations: WRITE_ANN,
    inputSchema: {
      type: 'object',
      required: ['name', 'value'],
      properties: {
        name: { type: 'string', description: 'Secret slot name (e.g. "api/github-dev")' },
        value: { type: 'string', description: 'Secret value to encrypt under domain-separated HKDF subkey' },
        description: { type: 'string', description: 'Short description' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags' },
        policy: { type: 'string', enum: ['owner-only', 'env-only', 'agent-readable'], description: 'Access policy (default owner-only)' }
      }
    }
  },
  {
    name: 'cloud_wallet_list',
    description: 'List external chain wallets stored in the encrypted vault (returns public addresses, chains, and RPC URLs only, never private keys).',
    annotations: READ_ANN,
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'cloud_wallet_balance',
    description: 'Query live balance for a stored external chain wallet (octra, evm, base, arbitrum, solana, btc) using its public address only.',
    annotations: READ_ANN,
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Stored wallet name or numeric sid' }
      }
    }
  }
];

async function executeTool(name, args = {}) {
  const session = await pingSession();
  if (!session) {
    throw new Error('octracloud is currently locked. Ask the user to run "octracloud unlock" in their terminal first.');
  }
  switch (name) {
    case 'cloud_status':
      return await sessionCall('status');
    case 'cloud_list_contexts':
      return await sessionCall('ctx_list', {
        page: args.page || 1,
        limit: args.limit || 20,
        includeArchived: Boolean(args.include_archived)
      });
    case 'cloud_get_context':
      return await sessionCall('ctx_get', { slot: args.slot });
    case 'cloud_put_context':
      return await sessionCall('ctx_put', {
        slot: args.slot,
        title: args.title || '',
        summary: args.summary || '',
        body: args.body || '',
        tags: args.tags || [],
        agent: args.agent || '',
        expectedRev: args.expected_rev !== undefined ? args.expected_rev : null,
        pin: Boolean(args.pin),
        archive: Boolean(args.archive)
      });
    case 'cloud_list_handoffs':
      return await sessionCall('handoff_list', {
        status: args.status || 'all',
        toAgent: args.to_agent || '',
        limit: args.limit || 20
      });
    case 'cloud_get_handoff':
      return await sessionCall('handoff_get', { hid: Number(args.hid) });
    case 'cloud_create_handoff':
      return await sessionCall('handoff_create', {
        fromAgent: args.from_agent || '',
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
      return await sessionCall('handoff_claim', {
        hid: Number(args.hid),
        lease: args.lease || 300,
        agent: args.agent || '',
        note: args.note || ''
      });
    case 'cloud_add_handoff_note':
      return await sessionCall('handoff_note', {
        hid: Number(args.hid),
        agent: args.agent || '',
        body: args.body || '',
        refs: args.refs || []
      });
    case 'cloud_complete_handoff':
      return await sessionCall('handoff_status', {
        hid: Number(args.hid),
        status: args.status || 'done',
        agent: args.agent || '',
        summary: args.summary || '',
        body: args.body || '',
        refs: args.refs || []
      });
    case 'cloud_list_secrets':
      return await sessionCall('secret_list', { kind: args.kind || 'all', includeArchived: false });
    case 'cloud_get_secret':
      return await sessionCall('secret_get', { name: args.name, callerRole: 'agent' });
    case 'cloud_set_secret':
      return await sessionCall('secret_put', {
        name: args.name,
        kind: 'secret',
        policy: args.policy || 'owner-only',
        value: args.value,
        description: args.description || '',
        tags: args.tags || []
      });
    case 'cloud_wallet_list':
      return await sessionCall('wallet_list');
    case 'cloud_wallet_balance':
      return await sessionCall('wallet_balance', { name: args.name });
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
          serverInfo: { name: 'octracloud', version: '0.2.4' }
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

  const pump = () => {
    while (rawBuf.length > 0) {
      const head = rawBuf.subarray(0, 64).toString('utf8');
      if (/^Content-Length:/i.test(head)) {
        framing = 'lsp';
        const sep = rawBuf.indexOf('\r\n\r\n');
        if (sep < 0) return;
        const headers = rawBuf.subarray(0, sep).toString('utf8');
        const m = headers.match(/Content-Length:\s*(\d+)/i);
        if (!m) { rawBuf = Buffer.alloc(0); return; }
        const len = Number(m[1]);
        const bodyStart = sep + 4;
        if (rawBuf.length < bodyStart + len) return;
        const body = rawBuf.subarray(bodyStart, bodyStart + len).toString('utf8');
        rawBuf = rawBuf.subarray(bodyStart + len);
        try { handleMessage(JSON.parse(body)); } catch {}
      } else {
        const nl = rawBuf.indexOf(0x0a);
        if (nl < 0) return;
        const line = rawBuf.subarray(0, nl).toString('utf8').trim();
        rawBuf = rawBuf.subarray(nl + 1);
        if (!line) continue;
        framing = 'line';
        try { handleMessage(JSON.parse(line)); } catch {}
      }
    }
  };

  process.stdin.on('data', (chunk) => {
    rawBuf = Buffer.concat([rawBuf, chunk]);
    pump();
  });
  process.stdin.resume();
}
