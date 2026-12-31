import { choicesLayout, fitsScreen, geometry, page, prose, resizeNotice } from './screen-layout.mjs';
import { adapterAccessPolicy, describeAccessScope } from './access.mjs';
import { clean, CURSOR, fit, inputLine, inputRows, pad, plain, space, width, wrap } from './terminal.mjs';
import { transferLabel, walletTransactions } from './history.mjs';
import { isLocalOnlyContext, isLocalOnlyHandoff, isOutdatedCircleVersion } from './client.mjs';
import { isLoopbackUrl } from './rpc.mjs';
import { mcpToolCount } from './mcp.mjs';
import { estimateContextStatus } from './models.mjs';
import { brand, short, spinner } from './portal.mjs';
import { extractDoneWhen, jobLifecycleLabel } from './resume.mjs';
import {
  agentName, agentState, balance, chainName, connected, current, describe, encryptedBalanceText, findItems, handle, handoffStatus,
  jumpList, newActions, nextAction, openWork, pending, policies, proposalTitle, readyAgents, relatedRequests, reviewFields, sectionItems, sections, tokenAmount
} from './workspace.mjs';
import { conversationRows, desktop } from './desktop.mjs';
import { agentBadge, blank, clamp, fieldRows, keys, pair, stateMark } from './view-parts.mjs';

function headlineFor(app, t, w) {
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
  const headline = pair(t, left[chosen[0]], right[chosen[1]], w);
  const compactTag = app.demo ? t.title('demo') : network ? t.badge(' ' + network + ' ') : '';
  return compactTag && !plain(headline).includes(app.demo ? 'preview' : network)
    ? pair(t, compactTag, [dualMoney, pubMoney, t.title('octra')].find(text => text && width(text + compactTag) + 1 <= w), w, 1)
    : headline;
}

function header(app, t, w, h) {
  const top = headlineFor(app, t, w);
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
    const here = t.active((i + 1) + ' ' + app.tab);
    const prev = section((i + n - 1) % n), next = section((i + 1) % n);
    const position = t.muted(i + 1 + '/' + n);
    const around = [prev + '  ' + here + '  ' + next, here + '  ' + next, here];
    tabs = pair(t, around.find(line => width(line + position) + 2 <= w) || here, position, w);
  }
  return [...(h >= 27 ? [''] : []), top, ...(h >= 26 ? [''] : []), tabs, ...(h >= 12 ? [t.rule(w)] : [])];
}

function bottom(app, t, w, menuVisible) {
  const pointer = ['ctrl+t', app.mouse ? 'select text' : 'mouse'];
  if (app.busy) return fit(spinner(t, app.spin) + ' ' + t.sky(clean(app.busy)), w);
  if (app.toast) return t.clip((app.toast.err ? t.rose('! ') : t.mint(t.tick + ' ')) + clean(app.toast.text), w);
  if (app.tab === 'home') {
    if (app.runs.size && !app.input.text) return pair(t, t.mint(t.mark + ' working  ') +
      [...app.runs.keys()].map(id => agentName(id, app.customAgents)).join(', '), t.muted('agents [3]  /  approvals [7]'), w);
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
  const action = !app.loading && newActions[app.tab];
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


export function detailLines(app, t, o, w) {
  const out = [];
  const fields = (...rows) => out.push(...fieldRows(t, rows, w));
  const para = s => { if (s) out.push('', ...prose(s, w)); };
  const title = label => out.push(...wrap(label, w).map(t.title), t.rule(w));
  if (o.locked && ['wallets', 'secrets'].includes(app.tab)) {
    const isOwner = Boolean(app.status?.address && app.status?.meta?.owner === app.status.address);
    const outdated = isOutdatedCircleVersion(app.status?.meta?.version);
    const msg = isOwner
      ? (outdated
        ? 'this legacy record needs the circle owner. upgrade your circle with /upgrade, then press enter here to migrate it into the owner vault. keep it out of agent prompts.'
        : 'this legacy record needs the circle owner. press enter to migrate it into the owner vault (or run octra security). keep it out of agent prompts.')
      : 'this record needs the original circle owner. keep it out of agent prompts. run octra security for recovery steps.';
    return [...wrap('locked / unverified', w).map(t.gold), ...wrap(msg, w)];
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
        if (hist?.explorer_url) out.push(...wrap(hist.explorer_url, w, true).map(t.sky));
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
        ['your review', reviewed ? (review.note ? 'reviewed: ' + review.note : 'reviewed on this device') : (st === 'done' ? 'pending your review (local sign-off, does not sign wallet txs)' : '')]);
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
  return out.flatMap(line => width(line) > w ? wrap(plain(line), w) : [line]);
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
    const block = [...wrap(label, w - 3).map((line, i) => (i ? '   ' : (failure ? t.gold('!') : t.iris(t.small)) + '  ') + t.title(line)),
      ...(copy ? ['', ...prose(copy, w).map(t.muted)] : []),
      ...(cue && h >= 7 ? ['', ...wrap(cue, w).map(t.sky)] : [])];
    const visible = Math.max(1, h - Number(block.length > h));
    app.pageSize = visible;
    app.maxScroll = Math.max(0, block.length - visible);
    app.scroll = clamp(app.scroll, 0, app.maxScroll);
    if (app.maxScroll) return [...block.slice(app.scroll, app.scroll + visible),
      pair(t, t.sky('pgup/dn'), t.muted((app.scroll + 1) + '-' + (app.scroll + visible) + '/' + block.length), w)];
    return block;
  }
  const split = w >= 69 && h >= 7;
  const gutter = w < 86 ? 1 : 2;
  const lw = split ? clamp(Math.floor(w * 0.34), 25, 43) : w;
  const rw = split ? w - lw - (2 * gutter + 1) : w;
  const leftHeight = split ? h : h < 7 ? 1 : Math.min(5, Math.floor(h / 3));
  const twoLines = split && h >= 11 && !['agents', 'secrets'].includes(tab);
  const itemHeight = twoLines ? 2 : 1;
  const spaced = split && h >= totalRows * (itemHeight + 1) + 2;
  const stride = itemHeight + Number(spaced);
  const slotCount = Math.max(1, Math.floor((leftHeight - (split ? 2 : 0)) / stride));
  const first = clamp(index - Math.floor(slotCount / 2), 0, Math.max(0, totalRows - slotCount));
  const left = split ? [pair(t, t.title(tab), t.muted(count), lw), t.rule(lw)] : [];
  for (let n = first; n < Math.min(first + slotCount, totalRows); n++) {
    const on = n === index;
    const lead = (on ? t.arrow : ' ') + ' ';
    if (hasAdd && n === list.length) {
      const addLabel = '+ ' + (tab === 'agents' && lw < 29 ? 'add agent' : action);
      const line = pair(t, lead + addLabel, on ? '' : t.muted('n'), lw - 1, 1);
      left.push(on ? t.focus(pad(line, lw)) : t.sky(line));
      if (twoLines) left.push('');
      if (spaced) left.push('');
      continue;
    }
    const row = list[n];
    const [title, sub] = describe(app, tab, row);
    let label = clean(title), badge = '';
    if (tab === 'agents') {
      label = stateMark(t, row, app.runs.has(row.id)) + ' ' + label;
      badge = agentBadge(app, t, row);
      if (width(lead + label + badge) + 2 > lw) badge = row.comingSoon ? t.muted('soon') : '';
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
    if (spaced) left.push('');
  }
  const rh = split ? h : h - left.length - 1;
  const lines = onAdd
    ? [...wrap('+ ' + action, rw).map(t.title), t.rule(rw), '', ...wrap(emptyMessages[tab] || '', rw), '', ...wrap('press enter to ' + action + '.', rw).map(t.mint)]
    : detailLines(app, t, item, rw);
  if (!split) {
    const selected = plain(left[index - first] || '');
    const firstLine = plain(lines[0] || '').trim();
    if (firstLine && selected.includes(firstLine) && lines.length > 1 && plain(lines[1]) === plain(t.rule(rw))) {
      lines.splice(0, 2);
      if (!lines[0]) lines.shift();
    }
    if (rh <= 5) {
      const rule = lines.indexOf(t.rule(rw));
      if (rule >= 0 && rule < 3) lines.splice(rule, 1);
    }
  }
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
  if (!fitsScreen(w, h)) return resizeNotice(w, h);
  const home = app.tab === 'home';
  const g = geometry(w, h);
  if (app.dialog) return dialogView(app, t, g);
  const { margin, inner } = g;
  const indent = space(margin);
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
  const gap = !home && g.inset ? [''] : [];
  const base = !home && h >= 12 ? [t.rule(inner)] : [];
  const inset = g.rim ? [''] : [];
  const rest = h - top.length - base.length - gap.length - inset.length - 1;
  const body = home ? desktop(app, t, inner, rest, hit) : browse(app, t, inner, rest);
  const rows = [...top, ...gap, ...body.slice(0, rest), ...blank(rest - body.length), ...base,
    bottom(app, t, inner, menuVisible), ...inset];
  return Array.from({ length: h }, (_, i) => (rows[i] ? indent + fit(rows[i], inner) : ''));
}

export const dialogItems = (app, d) => d.type === 'find' ? findItems(app, d.field.text) : d.options || [];

function dialogView(app, t, g) {
  const { inner: w, height } = g;
  const d = app.dialog;
  const items = dialogItems(app, d);
  const pick = d.type === 'pick' || d.type === 'find';
  const confirm = d.type === 'confirm';
  const context = app.demo ? (w < 24 ? 'demo' : 'preview') : clean(app.network);
  let head = headlineFor(app, t, w);
  if (context && !(app.demo && plain(head).includes('demo')) && !plain(head).includes(context)) head = pair(t, brand(t), t.badge(' ' + context + ' '), w, 1);
  const meta = pick && items.length > 1 ? (d.index + 1) + '/' + items.length : d.step || '';
  const lines = [], before = [], actions = [], breaks = [];
  if (d.description) {
    const ink = confirm && !app.demo ? t.gold : pick ? t.muted : t.bright;
    lines.push(...prose(d.description, w).map(ink));
    if (d.fields?.length && height >= 12) lines.push('');
  }
  if (d.fields) {
    const groups = [], start = lines.length;
    lines.push(...fieldRows(t, d.fields, w, groups));
    for (const at of groups) breaks.push(start + at);
  }
  if (d.messages?.length) lines.push('', ...conversationRows(d.messages, t, w, app.customAgents));
  if (d.field) {
    const lead = t.sky(t.arrow + ' ');
    const hint = clean(d.hint || '');
    const rows = d.multiline && !d.mask
      ? inputRows(t, d.field, w - 2, clamp(Math.floor(height / 3), 1, 10), hint)
      : [inputLine(t, d.field, w - 2, hint, d.mask)];
    const input = d.type === 'find' ? before : actions;
    if (d.type === 'input' && hint && width(hint) > w - 2) lines.push(...wrap(hint, w).map(t.muted));
    input.push(...rows.map(row => (row.includes(CURSOR) ? lead : '  ') + row));
    if (height >= 8) input.push(t.rule(w));
  }
  let menu = pick && items.length ? choicesLayout(t, items, d.index, w) : null;
  if (confirm) {
    const buttons = items.map((o, i) => {
      const label = clean(o.label);
      return d.index === i ? t.active(label) : (o.danger ? t.rose : t.muted)(' ' + label + ' ');
    });
    const label = buttons.join('   ');
    if (width(label) <= w) actions.push(label);
    else if (height >= buttons.length + 4 && buttons.every(s => width(s) <= w)) {
      menu = { ...choicesLayout(t, items, d.index, w), keepTogether: true };
      if (!t.depth) menu.rows = buttons.map(button => pad(button, w));
    } else {
      const active = buttons[d.index || 0] || '';
      if (width(active) > w) lines.unshift(...wrap(items[d.index || 0]?.label || '', w).map(t.gold));
      actions.push(t.clip(active, w));
    }
  }
  if (pick && !menu) lines.push(t.muted('no matches'));
  const selected = items[d.index];
  const hints = confirm ? [menu ? ['tab', 'move'] : [t.tabs, 'choose'], ['enter', d.index === 0 ? 'select' : 'confirm'], ['esc', 'cancel']] :
    pick ? [[t.keys, 'choose'], ['enter', 'select'], ['esc', 'back']] :
    d.type === 'info' ? [['esc', d.messages ? 'back to chat' : 'close']] :
    [['enter', 'continue'], ['esc', 'cancel'], d.multiline && ['ctrl+j', 'new line'], ['ctrl+u', 'clear']];
  const metrics = {};
  const out = page(t, g, { header: head, title: d.title, meta, lines, breaks, actions, before, menu, error: d.error,
    hints: [...hints, ['ctrl+t', app.mouse ? 'select text' : 'mouse']], metrics, scroll: d.scroll,
    review: d.review && d.index !== 0 && selected?.value !== 'reject' });
  d.pageSize = metrics.pageSize;
  d.maxScroll = metrics.lastPage;
  d.scroll = metrics.scroll;
  return out;
}
