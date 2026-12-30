import { adapterAccessPolicy, describeAccessScope } from './access.mjs';
import { center, clean, CURSOR, fit, inputLine, inputRows, pad, space, width, wrap } from './terminal.mjs';
import { chatAuthor, chatExcerpt, chatHandle, chatTarget, isLocalChatEntry } from './chat.mjs';
import { transferLabel, walletTransactions } from './history.mjs';
import { isLocalOnlyContext, isLocalOnlyHandoff } from './client.mjs';
import { isLoopbackUrl } from './local-model.mjs';
import { mcpToolCount } from './mcp.mjs';
import { estimateContextStatus, getAgentModel, shortModelName } from './models.mjs';
import { brand, short, spinner } from './portal.mjs';
import { extractDoneWhen, jobLifecycleLabel, summarizeResumeWork } from './resume.mjs';
import {
  agentName, agentState, balance, chainName, connected, current, describe, encryptedBalanceText, findItems, handle, handoffStatus,
  jumpList, newActions, nextAction, openWork, pending, policies, promptRoute, proposalTitle, readyAgents, relatedRequests, reviewFields, sectionItems, sections, tokenAmount
} from './workspace.mjs';

const clamp = (x, lo, hi) => Math.max(lo, Math.min(x, hi));
const blank = n => Array(Math.max(0, n)).fill('');
function pair(t, left, right, w, gap = 2) {
  if (!right || width(right) + gap + 4 > w) return t.clip(left, w);
  return pad(t.clip(left, w - width(right) - gap), w - width(right)) + right;
}
function keys(t, w, entries) {
  let line = '';
  for (const [key, label] of entries.filter(Boolean)) {
    const bit = t.sky(key) + ' ' + t.muted(label);
    if (width(line) + (line ? 3 : 0) + width(bit) <= w) line += (line ? '   ' : '') + bit;
  }
  return line;
}
function frameHeading(t, title, right, w) {
  const label = t.iris(t.small) + ' ' + t.title(clean(title));
  const count = right ? ' ' + t.muted(clean(right)) : '';
  return fit(label + ' ' + t.rule(w - width(label) - width(count) - 1) + count, w);
}

function stateMark(t, a, working = false) {
  if (working) return t.gold(t.half);
  if (a.checking) return t.muted(t.dot);
  if (connected(a)) return t.mint(t.mark);
  return a.installed ? t.gold(t.half) : t.muted(t.star);
}

function agentBadge(app, t, a) {
  if (app.runs.has(a.id)) return t.gold('working');
  if (a.checking) return t.muted('checking');
  if (a.comingSoon) return a.installed ? t.sky('preview') : t.muted('coming soon');
  if (a.modelRoute && !a.installed) return t.muted('/model local');
  if (!a.installed) return t.muted('install');
  if (!a.authenticated) return t.gold('sign in');
  const m = shortModelName(a.id, getAgentModel(a.id, app));
  if (app.activeAgent === a.id) return t.gold(m || 'active');
  return a.wired ? t.mint(m || 'ready') : t.sky('chat only');
}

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

function bottom(app, t, w) {
  if (app.busy) return fit(spinner(t, app.spin) + ' ' + t.sky(clean(app.busy)), w);
  if (app.toast) return t.clip((app.toast.err ? t.rose('! ') : t.mint(t.tick + ' ')) + clean(app.toast.text), w);
  if (app.tab === 'home') {
    if (app.runs.size && !app.input.text) return pair(t, t.mint(t.mark + ' working  ') +
      [...app.runs.keys()].map(id => agentName(id, app.customAgents)).join(', '), t.muted('3 agents  /  7 approvals'), w);
    if (jumpList(app).length) return keys(t, w, [[t.keys, 'choose'], ['tab', 'complete'], ['enter', app.input.text[0] === '@' ? 'switch' : 'use'], ['esc', 'clear']]);
    const inChat = app.feed.length > 0 && !app.showOverview;
    const hasReply = inChat && app.feed.some(e => {
      const a = chatAuthor(e.kind, app.customAgents);
      return !a.self && e.kind !== 'error' && e.kind !== 'octra' && String(e.text || '').trim();
    });
    const canCycle = readyAgents(app).length > 1;
    const hasHist = app.history.length > 0;
    const toggle = inChat ? (app.scroll > 0 ? 'latest' : 'overview') : (app.feed.length ? 'chat' : '');
    return w < 38 ? keys(t, w, [toggle && ['esc', toggle], [t.tabs, 'tabs'], ['@', 'agent'], ['/', 'menu']]) :
      keys(t, w, [
        !app.input.text && [t.tabs, 'views'],
        hasReply && !app.input.text && ['enter', 'make handoff'],
        canCycle && (app.input.text || (inChat && hasHist) ? ['alt+' + t.keys, 'agent'] : [t.keys, 'agent']),
        inChat && hasHist && [t.keys, 'history'],
        !canCycle && ['@', 'agent'],
        toggle && ['esc', toggle],
        app.feed.length && ['ctrl+n', 'new chat'],
        ['/', 'commands'],
        inChat && app.maxScroll > 0 && ['pgup/dn', 'scroll'],
        ['ctrl+k', 'find'], ['?', 'help']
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
    app.maxScroll > 0 && ['pgup/dn', 'scroll'], ['q', 'quit']]);
}

function chatDivider(app, t, w) {
  if (app.input.text.startsWith('/')) return t.rule(w);
  const choice = jumpList(app)[app.match];
  const id = chatTarget(app, choice);
  const local = id === 'local';
  const { items, skippedLocal } = chatExcerpt(app.feed, { includeLocal: local });
  if (id === 'onchain') return frameHeading(t, 'octra private', w >= 42 ? 'coming soon' : '', w);
  const title = local ? 'local chat' : 'shared chat';
  if (id && !readyAgents(app).includes(id)) {
    return frameHeading(t, title, w >= 41 ? 'setup required' : '', w);
  }
  const target = id ? clean(chatHandle(id)) : '';
  const scope = id ? describeAccessScope({
    agentId: id,
    customAgents: app.customAgents || [],
    folderGrant: app.folderGrant || null,
    allowUnrestricted: Boolean(app.unrestrictedAgents?.has?.(id))
  }) : '';
  const scopeTag = scope
    ? (scope === 'Circle-only unverified' ? t.gold(scope) : scope === 'Circle only' ? t.mint(scope) : t.sky(scope))
    : '';
  const count = items.length + (items.length === 1 ? ' message' : ' messages');
  const note = skippedLocal ? skippedLocal + ' local skipped' : '';
  const preview = t.sky('ctrl+g') + t.muted(' preview');
  const next = target && t.title(target);
  const route = next ? t.bright(count) + ' ' + t.next + ' ' + next : '';
  const hint = local ? 'cloud agents skip local turns' : 'Circle only by default ' + t.dot + ' switch with @';
  const detail = local ? 'shared + local' : note;
  const candidates = items.length || note
    ? [t.join([route, scopeTag, detail && t.muted(detail), preview]), t.join([route, scopeTag, preview]),
      t.join([route, preview]), t.join([t.bright(count), preview]), route, t.sky('^g preview'), '']
    : [t.join([next, scopeTag, preview]), t.join([scopeTag, preview]), t.join([t.bright(hint), preview]), t.bright(hint), t.sky('^g context'), ''];
  const room = w - width(title) - 7;
  const right = candidates.find(s => width(s) <= room) || '';
  const lead = t.iris(t.small) + ' ' + t.title(title);
  return lead + ' ' + t.rule(w - width(lead) - 1 - (right ? width(right) + 1 : 0)) + (right ? ' ' + right : '');
}

function prompt(app, t, w, h) {
  const target = promptRoute(app);
  const compact = target === 'octra private' ? 'onchain' : target === 'claude code' ? 'claude' : target;
  const activeId = app.activeAgent;
  const ctx = !app.demo && !app.input.text.startsWith('/') && !app.input.text.startsWith('@') && activeId && activeId !== 'onchain'
    ? estimateContextStatus(app, activeId)
    : null;
  const ctxBit = ctx && w >= 66 && ctx.shortModel ? ' ' + t.muted('(' + ctx.shortModel + ' ~' + ctx.pctLeft + '% left)') : '';
  const label = w < 36 ? compact : target;
  const model = width(ctxBit) + width(label) <= w - 21 ? ctxBit : '';
  const prefix = t.title(t.clip(clean(label), Math.max(4, w - 11))) + model + ' ' + t.sky(t.arrow) + ' ';
  const active = !app.demo && (app.activeAgent || app.localModel || app.computeModel);
  const remaining = Math.max(1, w - width(prefix));
  const hints = app.demo ? app.showOverview && app.feed.length
    ? ['esc to see @codex build on a reply from @claude', 'esc for sample chat', 'esc chat']
    : ['switch with @ to see who gets the conversation', 'sample conversation', 'preview']
    : active ? app.feed.length
      ? ['reply here or @ another agent to continue', 'reply or @ another agent', 'reply']
      : ['ask for a Circle design, code audit, or transfer', 'type a message', 'message']
      : ['choose an agent with @ or type /', '@ agent  / menu', '/ menu'];
  const hint = hints.find(s => width(s) < remaining) || '';
  const line = prefix + inputLine(t, app.input, remaining, hint);
  return h < 3 ? [line] : [chatDivider(app, t, w), line, t.rule(w)];
}

function walletSummary(app, t, w) {
  const primary = app.wallets.find(o => o.is_primary);
  if (!primary) return [];
  const bal = app.status?.balance;
  const low = !app.demo && bal != null && Number(bal) < 0.5;
  const address = primary.address && short(primary.address, 10, 6, t.more);
  const name = t.title(t.small + ' ' + clean(primary.name));
  const label = w >= 54 && address ? name + '  ' + t.bright(address) : name;
  const shortcuts = ['/send', '/receive', '/encrypt', '/stealth', '/claim', '/decrypt'];
  const commands = [];
  for (const cmd of shortcuts) {
    const next = [...commands, t.sky(cmd)];
    if (width(label) + width(t.join(next)) + 3 > w) break;
    commands.push(t.sky(cmd));
  }
  const rows = [pair(t, label, t.join(commands), w)];
  if (app.stealthOutputs?.length) {
    const n = app.stealthOutputs.length;
    rows.push(t.gold(t.clip(n + (n === 1 ? ' stealth transfer' : ' stealth transfers') + ' ready for review', w)));
  } else if (low) {
    const hint = app.network === 'devnet' ? 'Fund this wallet with test OCT (/receive) for Circle writes.' : 'Keep OCT available (/receive) for Circle writes.';
    rows.push(t.muted(t.clip(hint, w)));
  }
  return rows;
}

function latestActions(app, t, w, includeNotes) {
  const items = [];
  const focus = nextAction(app).item;
  for (const p of app.approvals.filter(o => o !== focus).slice(0, 3)) {
    const badge = p.status === 'pending' ? t.gold('pending') : p.status === 'executed' ? t.mint('done') : t.muted(p.status);
    const title = proposalTitle(p);
    const id = '#' + p.id + ' ';
    const room = w - width(badge) - width(id) - 2;
    const shortTitle = title.startsWith('send ') ? title.slice(5) : p.kind === 'sign' ? 'sign' : title;
    const fallback = title.startsWith('send ') ? 'transfer' : shortTitle;
    items.push([id + ([title, shortTitle].find(s => width(s) <= room) || fallback), badge]);
  }
  for (const h of app.handoffs.filter(o => o !== focus && !o.locked).slice(0, 3)) {
    const badge = h.status === 'open' ? t.sky('open') : h.status === 'claimed' ? t.gold('claimed') : t.muted(h.status);
    items.push(['#' + h.hid + ' ' + clean(h.title), badge]);
  }
  if (!includeNotes) return items;
  for (const n of app.memory.filter(o => !o.locked).slice(0, 2)) {
    items.push([clean(n.title || n.slot), t.muted('r' + (n.rev || 1))]);
  }
  return items;
}

function focusRows(app, t, w, h) {
  const focus = nextAction(app);
  const p = focus.tab === 'approvals' && focus.item;
  const title = t.title(p && width(focus.title) > w ? focus.title.replace(' to review', '') : clean(focus.title));
  const action = width(focus.action) > w - 8 ? (p ? 'review' : 'open') : focus.action;
  const quick = t.active('enter') + ' ' + t.bright(action);
  const task = p && clean(proposalTitle(p));
  const withAgent = p && clean(agentName(p.agent)) + ' ' + t.next + ' ' + task;
  const detail = p ? (width(withAgent) <= w ? withAgent : width(task) <= w ? task :
    task.startsWith('send ') ? 'transfer request' : task) : clean(focus.detail);
  const source = p ? [clean(p.wallet), chainName(p.chain).replace(/^octra /, '')].filter(Boolean).join(' ' + t.dot + ' ') : '';
  const summary = t.bright(detail) + (source ? t.muted('  ' + t.dot + '  ' + source) : '');
  const line = title + '   ' + summary;
  if (width(line + quick) + 3 <= w) return [pair(t, line, quick, w)];
  if (width(title + quick) + 2 <= w) return [pair(t, title, quick, w), t.clip(summary, w)];
  if (h <= 2) return [t.clip(quick, w), t.clip(title, w)].slice(0, h);
  return [t.clip(title, w), t.clip(t.bright(detail), w),
    ...(source && h >= 4 ? [t.muted(t.clip(source, w))] : []), t.clip(quick, w)];
}

function homeGroup(app, t, section, w, h, includeNotes) {
  const roster = section === 'agents' ? sectionItems(app, 'agents') : [];
  const ready = readyAgents(app);
  const latest = section === 'latest' ? latestActions(app, t, w, includeNotes) : [];
  const count = section === 'agents' ? ready.length + ' ready'
    : section === 'latest' ? '' : String(app[section].length);
  const right = app.errors[section] ? 'unavailable' : app.loading ? 'loading' : count;
  const rows = [pair(t, t.title(section), t.muted(right), w), t.rule(w)];
  if (app.errors[section]) return [...rows, t.gold('/refresh to retry')];
  if (section === 'wallets') {
    for (const wallet of app.wallets) {
      const amount = balance(app, wallet);
      const value = amount && width(amount) + 8 <= w ? t.mint(amount) : t.muted(chainName(wallet.chain));
      rows.push(pair(t, (wallet.is_primary ? t.gold(t.small) + ' ' : '  ') + clean(wallet.name), value, w));
    }
    if (!app.wallets.length && !app.loading) rows.push(t.muted('no wallets'));
    if (app.wallets.length === 1 && !app.loading) rows.push(t.muted('/wallet import'));
  } else if (section === 'latest') {
    for (const [label, badge] of latest) rows.push(pair(t, clean(label), badge, w));
  } else if (section === 'agents') {
    const visible = roster.filter(a => a.installed || a.checking || app.runs.has(a.id) || a.comingSoon);
    const limited = visible.length + rows.length > h;
    const size = Math.max(1, h - rows.length - Number(limited));
    const activeIndex = Math.max(0, visible.findIndex(a => a.id === app.activeAgent));
    const start = Math.floor(activeIndex / size) * size;
    for (const a of visible.slice(start, start + size)) {
      const active = app.activeAgent === a.id;
      const lead = (active ? t.arrow : ' ') + ' ';
      const label = clean(a.id === 'onchain' && w < 29 ? '@onchain' : agentName(a.id, app.customAgents));
      const who = lead + stateMark(t, a, app.runs.has(a.id)) + ' ' + (active ? t.title(label) : label);
      const badge = agentBadge(app, t, a);
      const state = a.comingSoon ? t.muted('soon') : '';
      const line = pair(t, who, width(who + badge) + 1 <= w ? badge : state, w, 1);
      rows.push(active ? t.focus(pad(line, w)) : line);
    }
    if (limited) {
      const range = (start + 1) + '-' + Math.min(start + size, visible.length) + ' of ' + visible.length;
      rows.push(t.muted(range));
    }
    if (!visible.length && !app.loading) rows.push(t.sky('/model local'), t.muted('or connect in 3 agents'));
  } else if (section === 'memory') {
    for (const note of app.memory) {
      const priv = isLocalOnlyContext(note);
      const lead = note.pinned ? t.gold(t.small) : ' ';
      rows.push(pair(t, lead + ' ' + clean(note.title || note.slot), priv ? t.sky('local') : '', w));
    }
    if (!app.memory.length && !app.loading) rows.push(t.muted('/memory new'));
  }
  if (rows.length > h && h >= 4) {
    const hidden = rows.length - h + 1;
    return [...rows.slice(0, h - 1), t.muted('+' + hidden + ' more')];
  }
  return rows.slice(0, h);
}

function resumeStrip(app, t, w) {
  const summary = summarizeResumeWork(app);
  if (!summary.lastDecision && !summary.primaryJob) return [];
  const rows = [];
  const head = pair(t, t.title('resume work'), t.sky('/resume') + t.muted('  decisions & jobs'), w);
  rows.push(head);
  if (summary.lastDecision) {
    rows.push(t.muted('decision  ') + t.clip(clean(summary.lastDecision.text), Math.max(8, w - 10)));
  }
  if (summary.primaryJob) {
    const j = summary.primaryJob;
    const who = j.claimerLabel ? `claimed by ${j.claimerLabel}` : `${j.lifecycle} (${j.toLabel})`;
    const sep = ' ' + t.dot + ' ';
    const ev = j.evidence ? sep + clean(j.evidence) : '';
    rows.push(t.sky('#' + j.hid + ' ') + t.clip(clean(j.title) + sep + who + ev, Math.max(8, w - width('#' + j.hid + ' '))));
  }
  return rows;
}

function overview(app, t, w, h) {
  const focus = focusRows(app, t, w, h);
  const summary = walletSummary(app, t, w);
  const resume = h >= 14 && w >= 52 ? resumeStrip(app, t, w) : [];
  const rows = [];
  if (h > focus.length + summary.length) {
    if (h > 8) rows.push('');
    rows.push(...summary, '');
  }
  rows.push(...focus);
  if (resume.length && h >= rows.length + resume.length + 7) {
    rows.push('', ...resume);
  }
  const issues = Object.keys(app.errors).filter(s => s !== 'approvals');
  if (issues.length && h > rows.length) {
    rows.push(t.gold(t.clip('! ' + issues.join(', ') + ' unavailable. Use /refresh to retry.', w)));
  }
  if (w < 46 || h < rows.length + 5) return rows;
  const latest = latestActions(app, t, w, w < 116).length > 0;
  const groups = ['wallets', 'agents'];
  if (latest && w >= 71) groups.push('latest');
  if (w >= 116 && (app.memory.length || !latest)) groups.push('memory');
  const gap = w >= 105 ? 5 : 3;
  const available = w - (groups.length - 1) * gap;
  const col = Math.floor(available / groups.length);
  const widths = groups.map((_, i) => i === groups.length - 1 ? available - i * col : col);
  const showExamples = h - rows.length >= 10 && w >= 48;
  const height = Math.min(10, h - rows.length - (showExamples ? 4 : 1));
  const tables = groups.map((section, i) => homeGroup(app, t, section, widths[i], height, !groups.includes('memory')));
  rows.push('');
  for (let y = 0; y < Math.max(...tables.map(table => table.length)); y++) {
    rows.push(tables.map((table, i) => pad(t.clip(table[y] || '', widths[i]), widths[i])).join(space(gap)));
  }
  if (showExamples) {
    const [first, second] = readyAgents(app).filter(id => id !== 'local' && id !== 'onchain');
    const tryIt = t.sky('try') + '  ';
    const a = first && t.title(clean(chatHandle(first)));
    const b = second && t.title(clean(chatHandle(second)));
    const examples = [
      a && b && a + ' design a tip jar Circle  ' + t.next + '  ' + b + ' test who can withdraw',
      a && b && a + ' design a Circle  ' + t.next + '  ' + b + ' test it',
      a && a + ' build a tip jar Circle and test withdrawals',
      'build a tip jar Circle and test it'
    ];
    rows.push('', tryIt + examples.find(line => line && width(tryIt + line) <= w));
  }
  return rows;
}

export function optionRows(t, items, idx, w, h) {
  if (h < 1) return [];
  if (!items.length) return [t.muted('no matches')];
  const size = Math.min(items.length, h);
  const start = clamp(idx - Math.floor(size / 2), 0, items.length - size);
  return items.slice(start, start + size).map((item, i) => {
    const on = i + start === idx;
    const label = clean(item.label);
    const lead = on ? t.arrow + ' ' + label : '  ' + (item.danger ? t.rose(label) : label);
    const row = s => on ? t.focus(pad(t.clip(s, w), w)) : s;
    const n = w - width(lead) - 2;
    if (w >= 54 && item.hint && width(lead) <= 23) {
      return row(pad(lead, 25) + t.muted(t.clip(clean(item.hint), w - 25)));
    }
    return row(n >= 14 && item.hint ? pair(t, lead, t.muted(t.clip(clean(item.hint), n)), w) : t.clip(lead, w));
  });
}

function conversationRows(items, t, w, customAgents = []) {
  const lines = [];
  for (const item of items) {
    const { self, label } = chatAuthor(item.kind, customAgents);
    const color = item.kind === 'error' ? t.rose : self || label === 'you' ? t.sky : t.mint;
    const sender = color((self ? 'you ' + t.next + ' ' : '') + clean(label));
    const localMark = isLocalChatEntry(item) ? t.muted('  ' + t.dot + '  local only') : '';
    const fileMark = item.fileDerived ? t.gold('  ' + t.dot + '  derived from ' + clean(item.folder || 'local files')) : '';
    const head = sender + localMark + fileMark;
    if (w >= 58 && width(head) <= 20 && !item.text.includes('\n') && width(item.text) <= (w - 21) * 3) {
      const body = wrap(item.text, w - 21);
      lines.push(...body.map((s, i) => (i ? space(21) : pad(head, 21)) + t.bright(s)), '');
    } else {
      lines.push(t.clip(head, w), ...wrap(item.text, w - 2).map(s => '  ' + s), '');
    }
  }
  lines.pop();
  return lines;
}

function activity(app, t, w, h) {
  const items = jumpList(app);
  if (items.length) {
    const title = items[0].agent ? (w >= 30 ? 'who replies next?' : 'choose agent') : 'commands';
    const top = [];
    const room = h - items.length - 2;
    if (items[0].agent && !app.showOverview && room >= 2) {
      for (const item of app.feed.slice(-4).reverse()) {
        const lines = conversationRows([item], t, w, app.customAgents);
        if (lines.length + top.length + 1 > room) break;
        top.unshift(...lines, '');
      }
    }
    if (h > 2) {
      if (!top.length && h > 6) top.push('');
      top.push(frameHeading(t, title, (app.match + 1) + '/' + items.length, w));
      if (h > 6) top.push('');
    }
    return [...top, ...optionRows(t, items, app.match, w, h - top.length)];
  }
  if (!app.feed.length || app.showOverview) return app.input.text ? [] : overview(app, t, w, h);
  const rosterNames = readyAgents(app);
  const top = [];
  if (h >= 9 && w >= 36 && rosterNames.length) {
    const row = rosterNames.map(id => {
      const label = clean(chatHandle(id));
      return id === app.activeAgent ? t.title(t.arrow + ' ' + label) :
        (app.runs.has(id) ? t.mint(t.half + ' ' + label) : t.muted('  ' + label));
    }).join('  ');
    const hint = t.sky('@') + t.muted(' choose who replies');
    const label = app.demo ? 'sample thread' : 'conversation';
    if (width(row) <= w) top.push(pair(t, row, width(row + hint) + 3 <= w ? hint : '', w), '');
    else top.push(pair(t, t.title(label), hint, w));
  }
  const task = app.focusHandoff == null ? null : app.handoffs.find(o => o.hid === app.focusHandoff);
  if (task && !task.locked && h - top.length >= 5) {
    const title = t.title('handoff #' + task.hid) + '  ' + clean(task.title || '');
    const status = handoffStatus(task);
    const state = status === 'done' ? t.mint(status) : t.gold(clean(status));
    top.push(pair(t, title, t.join([state, w >= 34 && !app.input.text && t.sky('4') + t.muted(' details')]), w), '');
  }
  const lines = conversationRows(app.feed, t, w, app.customAgents);
  const remaining = h - top.length;
  const showBar = remaining >= 4 && (lines.length > remaining || app.scroll > 0);
  const bodyH = remaining - Number(showBar);
  app.maxScroll = Math.max(0, lines.length - bodyH);
  const offset = app.scroll = Math.min(app.scroll, app.maxScroll);
  const end = lines.length - offset;
  const start = Math.max(0, end - bodyH);
  const visible = lines.slice(start, end);
  if (!showBar) return [...top, ...visible];
  const pos = `${start + 1}-${end}/${lines.length}`;
  const info = offset > 0 ? pos + '  ' + t.dot + '  esc latest' : pos + '  ' + t.dot + '  scroll / pgup';
  return [...top, frameHeading(t, 'chat', info, w), ...visible];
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
    const left = w < 38 || width(name) >= 14 || (width(val) > w - 14 && ['address', 'from', 'to', 'circle', 'receipt', 'certificate', 'request ID', 'graph root', 'model root', 'program root', 'executor root'].includes(label)) ? 0 : 14;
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
  if (o.locked) return [t.gold('locked'), ...wrap('This record could not be opened with your current keys.', w)];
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
          para(local ? 'Connect Ollama, LM Studio, llama.cpp, or MLX to keep sensitive prompts off cloud providers.' :
            'Private onchain models on Octra Resource Compute are coming soon. Press enter for devnet preview configuration.');
          out.push('', ...wrap(local ? 'Press enter to set up @local.' : 'Status: coming soon (devnet preview available under enter).', w).map(local ? t.mint : t.gold));
          break;
        }
        fields(['model', config.label || config.model],
          ['recipient', app.activeAgent === o.id ? 'active' : 'available']);
        if (local) {
          const ctxStat = estimateContextStatus(app, 'local');
          fields(['endpoint', config.url], ['context', '~' + ctxStat.pctLeft + '% remaining'], ['tool rounds', String(config.max_tool_rounds ?? 8)]);
          para(isLoopbackUrl(config.url) ? 'Prompts go to a model endpoint on this machine.' :
            'This endpoint is remote. It receives your prompts and any workspace context included in the request.');
        } else fields(['status', 'coming soon (devnet preview)'], ['circle', config.circle_id], ['method', config.method_name], ['fee cap', config.fee_cap]);
        const requests = relatedRequests(app, 'agents', o);
        if (requests.length) fields(['approvals', requests.map(p => '#' + p.id + '  ' + proposalTitle(p)).join('\n')]);
        const cue = run ? 'Press enter to stop this prompt.' : 'Press enter for actions or use ' + target + ' on home.';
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
        para('Install ' + label + ' on this machine, then refresh with r.');
        break;
      }
      if (!connected(o) && !o.custom) {
        para(o.authenticated ? 'Press enter and choose connect to link this Circle.' : 'Sign in to ' + label + ' and reconnect from this list.');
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
        out.push('', t.title('Circle access'));
        fields(['memory', 'shared notes, shared chat, and handoffs'],
          ['secrets', app.errors.secrets || app.loading ? 'open secrets to check access' :
            readable ? readable + ' marked agent-readable' : 'no agent-readable values'],
          ['owner review', 'transfers, signatures and compute quotes']);
      } else para('Agent session unavailable. Run octra unlock to reconnect.');
      const cue = run ? 'Stop the current prompt from actions.' : 'Press enter for actions, /model to change tier, or type ' + target + ' on home.';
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
      if (o.is_primary) para('Pays for Circle writes. Use /encrypt, /decrypt, /stealth, /claim for private OCT.');
      else para(o.description);
      const requests = relatedRequests(app, 'wallets', o);
      if (requests.length) {
        out.push('', t.title('waiting for approval'));
        for (const p of requests) fields(['#' + p.id, agentName(p.agent) + ' ' + t.next + ' ' + proposalTitle(p)]);
        out.push('', ...wrap('Press a to review ' + (requests.length === 1 ? 'this request.' : 'the first request.'), w).map(t.mint));
      }
      const result = app.tokens.get(o.name);
      if (result?.unavailable_programs?.length) para('Partial token balances. Choose check tokens to retry.');
      if (result?.tokens?.length) para(result.tokens.map(x => tokenAmount(x) + '  ' + (x.symbol || x.mint || x.contract)).join('\n'));
      else if (result && !result.unavailable_programs?.length) para('No tokens found.');
      const hist = app.txHistory?.get(o.name);
      out.push('', t.title('recent transactions'));
      if (hist?.loading) {
        out.push(t.muted('loading transaction history...'));
      } else if (hist?.error) {
        out.push(...wrap(hist.error, w).map(t.gold));
        out.push(...wrap('Open transaction history to retry.', w).map(t.muted));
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
        out.push(...wrap('Press enter for transaction history.', w).map(t.muted));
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
        ? (reviewed ? 'Open -> Claimed -> Agent reported done -> [Reviewed by you]' : 'Open -> Claimed -> [Agent reported done] -> Reviewed by you')
        : st === 'claimed' ? 'Open -> [Claimed] -> Agent reported done -> Reviewed by you'
        : st === 'cancelled' ? '[Cancelled]'
        : '[Open] -> Claimed -> Agent reported done -> Reviewed by you';
      title('#' + o.hid + '  ' + (full.title || 'handoff'));
      fields(['pipeline', stage],
        ['stage', jobLifecycleLabel(o, review)],
        ['route', agentName(o.from_agent, app.customAgents) + ' ' + t.next + ' ' + agentName(o.to_agent, app.customAgents)],
        ['visibility', localOnly ? 'local-only (you and @local)' : 'shared'],
        ['priority', o.priority || 'normal'],
        ['done when', doneWhen],
        ['memory', full.ctx_slots?.map(slot => slot.startsWith('records/handoffs/') ? 'original Markdown' : slot).join(', ')],
        ['your review', reviewed ? (review.note ? 'reviewed: ' + review.note : 'reviewed on this device') : (st === 'done' ? 'pending your review (local sign-off; does not sign wallet txs)' : '')]);
      para(full.summary);
      if (full.body !== full.summary) para(full.body);
      para(full.next_steps?.join('\n'));
      for (const n of full.timeline || []) para(n.locked ? 'locked note' : agentName(n.agent, app.customAgents) + '  ' + n.body);
      para(full.result?.summary);
      const cue = st === 'open' || st === 'claim expired'
        ? 'Press enter -> run now to claim & execute with ' + agentName(o.to_agent, app.customAgents) + '.'
        : st === 'claimed'
          ? 'Press enter to continue with an agent, add a checkpoint, or mark agent reported done.'
          : st === 'done' && !reviewed
            ? 'Reply text alone does not prove completion. Press enter to review evidence and mark Reviewed by you.'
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
  agents: 'Register any CLI or OpenAI-compatible runtime via ~/.octra/agents/<id>.json.',
  memory: 'Find decisions, questions and notes with /records.',
  handoffs: 'Assign a task or import Markdown with /handoffs import.',
  wallets: 'Add a signer or watch an address.',
  secrets: 'Store a value and choose who can read it.',
  approvals: 'Requests for transfers, signatures and compute quotes will appear here.'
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
    ? [t.title('+ ' + action), t.rule(rw), '', ...wrap(emptyMessages[tab] || '', rw), '', t.mint('Press enter to ' + action + '.')]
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
  if (w < 20 || h < 7) return [fit(brand(t), w), fit('resize to 21 x 7', w), fit('ctrl+c  quit', w)].slice(0, h);
  const margin = w >= 100 ? 3 : w >= 38 ? 2 : 1;
  const inner = w - 2 * margin;
  const indent = space(margin);
  let rows;
  if (app.dialog) {
    const top = h >= 22 && w >= 52 ? [header(app, t, inner, 22)[0], t.rule(inner)] : [];
    rows = [...top, ...dialogView(app, t, inner, h - top.length, !top.length)];
  } else {
    const top = header(app, t, inner, h);
    const home = app.tab === 'home';
    const input = home ? prompt(app, t, inner, h >= 11 ? 3 : 1) : [];
    const gap = !home && h >= 20 ? [''] : [];
    const base = !home && h >= 12 ? [t.rule(inner)] : [];
    const inset = h >= 27 ? [''] : [];
    const rest = h - top.length - input.length - base.length - gap.length - inset.length - 1;
    const body = home ? activity(app, t, inner, rest) : browse(app, t, inner, rest);
    rows = [...top, ...gap, ...body.slice(0, rest), ...blank(rest - body.length), ...input, ...base,
      bottom(app, t, inner), ...inset];
  }
  return Array.from({ length: h }, (_, i) => rows[i] ? indent + fit(rows[i], inner) : '');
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
    if (scroll && avail > 1) body.push(pair(t, t.sky(d.type === 'confirm' && w > 32 ? t.keys + ' scroll' : 'pgup/dn'), t.muted((offset + 1) + '-' + (offset + lines) + '/' + desc.length), w));
  }
  const box = [...top, ...body, ...bottom];
  const left = space(Math.floor((outer - w) / 2));
  const offset = d.type === 'find' ? Math.min(Math.floor(h / 5), h - box.length) : Math.floor((h - box.length) / 2);
  return [...blank(offset), ...box.map(s => left + s)];
}
