import readline from 'node:readline';
import { AGENT_IDS, connectAgent, inspectAllAgents, launchAgent, unwireAgentIntegration } from './agents.mjs';
import { AgentCloudClient } from './client.mjs';
import { loadLocalConfig, pingSession, saveLocalConfig } from './session.mjs';

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m'
};

export function promptPassword(label = 'Cloud password: ') {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => { data += c; });
      process.stdin.on('end', () => resolve(data.replace(/\r?\n$/, '')));
      process.stdin.resume();
      return;
    }
    const stdin = process.stdin;
    const stdout = process.stdout;
    stdout.write(label);
    let pass = '';
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    const onData = (buf) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(Boolean(wasRaw));
          stdin.pause();
          stdin.removeListener('data', onData);
          stdout.write('\n');
          resolve(pass);
          return;
        }
        if (ch === '\u0003') {
          stdin.setRawMode(Boolean(wasRaw));
          stdin.pause();
          stdin.removeListener('data', onData);
          stdout.write('\n');
          reject(new Error('cancelled'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (pass.length > 0) {
            pass = pass.slice(0, -1);
            stdout.write('\b \b');
          }
          continue;
        }
        pass += ch;
        stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

function splitShellArgs(line) {
  const out = [];
  let cur = '';
  let quote = null;
  let esc = false;
  for (const ch of line.trim()) {
    if (esc) { cur += ch; esc = false; continue; }
    if (ch === '\\' && quote !== "'") { esc = true; continue; }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function parseMiniFlags(tokens) {
  const opts = {};
  const pos = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.startsWith('--')) {
      const k = t.slice(2);
      const next = tokens[i + 1];
      if (!next || next.startsWith('--')) opts[k] = true;
      else { opts[k] = next; i++; }
    } else {
      pos.push(t);
    }
  }
  return { opts, pos };
}

function renderSubsBar(subs) {
  return subs.map((s) => {
    const icon = s.authenticated
      ? (s.wired ? `${C.green}●${C.reset}` : `${C.yellow}◐${C.reset}`)
      : `${C.red}○${C.reset}`;
    const state = !s.installed ? 'missing' : (!s.authenticated ? 'login' : (s.wired ? 'ready' : 'unwired'));
    return `${icon} ${C.bold}${s.id}${C.reset}${C.dim}(${state})${C.reset}`;
  }).join('   ');
}

export async function renderDashboard(client) {
  const [st, ctxList, hfList] = await Promise.all([
    client.getStatus(),
    client.listContexts({ page: 1, limit: 20, includeArchived: false }),
    client.listHandoffs({ status: 'all', limit: 20 })
  ]);
  const subs = inspectAllAgents();
  const sess = await pingSession();
  const openCnt = hfList.handoffs.filter((h) => h.status === 'open' || (h.status === 'claimed' && h.lease_expired)).length;
  const claimedCnt = hfList.handoffs.filter((h) => h.status === 'claimed' && !h.lease_expired).length;

  console.log('');
  console.log(`${C.cyan}${C.bold}=== OCTRA PRIVATE AGENT CLOUD (DEVNET) ===${C.reset}`);
  console.log(`Cloud     : ${C.bold}${st.info?.name || 'Private Agent Cloud'}${C.reset} ${C.dim}(${st.info?.description || ''})${C.reset}`);
  console.log(`Circle    : ${C.cyan}${st.circle_id}${C.reset}  ${C.dim}key_epoch=${st.meta.key_epoch}  kv=${st.meta.kv_entries} entries / ${st.meta.kv_bytes} B${C.reset}`);
  console.log(`Identity  : ${C.bold}${st.handle || 'member'}${C.reset} ${C.dim}(${st.address})${C.reset}  Balance: ${st.balance ?? '?'} OCT`);
  console.log(`Session   : ${sess ? `${C.green}daemon unlocked (${sess.ttl_remaining_sec}s TTL)${C.reset}` : `${C.yellow}in-memory shell session${C.reset}`}`);
  console.log(`Subs      : ${renderSubsBar(subs)}`);
  console.log(`State     : ${C.bold}${ctxList.contexts.length}${C.reset} contexts  |  ${C.bold}${openCnt}${C.reset} open handoffs  |  ${C.bold}${claimedCnt}${C.reset} claimed`);
  console.log(`${C.dim}Type "help" for commands, "subs" for subscriptions, "run claude|codex|kimi|agy" to launch.${C.reset}`);
  console.log('');
}

function printShellHelp() {
  console.log(`
${C.bold}Agent Cloud Terminal Commands:${C.reset}
  dashboard | status                                  Refresh live encrypted cloud overview
  subs                                                Inspect claude, codex, kimi & agy sub status
  connect <claude|codex|kimi|agy|all> [--login]       Connect subscriptions & wire MCP/skills
  disconnect <claude|codex|kimi|agy|all>              Remove cloud MCP/skill hooks

  ctx ls [--all]                                      List decrypted shared contexts
  ctx show <slot|cid>                                 Read full decrypted context
  ctx put <slot> --body "..." [--title "..."] [--tags "a,b"] [--pin]
  ctx rm <slot>                                       Archive a context slot

  handoff ls [open|claimed|done|all]                  List decrypted handoffs
  handoff show <hid>                                  Show handoff details & checkpoint timeline
  handoff new --to <agent|any> --title "..." [--summary "..."] [--body "..."] [--ctx <slot>] [--priority high]
  handoff claim <hid> [--lease 300] [--note "..."]    Claim handoff with epoch lease
  handoff note <hid> <message...>                     Append encrypted checkpoint note
  handoff done <hid> [summary...]                     Complete handoff with encrypted summary
  handoff release <hid>                               Release lease back to open

  run <claude|codex|kimi|agy> [--handoff <hid>] [--ctx <slot>] [--claim] [--print] [prompt...]
                                                      Launch connected agent with decrypted cloud context
  members                                             List authorized onchain cloud members
  passwd                                              Rotate cloud password (re-wraps all epochs + vault)
  rotate-key [revoke_addr]                            Rotate workspace key epoch & optionally revoke wallet
  clear | help | exit
`);
}

export async function startInteractiveShell({ client, cloudCliPath }) {
  await renderDashboard(client);
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: `${C.cyan}octra-cloud${C.reset}${C.dim}(ep${client.keyEpoch})${C.reset}> `
  });

  let closed = false;
  rl.on('close', () => { closed = true; });
  const safePrompt = () => {
    if (!closed) {
      rl.setPrompt(`${C.cyan}octra-cloud${C.reset}${C.dim}(ep${client.keyEpoch})${C.reset}> `);
      rl.prompt();
    }
  };

  safePrompt();
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) { safePrompt(); continue; }
    const tokens = splitShellArgs(line);
    const cmd = tokens[0].toLowerCase();
    const rest = tokens.slice(1);
    const { opts, pos } = parseMiniFlags(rest);

    try {
      if (cmd === 'exit' || cmd === 'quit' || cmd === 'q') {
        break;
      } else if (cmd === 'clear') {
        process.stdout.write('\x1b[2J\x1b[H');
        await renderDashboard(client);
      } else if (cmd === 'help' || cmd === '?') {
        printShellHelp();
      } else if (cmd === 'dashboard' || cmd === 'status') {
        await renderDashboard(client);
      } else if (cmd === 'subs') {
        const subs = inspectAllAgents();
        for (const s of subs) {
          const mark = s.authenticated ? (s.wired ? `${C.green}CONNECTED${C.reset}` : `${C.yellow}AUTH_ONLY${C.reset}`) : `${C.red}DISCONNECTED${C.reset}`;
          console.log(`  ${s.id.padEnd(7)} ${mark.padEnd(20)} [${s.wire_mode || '-'}] ${s.detail}`);
        }
      } else if (cmd === 'connect') {
        const targets = (!pos[0] || pos[0] === 'all') ? AGENT_IDS : [pos[0]];
        rl.pause();
        for (const id of targets) {
          const res = await connectAgent(id, { forceLogin: Boolean(opts.login), cloudCliPath });
          if (res.ok) console.log(`  ${C.green}✓${C.reset} ${id}: ${res.wired.detail} (${res.status.detail})`);
          else console.log(`  ${C.red}✗${C.reset} ${id}: ${res.error}`);
        }
        rl.resume();
      } else if (cmd === 'disconnect') {
        const targets = (!pos[0] || pos[0] === 'all') ? AGENT_IDS : [pos[0]];
        for (const id of targets) {
          unwireAgentIntegration(id);
          console.log(`  disconnected ${id}`);
        }
      } else if (cmd === 'ctx') {
        const sub = pos[0] || 'ls';
        if (sub === 'ls' || sub === 'list') {
          const res = await client.listContexts({ includeArchived: Boolean(opts.all) });
          if (!res.contexts.length) console.log('  (no contexts yet, create one with: ctx put project/overview --body "...")');
          for (const c of res.contexts) {
            if (c.locked) { console.log(`  #${c.cid} [LOCKED] ${c.error}`); continue; }
            const pin = c.pinned ? `${C.yellow}★${C.reset} ` : '  ';
            console.log(`${pin}#${c.cid} ${C.bold}${c.slot}${C.reset} ${C.dim}(rev ${c.rev}, by ${c.agent || 'cli'})${C.reset}: ${c.title}`);
            if (c.summary) console.log(`      ${C.dim}${c.summary.slice(0, 100)}${C.reset}`);
          }
        } else if (sub === 'show' || sub === 'get') {
          const c = await client.getContext(pos[1]);
          if (!c) console.log('  not found');
          else {
            console.log(`\n${C.bold}[${c.slot}] ${c.title}${C.reset} ${C.dim}(cid=${c.cid}, rev=${c.rev}, ep=${c.key_epoch}, sha256=${c.sha256.slice(0, 12)})${C.reset}`);
            if (c.tags?.length) console.log(`${C.dim}tags: ${c.tags.join(', ')}${C.reset}`);
            console.log('---');
            console.log(c.body);
            console.log('');
          }
        } else if (sub === 'put') {
          const slot = pos[1];
          if (!slot) throw new Error('usage: ctx put <slot> --body "..."');
          const body = opts.body ?? pos.slice(2).join(' ');
          if (!body) throw new Error('provide --body "..."');
          const r = await client.putContext({
            slot,
            title: opts.title || '',
            summary: opts.summary || '',
            body,
            tags: opts.tags ? String(opts.tags).split(',') : [],
            agent: opts.agent || 'shell',
            pin: Boolean(opts.pin),
            expectedRev: opts.rev !== undefined ? Number(opts.rev) : null
          });
          console.log(`  ${C.green}✓${C.reset} saved ${r.slot} (cid=${r.cid}, rev=${r.rev}, tx=${r.tx_hash.slice(0, 12)})`);
        } else if (sub === 'rm' || sub === 'archive') {
          const slot = pos[1];
          const cur = await client.getContext(slot);
          if (!cur) throw new Error('context not found');
          const r = await client.putContext({ slot: cur.slot, title: cur.title, body: cur.body, archive: true, expectedRev: cur.rev });
          console.log(`  ${C.yellow}✓${C.reset} archived ${cur.slot} (tx=${r.tx_hash.slice(0, 12)})`);
        } else {
          console.log('  unknown ctx subcommand (use ls, show, put, rm)');
        }
      } else if (cmd === 'handoff' || cmd === 'hf') {
        const sub = pos[0] || 'ls';
        if (sub === 'ls' || sub === 'list') {
          const res = await client.listHandoffs({ status: pos[1] || opts.status || 'all', toAgent: opts.to || '' });
          if (!res.handoffs.length) console.log('  (no handoffs yet)');
          for (const h of res.handoffs) {
            if (h.locked) { console.log(`  #${h.hid} [LOCKED] ${h.error}`); continue; }
            const stColor = h.status === 'done' ? C.green : (h.status === 'claimed' ? C.yellow : C.cyan);
            const lease = h.status === 'claimed' ? (h.lease_expired ? ' (LEASE EXPIRED)' : ` (lease -> ep ${h.lease_until})`) : '';
            console.log(`  #${h.hid} ${stColor}[${h.status}${lease}]${C.reset} ${C.bold}${h.title}${C.reset} ${C.dim}(${h.from_agent || '?'} -> ${h.to_agent}, prio=${h.priority}, notes=${h.notes})${C.reset}`);
            if (h.summary) console.log(`      ${C.dim}${h.summary.slice(0, 110)}${C.reset}`);
          }
        } else if (sub === 'show' || sub === 'get') {
          const h = await client.getHandoff(Number(pos[1]), true);
          if (!h) console.log('  not found');
          else {
            console.log(`\n${C.bold}#${h.hid} ${h.title}${C.reset} [${h.status} | ${h.priority}]`);
            console.log(`${C.dim}from: ${h.from_agent} -> to: ${h.to_agent} | ep: ${h.created} | claimer: ${h.claimer || '-'}${C.reset}`);
            if (h.summary) console.log(`Summary: ${h.summary}`);
            if (h.body) console.log(`\n${h.body}`);
            if (h.next_steps?.length) console.log(`\nNext steps:\n${h.next_steps.map((s) => `  - ${s}`).join('\n')}`);
            if (h.timeline?.length) {
              console.log('\nCheckpoints:');
              for (const n of h.timeline) console.log(`  [#${n.seq} ${n.agent || n.author} @ ep ${n.created}] ${n.body}`);
            }
            if (h.result) console.log(`\nResult (${h.result.agent || 'agent'}): ${h.result.summary || h.result.body}`);
            console.log('');
          }
        } else if (sub === 'new' || sub === 'create') {
          const title = opts.title || pos.slice(1).join(' ');
          if (!title) throw new Error('provide --title "..."');
          const r = await client.createHandoff({
            fromAgent: opts.from || 'shell',
            toAgent: opts.to || 'any',
            title,
            summary: opts.summary || '',
            body: opts.body || '',
            nextSteps: opts.next ? String(opts.next).split('|') : [],
            refs: opts.refs ? String(opts.refs).split(',') : [],
            ctxSlot: opts.ctx || '',
            priority: opts.priority || 'normal'
          });
          console.log(`  ${C.green}✓${C.reset} created handoff #${r.hid} (tx=${r.tx_hash.slice(0, 12)})`);
        } else if (sub === 'claim') {
          const r = await client.claimHandoff(Number(pos[1]), {
            lease: Number(opts.lease || 300),
            agent: opts.agent || 'shell',
            note: opts.note || ''
          });
          console.log(`  ${C.green}✓${C.reset} claimed #${r.hid} until epoch ${r.lease_until} (tx=${r.tx_hash.slice(0, 12)})`);
        } else if (sub === 'note') {
          const hid = Number(pos[1]);
          const body = opts.body || pos.slice(2).join(' ');
          const r = await client.addHandoffNote(hid, { agent: opts.agent || 'shell', body });
          console.log(`  ${C.green}✓${C.reset} added checkpoint #${r.seq} to handoff #${r.hid} (tx=${r.tx_hash.slice(0, 12)})`);
        } else if (sub === 'done' || sub === 'release' || sub === 'cancel') {
          const hid = Number(pos[1]);
          const summary = opts.summary || pos.slice(2).join(' ');
          const target = sub === 'cancel' ? 'cancelled' : sub;
          const r = await client.updateHandoffStatus(hid, target, { agent: opts.agent || 'shell', summary, body: opts.body || '' });
          console.log(`  ${C.green}✓${C.reset} handoff #${r.hid} -> ${r.status} (tx=${r.tx_hash.slice(0, 12)})`);
        } else {
          console.log('  unknown handoff subcommand (use ls, show, new, claim, note, done, release, cancel)');
        }
      } else if (cmd === 'run') {
        const agentId = pos[0];
        if (!AGENT_IDS.includes(agentId)) throw new Error(`choose agent: ${AGENT_IDS.join(' | ')}`);
        const prompt = opts.prompt || pos.slice(1).join(' ');
        rl.pause();
        const res = await launchAgent(agentId, {
          client,
          handoffId: opts.handoff ? Number(opts.handoff) : null,
          ctxSlots: opts.ctx ? String(opts.ctx).split(',') : [],
          prompt,
          printMode: Boolean(opts.print),
          claim: Boolean(opts.claim),
          cloudCliPath
        });
        if (opts.print) {
          if (res.stdout) console.log(res.stdout);
          if (res.stderr) console.error(res.stderr);
        }
        rl.resume();
      } else if (cmd === 'members') {
        const res = await client.listMembers();
        for (const m of res.members) {
          const badge = m.allowed ? `${C.green}ALLOW${C.reset}` : `${C.red}REVOKED${C.reset}`;
          console.log(`  ${m.addr} ${badge} role=${m.role} writes=${m.writes} handle=${m.handle || '-'} label=${m.profile?.label || '-'}`);
        }
      } else if (cmd === 'passwd') {
        rl.pause();
        const p1 = await promptPassword('New cloud password (12+ chars): ');
        const p2 = await promptPassword('Confirm new password: ');
        if (p1 !== p2) throw new Error('passwords do not match');
        const r = await client.changePassword(p1);
        console.log(`  ${C.green}✓${C.reset} password rotated (${r.rewrapped_epochs} epochs re-wrapped, tx=${r.tx_hash.slice(0, 12)})`);
        rl.resume();
      } else if (cmd === 'rotate-key') {
        const rev = pos[0] || '';
        const r = await client.rotateKeyEpoch({ revokeAddr: rev });
        console.log(`  ${C.green}✓${C.reset} rotated to key_epoch=${r.key_epoch} (revoked=${r.revoked || 'none'}, tx=${r.tx_hash.slice(0, 12)})`);
        rl.setPrompt(`${C.cyan}octra-cloud${C.reset}${C.dim}(ep${client.keyEpoch})${C.reset}> `);
      } else if (cmd === 'use') {
        const nextCircle = pos[0];
        if (!nextCircle) throw new Error('usage: use <circle_id>');
        rl.pause();
        const pw = await promptPassword('Cloud password: ');
        const cfg = loadLocalConfig();
        const nextClient = await AgentCloudClient.unlock({ rpcUrl: client.rpcUrl, circleId: nextCircle, password: pw });
        Object.assign(client, nextClient);
        saveLocalConfig({ ...cfg, circle_id: client.circleId, rpc_url: client.rpcUrl, handle: client.handle });
        rl.resume();
        await renderDashboard(client);
      } else {
        console.log(`  unknown command "${cmd}" (type "help")`);
      }
    } catch (err) {
      console.error(`  ${C.red}error:${C.reset} ${err.message || err}`);
      if (!closed && rl.paused) rl.resume();
    }
    safePrompt();
  }
  if (!closed) rl.close();
}
