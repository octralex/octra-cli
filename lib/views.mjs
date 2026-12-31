import { adapterAccessPolicy, describeAccessScope } from './access.mjs';
import { center, clean, CURSOR, fit, inputLine, inputRows, pad, plain, space, width, wrap } from './terminal.mjs';
import { transferLabel, walletTransactions } from './history.mjs';
import { isLocalOnlyContext, isLocalOnlyHandoff } from './client.mjs';
import { isLoopbackUrl } from './local-model.mjs';
import { mcpToolCount } from './mcp.mjs';
import { estimateContextStatus } from './models.mjs';
import { brand, short, spinner } from './portal.mjs';
import { extractDoneWhen, jobLifecycleLabel } from './resume.mjs';
import {
  agentName, agentState, balance, chainName, connected, current, describe, encryptedBalanceText, findItems, handle, handoffStatus,
  jumpList, newActions, nextAction, openWork, pending, policies, proposalTitle, readyAgents, relatedRequests, reviewFields, sectionItems, sections, tokenAmount
} from './workspace.mjs';
import { conversationRows, desktop } from './desktop.mjs';
import { agentBadge, blank, clamp, frameHeading, keys, optionRows, pair, stateMark } from './view-parts.mjs';
export { optionRows };

function header(app, t, w, h) {
  const network = clean(app.network);
  const tag = network ? (t.depth ? t.badge(' ' + network + ' ') : '[' + network + ']') : '';
  const label = clean(app.workspace || app.status?.info?.name || app.status?.handle);
  const id = app.status?.circle_id;
  const epoch = app.status?.meta?.key_epoch;
  const privacy = !app.demo && app.privacyClass ? clean(app.privacyClass) : '';
  const pubMoney = app.status?.balance != null ? t.mint(clean(app.status.balance) + ' OCT') : '';
  const encText = encryptedBalanceText(app);
  const dualMoney = encText ? (pubMoney || t.muted('OCT unavailable')) + ' ' + t.muted(t.dot + ' ' + encText) : pubMoney;
  const ttl = app.session?.ttl_remaining_sec;
  const session = app.demo ? t.title(w >= 62 ? 'offline preview' : 'preview') :
    app.session ? t.muted(ttl == null ? 'unlocked' : Math.ceil(ttl / 60) + 'm') :
      app.errors.approvals ? t.gold('locked') : '';
  const activeId = app.activeAgent || (app.localModel ? 'local' : app.computeModel ? 'onchain' : '');
  const ctxStat = activeId && activeId !== 'onchain' ? estimateContextStatus(app, activeId) : null;
  const activeLabel = activeId === 'onchain' ? '@onchain'
    : activeId === 'local' ? 'local' + (app.localModel?.label ? ' ' + t.dot + ' ' + clean(app.localModel.label) : '')
    : activeId ? agentName(activeId, app.customAgents) : '';
  const modelTag = ctxStat?.shortModel ? t.muted(ctxStat.shortModel + ' ~' + ctxStat.pctLeft + '% left') : '';
  const route = activeLabel
    ? (app.runs.has(activeId) ? t.gold(t.half + ' ' + activeLabel) : t.title(t.arrow + ' ' + activeLabel))
    : '';
  const name = t.title(t.clip(label, w >= 120 ? 26 : 16));
  const circle = app.demo ? '' : id ? t.muted(short(id, 8, 5, t.more)) : '';
  const ep = app.demo || epoch == null ? '' : t.muted('ep' + clean(epoch));
  const priv = privacy ? t.muted(privacy) : '';
  const join = values => values.filter(Boolean).join('  ');
  const left = [
    join([brand(t), tag, name, circle, priv, ep]),
    join([brand(t), tag, name, circle, ep]),
    join([brand(t), tag, name]), join([brand(t), tag]), brand(t), t.title('octra')
  ];
  const compact = activeId ? t.title('@' + handle(activeId)) : '';
  const right = [
    join([dualMoney, route, modelTag, session]),
    join([dualMoney, route, session]),
    join([dualMoney, compact, session]),
    join([dualMoney, session]),
    dualMoney,
    join([pubMoney, session]),
    pubMoney || session,
    ''
  ];
  const chosen = [[0, 0], [1, 0], [1, 1], [2, 1], [2, 2], [3, 1], [3, 2], [3, 3], [4, 3],
    [5, 3], [3, 4], [4, 4], [5, 4], [3, 5], [4, 5], [5, 6], [5, 7]]
    .find(([a, b]) => width(left[a]) + width(right[b]) <= w - 2) || [5, 7];
  const top = pair(t, left[chosen[0]], right[chosen[1]], w);
  const pendingCount = pending(app).length;
  const nav = (numbers, gap, counts = false) => sections.map((name, i) => {
    const total = name === 'approvals' ? pendingCount :
      counts && !app.loading && !app.errors[name] && name !== 'home' ? (
        name === 'agents' ? readyAgents(app).length + '/' + sectionItems(app, 'agents').length :
          name === 'handoffs' ? openWork(app).length : app[name].length
      ) : null;
    const suffix = total != null && (name !== 'approvals' || pendingCount) ? ' (' + total + ')' : '';
    const text = (numbers ? (i + 1) + ' ' : '') + name;
    const dense = gap === 1;
    if (app.tab === name) return dense && t.depth ? t.focus(text + suffix) : t.active(text + suffix);
    const label = t.muted(text) + (name === 'approvals' ? t.gold : t.muted)(suffix);
    return dense ? label : ' ' + label + ' ';
  }).join(space(gap === 1 ? 1 : gap - 2));
  let tabs = nav(true, 4, true);
  if (width(tabs) > w) tabs = nav(true, 3);
  if (width(tabs) > w) tabs = nav(true, 2);
  if (width(tabs) > w) tabs = nav(true, 1);
  if (width(tabs) > w) tabs = nav(false, 2);
  if (width(tabs) > w) tabs = nav(false, 1);
  if (width(tabs) > w) {
    const i = sections.indexOf(app.tab), n = sections.length;
    const section = k => t.muted((k + 1) + ' ' + sections[k]);
    tabs = (w >= 43 ? section((i + n - 1) % n) + '  ' : '') +
      t.active((i + 1) + ' ' + app.tab) + (w >= 29 ? '  ' + section((i + 1) % n) : '');
    tabs = pair(t, tabs, t.muted(i + 1 + '/' + n), w);
  }
  return [...(h >= 27 ? [''] : []), top, ...(h >= 26 ? [''] : []), tabs, ...(h >= 12 ? [t.rule(w)] : [])];
}

function bottom(app, t, w, menuVisible) {
  const pointer = ['ctrl+t', app.mouse ? 'select text' : 'mouse'];
  if (app.busy) return fit(spinner(t, app.spin) + ' ' + t.sky(clean(app.busy)), w);
  if (app.toast) return t.clip((app.toast.err ? t.rose('! ') : t.mint(t.tick + ' ')) + clean(app.toast.text), w);
  if (app.tab === 'home') {
    if (app.runs.size && !app.input.text) return pair(t, t.mint(t.mark + ' working  ') +
      [...app.runs.keys()].map(id => agentName(id, app.customAgents)).join(', '), t.muted('3 agents  /  7 approvals'), w);
    if (jumpList(app).length) return keys(t, w, [[t.keys, 'choose'], ['tab', 'complete'], ['enter', app.input.text[0] === '@' ? 'switch' : 'use'], ['esc', 'clear']]);
    const drafting = Boolean(app.input.text);
    const expanded = !app.showOverview;
    const issues = Object.keys(app.errors).filter(tab => tab !== 'approvals');
    if (issues.length && !drafting) return pair(t, t.gold('! ' + clean(issues.join(', ')) + ' unavailable'), t.sky('/refresh') + t.muted(' retry'), w);
    const initial = nextAction(app);
    const enter = expanded ? 'chat actions' : initial.create ? 'new handoff' : initial.action;
    const shortcut = app.input.text.startsWith('/');
    const canCycle = readyAgents(app).length > 1;
    const history = expanded && app.history.length > 0;
    if (drafting) return keys(t, w, [
      ['enter', shortcut ? 'run' : 'submit'], ['esc', 'clear draft'],
      ['ctrl+o', expanded ? 'desktop' : 'expand chat'],
      canCycle && !shortcut && !app.input.text.startsWith('@') && ['alt+' + t.keys, 'agent'],
      app.history.length && [t.keys, 'history'], ['tab', 'views'], pointer
    ]);
    const esc = app.scroll > 0 ? 'latest' : expanded ? 'desktop' : app.feed.length ? 'expand chat' : '';
    return keys(t, w, [
      app.scroll > 0 && ['esc', 'latest'],
      w >= 38 && ['enter', enter],
      !app.scroll && esc && ['esc', esc],
      [t.tabs, 'views'],
      canCycle && [history ? 'alt+' + t.keys : t.keys, 'agent'],
      history && [t.keys, 'history'],
      !canCycle && ['@', 'agent'],
      ['/', 'commands'],
      app.feed.length && ['ctrl+n', 'new chat'],
      app.maxScroll > 0 && ['pgup/dn', 'scroll'],
      !menuVisible && ['ctrl+k', 'find'], !menuVisible && ['?', 'help'], pointer
    ]);
  }
  const action = newActions[app.tab];
  if (app.errors[app.tab]) return keys(t, w, [['r', 'retry'], ['esc', 'home'], ['ctrl+k', 'find']]);
  const tabList = sectionItems(app, app.tab);
  const onAdd = Boolean(action && !app.loading && tabList.length > 0 && (app.cursor[app.tab] || 0) === tabList.length);
  if (onAdd) return keys(t, w, [['enter', action], [t.keys, 'move'], ['esc', 'home'], ['tab', 'views'], ['q', 'quit']]);
  if (!current(app)) return keys(t, w, [action && ['enter', action], ['esc', 'home'], ['r', 'refresh'], ['ctrl+k', 'find']]);
  if (w < 38) return keys(t, w, [['enter', 'open'], ['esc', 'back'], action && ['n', 'new']]);
  return keys(t, w, [[t.keys, 'move'], ['enter', app.tab === 'approvals' ? 'review' : 'actions'],
    relatedRequests(app).length && ['a', 'approvals'], action && ['n', action], ['esc', 'home'], ['ctrl+k', 'find'], ['tab', 'views'], ['r', 'refresh'],
    app.maxScroll > 0 && ['pgup/dn', 'scroll'], ['q', 'quit'], pointer]);
}


export function fieldRows(t, rows, w) {
  const out = [];
  for (const row of rows) {
    const [label, value] = row;
    if (row.length === 1) {
      if (out.length) out.push('');
      out.push(frameHeading(t, label, '', w));
      continue;
    }
    if (value == null || value === '') continue;
    const name = clean(label);
    const val = typeof value === 'object' ? JSON.stringify(value) : String(value);
    const ink = ['simulation', 'funds check'].includes(label) ? (value === 'passed' ? t.mint : t.gold) :
      ['balance', 'public balance'].includes(label) && /^[\d.]+ /.test(val) ? t.mint : s => s;
    const left = w < 40 || width(name) >= 15 || (width(val) > w - 16 && ['address', 'from', 'to', 'circle', 'receipt', 'certificate', 'request ID', 'graph root', 'model root', 'program root', 'executor root'].includes(label)) ? 0 : 16;
    const exact = ['address', 'from', 'to', 'circle', 'message', 'call data', 'payload', 'receipt', 'arguments', 'value', 'graph root', 'model root', 'program root', 'executor root', 'pinned set', 'request ID', 'certificate'].includes(label);
    const lines = wrap(val, w - left, exact);
    if (!left) out.push(t.muted(name));
    lines.forEach((line, i) => out.push((left ? t.muted(pad(i ? '' : name, left)) : '') + ink(line)));
  }
  return out;
}

export function detailLines(app, t, o, w) {
  const out = [];
  const fields = (...rows) => out.push(...fieldRows(t, rows, w));
  const para = s => { if (s) out.push('', ...wrap(s, w)); };
  const title = label => out.push(...wrap(label, w).map(t.title), t.rule(w));
  if (o.locked && ['wallets', 'secrets'].includes(app.tab)) {
    return [t.gold('locked / unverified'), ...wrap('This record needs the original owner. Keep it out of agent prompts. Run octra security for recovery steps.', w)];
  }
  if (o.locked) return [t.gold('locked'), ...wrap('this record could not be opened with your current keys.', w)];
  switch (app.tab) {
    case 'agents': {
      const run = app.runs.has(o.id);
      const label = agentName(o.id, app.customAgents), state = run ? 'working' : agentState(o);
      const icon = stateMark(t, o, run);
      const tone = run || !connected(o) ? t.gold : t.mint;
      const stateLabel = icon + ' ' + tone(state);
      if (width(label + stateLabel) + 3 <= w) out.push(t.title(label) + '   ' + stateLabel);
      else out.push(t.title(label), stateLabel);
      out.push(t.rule(w));
      if (o.checking) break;
      const target = '@' + handle(o.id);
      if (o.modelRoute) {
        const local = o.id === 'local';
        const config = local ? app.localModel : app.computeModel;
        const command = local ? '/model local' : '/model';
        fields(['command', target], ['settings', command]);
        if (!config) {
          para(local ? 'connect ollama, LM studio, llama.cpp, or MLX to keep sensitive prompts off cloud providers.' :
            'private onchain models on octra resource compute are coming soon. press enter for devnet preview configuration.');
          out.push('', ...wrap(local ? 'press enter to set up @local.' : 'status: coming soon (devnet preview available under enter).', w).map(local ? t.mint : t.gold));
          break;
        }
        fields(['model', config.label || config.model],
          ['recipient', app.activeAgent === o.id ? 'active' : 'available']);
        if (local) {
          const ctxStat = estimateContextStatus(app, 'local');
          fields(['endpoint', config.url], ['context', '~' + ctxStat.pctLeft + '% remaining'], ['tool rounds', String(config.max_tool_rounds ?? 8)]);
          para(isLoopbackUrl(config.url) ? 'prompts go to a model endpoint on this machine.' :
            'this endpoint is remote. it receives your prompts and any workspace context included in the request.');
        } else fields(['status', 'coming soon (devnet preview)'], ['circle', config.circle_id], ['method', config.method_name], ['fee cap', config.fee_cap]);
        const requests = relatedRequests(app, 'agents', o);
        if (requests.length) fields(['approvals', requests.map(p => '#' + p.id + '  ' + proposalTitle(p)).join('\n')]);
        const cue = run ? 'press enter to stop this prompt.' : 'press enter for actions or use ' + target + ' on home.';
        out.push('', ...wrap(cue, w).map(t.mint));
        break;
      }
      const ctxStat = estimateContextStatus(app, o.id);
      const mode = o.custom ? (o.manifest?.type || 'cli') + (o.manifest?.mcp ? ' + MCP' : '')
        : o.id === 'kimi' ? 'skill + CLI' : 'MCP ' + t.dot + ' ' + mcpToolCount + ' tools';
      const pol = adapterAccessPolicy(o.id, app.customAgents || []);
      const scopeText = describeAccessScope({
        agentId: o.id,
        customAgents: app.customAgents || [],
        folderGrant: app.folderGrant || null,
        allowUnrestricted: Boolean(app.unrestrictedAgents?.has?.(o.id))
      });
      fields(['command', target], ['scope', scopeText + (pol.circleOnlySupported ? ' (enforced)' : '')],
        ['model', ctxStat.model + ' (/model to change)'], ['context', '~' + ctxStat.pctLeft + '% remaining (~' + Math.round(ctxStat.window / 1000) + 'k window)'],
        ['binary', o.bin], ['account', o.authenticated && o.detail || ''],
        [o.wired ? 'connection' : 'connect via', mode], ['recipient', app.activeAgent === o.id ? 'active' : o.authenticated ? 'available' : 'unavailable']);
      if (o.custom && o.manifest?.menu_actions?.length) {
        fields(['custom actions', o.manifest.menu_actions.map(x => x.label).join(', ')]);
      }
      if (!o.installed) {
        para('install ' + label + ' on this machine, then refresh with r.');
        break;
      }
      if (!connected(o) && !o.custom) {
        para(o.authenticated ? 'press enter and choose connect to link this circle.' : 'sign in to ' + label + ' and reconnect from this list.');
        break;
      }
      const tasks = openWork(app).filter(h => h.to_agent === o.id || h.to_agent === 'any');
      const queue = relatedRequests(app, 'agents', o);
      if (queue.length || tasks.length) {
        out.push('', t.title('open work'));
        if (queue.length) fields(['approvals', queue.map(p => '#' + p.id + '  ' + proposalTitle(p)).join('\n')]);
        if (tasks.length) fields(['handoffs', tasks.map(h => '#' + h.hid + '  ' + h.title).join('\n')]);
      }
      if (!app.errors.approvals || app.demo) {
        const readable = app.secrets.filter(s => s.policy === 'agent-readable').length;
        out.push('', t.title('circle access'));
        fields(['memory', 'shared notes, shared chat, and handoffs'],
          ['secrets', app.errors.secrets || app.loading ? 'open secrets to check access' :
            readable ? readable + ' marked agent-readable' : 'no agent-readable values'],
          ['owner review', 'transfers, signatures and compute quotes']);
      } else para('agent session unavailable. run octra unlock to reconnect.');
      const cue = run ? 'stop the current prompt from actions.' : 'press enter for actions, /model to change tier, or type ' + target + ' on home.';
      out.push('', ...wrap(cue, w).map(t.mint));
      break;
    }
    case 'wallets': {
      title(o.name);
      const walletFields = [
        ['public balance', balance(app, o) || app.balances.get(o.name)?.error || 'enter to check'],
        o.is_primary ? ['encrypted', encryptedBalanceText(app).replace(/^enc /, '')] : null,
        o.is_primary && app.stealthOutputs?.length ? ['stealth', app.stealthOutputs.length + ' claimable (/claim)'] : null,
        ['network', chainName(o.chain)],
        ['access', o.is_primary ? 'primary signer' : o.has_signer ? 'signer' : 'watch only'],
        ['address', o.address]
      ].filter(Boolean);
      fields(...walletFields);
      if (o.is_primary) para('pays for circle writes. use /encrypt, /decrypt, /stealth, /claim for private OCT.');
      else para(o.description);
      const requests = relatedRequests(app, 'wallets', o);
      if (requests.length) {
        out.push('', t.title('waiting for approval'));
        for (const p of requests) fields(['#' + p.id, agentName(p.agent) + ' ' + t.next + ' ' + proposalTitle(p)]);
        out.push('', ...wrap('press a to review ' + (requests.length === 1 ? 'this request.' : 'the first request.'), w).map(t.mint));
      }
      const result = app.tokens.get(o.name);
      if (result?.unavailable_programs?.length) para('partial token balances. choose check tokens to retry.');
      if (result?.tokens?.length) para(result.tokens.map(x => tokenAmount(x) + '  ' + (x.symbol || x.mint || x.contract)).join('\n'));
      else if (result && !result.unavailable_programs?.length) para('no tokens found.');
      const hist = app.txHistory?.get(o.name);
      out.push('', t.title('recent transactions'));
      if (hist?.loading) {
        out.push(t.muted('loading transaction history...'));
      } else if (hist?.error) {
        out.push(...wrap(hist.error, w).map(t.gold));
        out.push(...wrap('open transaction history to retry.', w).map(t.muted));
      } else {
        const rows = walletTransactions(o, hist, app);
        for (const tx of rows.slice(0, 6)) {
          const dir = tx.direction === 'in' ? t.mint('in') : tx.direction === 'out' ? t.gold('out') : t.sky(tx.direction || 'tx');
          const label = [dir, clean(transferLabel(tx))].filter(Boolean).join(' ');
          const location = tx.epoch != null ? 'ep' + tx.epoch : tx.block != null ? '#' + tx.block : tx.slot != null ? 'slot ' + tx.slot : '';
          const tag = tx.status === 'failed' ? t.rose('failed') : t.muted(clean(location || tx.status || ''));
          const hash = tx.hash ? short(tx.hash, 8, 6, t.more) : '';
          const suffix = hash && width(label + hash + tag) + 5 <= w ? '  ' + t.muted(hash) : '';
          if (width(label) + width(tag) + 2 <= w) out.push(pair(t, label + suffix, tag, w));
          else {
            out.push(pair(t, dir, tag, w));
            const amount = transferLabel(tx);
            if (amount) out.push(...wrap(amount, w));
          }
        }
        if (hist?.nonce != null) out.push(t.muted('outbound txs onchain: ' + hist.nonce));
        if (hist?.note) out.push(...wrap(hist.note, w).map(t.muted));
        else if (hist && !rows.length) out.push(t.muted('no transactions yet'));
        out.push(...wrap('press enter for transaction history.', w).map(t.muted));
        if (hist?.explorer_url) out.push(t.sky(t.clip(hist.explorer_url, w)));
      }
      break;
    }
    case 'secrets':
      title(o.name);
      fields(['access', o.policy], ['value', t.mask.repeat(8)], ['revision', o.rev], ['variables', o.env_keys?.join(', ')]);
      para(policies[o.policy]); para(o.description);
      if (o.policy === 'env-only') para('octra exec --secret ' + o.name + ' -- <command>');
      break;
    case 'memory': {
      const localOnly = isLocalOnlyContext(o);
      title(o.title || o.slot);
      fields(['slot', o.slot], ['visibility', localOnly ? 'local-only (you and @local)' : 'shared across connected agents'],
        ['revision', o.rev], ['tags', o.tags?.join(', ')]);
      para(o.body);
      break;
    }
    case 'handoffs': {
      const full = app.details.get(o.hid) || o;
      const localOnly = isLocalOnlyHandoff(full) || isLocalOnlyHandoff(o);
      const st = handoffStatus(o);
      const review = app.handoffReviews?.[String(o.hid)] || null;
      const reviewed = review?.status === 'reviewed';
      const doneWhen = extractDoneWhen(full);
      const stage = st === 'done'
        ? (reviewed ? 'open -> claimed -> agent reported done -> [reviewed by you]' : 'open -> claimed -> [agent reported done] -> reviewed by you')
        : st === 'claimed' ? 'open -> [claimed] -> agent reported done -> reviewed by you'
        : st === 'cancelled' ? '[cancelled]'
        : '[open] -> claimed -> agent reported done -> reviewed by you';
      title('#' + o.hid + '  ' + (full.title || 'handoff'));
      fields(['pipeline', stage],
        ['stage', jobLifecycleLabel(o, review)],
        ['route', agentName(o.from_agent, app.customAgents) + ' ' + t.next + ' ' + agentName(o.to_agent, app.customAgents)],
        ['visibility', localOnly ? 'local-only (you and @local)' : 'shared'],
        ['priority', o.priority || 'normal'],
        ['done when', doneWhen],
        ['memory', full.ctx_slots?.map(slot => slot.startsWith('records/handoffs/') ? 'original markdown' : slot).join(', ')],
        ['your review', reviewed ? (review.note ? 'reviewed: ' + review.note : 'reviewed on this device') : (st === 'done' ? 'pending your review (local sign-off; does not sign wallet txs)' : '')]);
      para(full.summary);
      if (full.body !== full.summary) para(full.body);
      para(full.next_steps?.join('\n'));
      for (const n of full.timeline || []) para(n.locked ? 'locked note' : agentName(n.agent, app.customAgents) + '  ' + n.body);
      para(full.result?.summary);
      const cue = st === 'open' || st === 'claim expired'
        ? 'press enter -> run now to claim & execute with ' + agentName(o.to_agent, app.customAgents) + '.'
        : st === 'claimed'
          ? 'press enter to continue with an agent, add a checkpoint, or mark agent reported done.'
          : st === 'done' && !reviewed
            ? 'reply text alone does not prove completion. press enter to review evidence and mark reviewed by you.'
            : '';
      if (cue) out.push('', ...wrap(cue, w).map(t.mint));
      break;
    }
    case 'approvals':
      title('#' + o.id + '  ' + o.status);
      fields(...reviewFields(o));
      break;
  }
  return out;
}

const emptyMessages = {
  agents: 'register any CLI or openai-compatible runtime via ~/.octra/agents/<id>.json.',
  memory: 'find decisions, questions and notes with /records.',
  handoffs: 'assign a task or import markdown with /handoffs import.',
  wallets: 'add a signer or watch an address.',
  secrets: 'store a value and choose who can read it.',
  approvals: 'requests for transfers, signatures and compute quotes will appear here.'
};

function browse(app, t, w, h) {
  const tab = app.tab, index = app.cursor[tab] || 0;
  const list = sectionItems(app), item = current(app);
  const action = newActions[tab];
  const hasAdd = Boolean(action && !app.errors[tab] && !app.loading && list.length > 0);
  const onAdd = hasAdd && index === list.length;
  const totalRows = list.length + (hasAdd ? 1 : 0);
  const count = list.length ? (onAdd ? 'new' : (index + 1) + '/' + list.length) : '';
  if (app.errors[tab] || (!item && !onAdd)) {
    const failure = app.errors[tab];
    const label = failure ? 'could not load ' + tab : app.loading ? 'loading ' + tab : 'no ' + tab + ' yet';
    const copy = failure || (app.loading ? '' : emptyMessages[tab] || '');
    const cue = failure ? 'r  retry' : action && !app.loading ? 'enter / n  ' + action : '';
    const block = [center((failure ? t.gold('!') : t.iris(t.small)) + '  ' + t.title(label), w), '',
      ...wrap(copy, Math.min(w, 50)).map(s => center(t.muted(s), w)), ...(cue ? ['', center(t.sky(cue), w)] : [])];
    return [...blank(Math.floor((h - block.length) / 2)), ...block].slice(0, h);
  }
  const split = w >= 69 && h >= 7;
  const gutter = w < 86 ? 1 : 2;
  const lw = split ? clamp(Math.floor(w * 0.34), 25, 43) : w;
  const rw = split ? w - lw - (2 * gutter + 1) : w;
  const leftHeight = split ? h : h < 7 ? 1 : Math.min(5, Math.floor(h / 3));
  const twoLines = split && h >= 11 && !['agents', 'secrets'].includes(tab);
  const stride = twoLines ? (h >= totalRows * 3 + 2 ? 3 : 2) : 1;
  const slotCount = Math.max(1, Math.floor((leftHeight - (split ? 2 : 0)) / stride));
  const first = clamp(index - Math.floor(slotCount / 2), 0, Math.max(0, totalRows - slotCount));
  const left = split ? [pair(t, t.title(tab), t.muted(count), lw), t.rule(lw)] : [];
  for (let n = first; n < Math.min(first + slotCount, totalRows); n++) {
    const on = n === index;
    const lead = (on ? t.arrow : ' ') + ' ';
    if (hasAdd && n === list.length) {
      const addLabel = '+ ' + action;
      const line = pair(t, lead + addLabel, on ? '' : t.muted('n'), lw - 1, 1);
      left.push(on ? t.focus(pad(line, lw)) : t.sky(line));
      if (twoLines) left.push('');
      if (stride === 3) left.push('');
      continue;
    }
    const row = list[n];
    const [title, sub] = describe(app, tab, row);
    let label = clean(title), badge = '';
    if (tab === 'agents') {
      label = stateMark(t, row, app.runs.has(row.id)) + ' ' + label;
      badge = agentBadge(app, t, row);
    } else if (tab === 'secrets') badge = t.muted(clean(row.policy));
    else if (row.pinned) badge = t.gold('pinned');
    else if (row.is_primary) badge = t.gold('primary');
    else if (tab === 'approvals' && row.status === 'pending') badge = t.gold(t.mark);
    else if (stride === 1 && lw >= 32) badge = t.muted(t.clip(clean(sub), Math.floor(lw * 0.4)));
    if (!split && on && lw < 31) badge = t.muted(count);
    if (width(lead + label + badge) + 2 > lw && !split && lw < 23) badge = '';
    const line = pair(t, lead + label, badge, lw - 1, 1);
    left.push(on ? t.focus(pad(line, lw)) : line);
    if (twoLines) left.push('  ' + t.muted(t.clip(clean(sub), lw - 2)));
    if (stride === 3) left.push('');
  }
  const rh = split ? h : h - left.length - 1;
  const lines = onAdd
    ? [t.title('+ ' + action), t.rule(rw), '', ...wrap(emptyMessages[tab] || '', rw), '', t.mint('press enter to ' + action + '.')]
    : detailLines(app, t, item, rw);
  const canScroll = lines.length > rh && rh > 1;
  const visible = Math.max(0, rh - Number(canScroll));
  app.pageSize = visible;
  app.maxScroll = Math.max(0, lines.length - visible);
  const offset = app.scroll = clamp(app.scroll, 0, app.maxScroll);
  const detail = lines.slice(offset, offset + visible);
  if (canScroll) detail.push(t.muted(pair(t, 'pgup/dn', (offset + 1) + '-' + (offset + visible) + '/' + lines.length, rw)));
  if (!split) return [...left, t.rule(w), ...detail];
  const middle = space(gutter) + t.line(t.bar) + space(gutter);
  return Array.from({ length: h }, (_, i) => pad(left[i] || '', lw) + middle + (detail[i] || ''));
}

export function frame(app, t, w, h) {
  w = Math.max(1, w); h = Math.max(1, h);
  app.targets = [];
  if (w < 20 || h < 7) return [fit(brand(t), w), fit('resize to 21 x 7', w), fit('ctrl+c  quit', w)].slice(0, h);
  const home = app.tab === 'home';
  const margin = w >= 100 ? 3 : w >= 38 ? 2 : 1;
  const inner = w - 2 * margin;
  const indent = space(margin);
  let rows;
  if (app.dialog) {
    const top = h >= 22 && w >= 52 ? [header(app, t, inner, 22)[0], t.rule(inner)] : [];
    rows = [...top, ...dialogView(app, t, inner, h - top.length, !top.length)];
  } else {
    const top = header(app, t, inner, h);
    const navY = top.length - (h >= 12 ? 2 : 1);
    const nav = plain(top[navY]);
    for (const tab of sections) {
      const pos = nav.indexOf(tab);
      if (pos < 0) continue;
      const label = nav.slice(0, pos);
      const before = width(label.replace(/\d $/, ''));
      const suffix = nav.slice(pos + tab.length).match(/^ \(\d+(?:\/\d+)?\)/)?.[0] || '';
      const after = width(label + tab + suffix);
      app.targets.push({ x: margin + before, y: navY, length: after - before, tab });
    }
    const tools = keys(t, inner, [['ctrl+k', 'find'], ['?', 'help']]);
    const menuVisible = home && width(nav) + 6 + width(tools) <= inner && inner >= 100;
    if (menuVisible) {
      const x = margin + inner - width(tools);
      top[navY] = pair(t, top[navY], tools, inner);
      app.targets.push({ x, y: navY, length: 11, find: true },
        { x: margin + inner - 6, y: navY, length: 6, help: true });
    }
    const hit = (x, y, length, target) => {
      app.targets.push({ x: margin + x, y: top.length + y, length, ...target });
    };
    const gap = !home && h >= 20 ? [''] : [];
    const base = !home && h >= 12 ? [t.rule(inner)] : [];
    const inset = h >= 27 ? [''] : [];
    const rest = h - top.length - base.length - gap.length - inset.length - 1;
    const body = home ? desktop(app, t, inner, rest, hit) : browse(app, t, inner, rest);
    rows = [...top, ...gap, ...body.slice(0, rest), ...blank(rest - body.length), ...base,
      bottom(app, t, inner, menuVisible), ...inset];
  }
  return Array.from({ length: h }, (_, i) => (rows[i] ? indent + fit(rows[i], inner) : ''));
}

export const dialogItems = (app, d) => d.type === 'find' ? findItems(app, d.field.text) : d.options || [];

function dialogView(app, t, outer, h, compact) {
  const d = app.dialog;
  const w = Math.min(78, outer);
  const items = dialogItems(app, d);
  const focus = items[d.index || 0];
  const count = items.length > 1 && d.type !== 'confirm' ? (d.index + 1) + '/' + items.length : d.step || '';
  const context = app.demo ? (w < 23 ? 'demo' : 'preview') : clean(app.network);
  const title = compact && context && d.type === 'confirm' ?
    pair(t, t.title(clean(d.title)), t.badge(' ' + context + ' '), w, 1) : frameHeading(t, d.title, count, w);
  const spacious = h >= 16;
  const top = [title, ...(spacious ? [''] : [])];
  const bottom = [], desc = [];
  if (d.description) {
    const description = wrap(d.description, w);
    if (d.type === 'confirm') desc.push(...description.map(app.demo ? t.muted : t.gold), ...(spacious ? [''] : []));
    else desc.push(...description);
  }
  if (d.fields) desc.push(...fieldRows(t, d.fields, w));
  if (d.messages?.length) desc.push('', ...conversationRows(d.messages, t, w, app.customAgents));
  if (d.error) bottom.push(t.clip(t.rose('! ' + clean(d.error)), w));
  if (d.field) {
    const lead = t.sky(t.arrow + ' ');
    const rows = d.multiline && !d.mask
      ? inputRows(t, d.field, w - 2, clamp(Math.floor(h / 3), 1, 10), d.hint)
      : [inputLine(t, d.field, w - 2, d.hint || '', d.mask)];
    const lines = [...rows.map(row => (row.includes(CURSOR) ? lead : '  ') + row), t.rule(w)];
    if (d.type === 'find') top.push(...lines);
    else {
      if (spacious) bottom.push('');
      bottom.push(...lines);
    }
  }
  if (d.type === 'confirm') {
    const buttons = items.map((o, i) => {
      const label = clean(o.label);
      return d.index === i ? t.active(label) : (o.danger ? t.rose : t.muted)(' ' + label + ' ');
    });
    if (spacious) bottom.push('');
    if (width(buttons.join('   ')) <= w) bottom.push(buttons.join('   '));
    else if (h >= 10) bottom.push(...buttons.map(s => fit(s, w)));
    else bottom.push(t.clip(buttons[d.index], w));
  }
  const canPick = ['pick', 'find'].includes(d.type);
  const instructions = d.longPick ? [[t.keys, 'choose'], ['pgup/dn', 'read'], ['enter', 'select'], ['esc', 'back']] :
    d.type === 'confirm' ? [[t.tabs, 'choose'], ['enter', 'confirm'], ['esc', 'cancel']] :
    canPick ? [[t.keys, 'choose'], ['enter', 'select'], ['esc', 'back']] :
    d.type === 'info' ? [['esc', d.messages ? 'back to chat' : 'close'], (!d.messages || desc.length > h - top.length - 4) && [t.keys, 'scroll']] :
    [['enter', 'continue'], ['esc', 'cancel'], d.multiline && ['ctrl+j', 'new line'], ['ctrl+u', 'clear']];
  if (spacious) bottom.push('');
  bottom.push(keys(t, w, instructions));
  const avail = Math.max(1, h - top.length - bottom.length - (h > 12 ? 2 : 0));
  const body = [];
  if (d.longPick && canPick) {
    const n = Math.min(items.length, Math.max(1, avail - 2));
    const room = Math.max(1, avail - n - 1);
    const lines = Math.max(1, room - (desc.length > room ? 1 : 0));
    d.maxScroll = Math.max(0, desc.length - lines);
    d.pageSize = lines;
    d.scroll = clamp(d.scroll || 0, 0, d.maxScroll);
    body.push(...desc.slice(d.scroll, d.scroll + lines).map(t.bright));
    if (d.maxScroll) {
      const more = d.review && d.index !== 0 && d.scroll < d.maxScroll;
      body.push(pair(t, t.sky(more ? 'enter  more' : 'pgup/dn'), t.muted((d.scroll + 1) + '-' + (d.scroll + lines) + '/' + desc.length), w));
    }
    if (body.length + n < avail) body.push('');
    body.push(...optionRows(t, items, d.index, w, n));
  } else if (canPick) {
    if (desc.length && avail > 3) body.push(...desc.slice(0, Math.min(3, avail - 3)).map(t.muted), '');
    const hint = focus?.hint && avail - body.length > 2 &&
      w - (w >= 54 && width(focus.label) <= 21 ? 25 : width(focus.label) + 4) < width(focus.hint);
    const hintRows = hint ? wrap(focus.hint, w).slice(0, Math.min(2, avail - body.length - 2)) : [];
    const size = Math.min(12, avail - body.length - hintRows.length - (hint ? 1 : 0));
    body.push(...optionRows(t, items, d.index, w, size));
    if (hint) body.push('', ...hintRows.map(t.muted));
  } else {
    const scroll = desc.length > avail;
    const lines = Math.max(1, avail - (scroll && avail > 1 ? 1 : 0));
    d.maxScroll = Math.max(0, desc.length - lines);
    d.pageSize = lines;
    const offset = d.scroll = clamp(d.scroll, 0, d.maxScroll);
    body.push(...desc.slice(offset, offset + lines));
    if (d.type === 'confirm' && d.review && items[d.index]?.value === true && offset < d.maxScroll) {
      bottom[bottom.length - 1] = keys(t, w, [['enter', 'read more'], ['pgup/dn', 'scroll'], ['esc', 'cancel']]);
    }
    if (scroll && avail > 1) body.push(pair(t, t.sky(d.type === 'confirm' && w > 32 ? t.keys + ' scroll' : 'pgup/dn'), t.muted((offset + 1) + '-' + (offset + lines) + '/' + desc.length), w));
  }
  const box = [...top, ...body, ...bottom];
  const left = space(Math.floor((outer - w) / 2));
  const offset = d.type === 'find' ? Math.min(Math.floor(h / 5), h - box.length) : Math.floor((h - box.length) / 2);
  return [...blank(offset), ...box.map(s => left + s)];
}
