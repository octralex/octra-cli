import * as ws from './workspace.js';
import * as layout from './screen-layout.js';
import { wrap, pad, clean, width, plain, space, fit, inputRows, inputLine, CURSOR } from './terminal.js';
import { brand, short, spinner } from './portal.js';
import { desktop, conversationRows } from './desktop.js';
import { isPresent, livePrivacy } from './ui-helpers.js';
import { getAgentModel } from './models.js';
import { historyDetails } from './history.js';
import { mcpToolCount } from './mcp.js';
import { isLocalOnlyContext, isLocalOnlyHandoff } from './agent-names.js';
import { describeAccessScope } from './access.js';
import { LOCAL_HEADER_CTA } from './wizard-local.js';
import { formatOctUsd, formatUsdPrice } from './octra-price.js';
const isLocalMode = app => !app.demo && (app.workspaceMode === 'local' || app.status?.workspace_mode === 'local');
const primaryAddressOf = app => {
  if (app.demo) return '';
  const primary = app.wallets?.find(x => x.is_primary);
  return clean(primary?.address || app.status?.address || '');
};
function localBanner(app, t, w) {
  const [inner, cmd, job] = [Math.max(0, w - 2), '/backup', app.backupJob];
  let choices;
  if (job?.status === 'running') {
    const stage = clean(job.stage || 'deploying encrypted circle');
    choices = ['backing up to encrypted circle: ' + stage, 'backing up: ' + stage, 'backup running'];
  } else if (job?.status === 'complete') {
    choices = ['backup verified   run ' + cmd + ' to open Circle', 'backup verified   run ' + cmd];
  } else if (job?.status === 'paused') {
    const reason = clean(job.error || 'interrupted');
    choices = [
      'backup paused: ' + fit(reason, Math.max(12, inner - 34)) + '   run ' + cmd + ' to resume',
      'backup paused   run ' + cmd + ' to resume'
    ];
  } else {
    const wide = LOCAL_HEADER_CTA + '   press 8 (settings) or run ' + cmd;
    choices = [wide, LOCAL_HEADER_CTA + '   run ' + cmd, LOCAL_HEADER_CTA + '  ' + cmd, 'back up now ' + cmd];
  }
  const text = fit(choices.find(s => width(s) <= inner) || choices.at(-1), inner);
  const leftPad = Math.max(0, Math.floor((w - width(text)) / 2));
  return t.amberBar(pad(space(leftPad) + text, w));
}
function headlineFor(app, t, w) {
  const { network, status: s, session, demo, activeAgent: id } = app;
  const [isLocal, ttl] = [isLocalMode(app), session?.ttl_remaining_sec];
  const mode = demo ? 'offline preview' : session ? (ttl ? Math.ceil(ttl / 60) + 'm' : 'unlocked') : 'locked';
  const privacy = demo || isLocal ? '' : livePrivacy(app, s) || 'privacy unverified';
  const [warnGold, hasBalance] = [privacy === 'privacy unverified', isPresent(s?.balance) && !s?.balance_error];
  const balance = hasBalance ? clean(s.balance) + ' OCT' : isLocal && !s?.balance_error ? '' : 'OCT unavailable';
  const [tag, name] = [network ? t.badge(' ' + clean(network) + ' ') : '', clean(app.workspace || s?.info?.name || s?.handle)];
  const agent = id === 'onchain' ? '@onchain' : id ? ws.agentName(id, app.customAgents) : '';
  const primaryAddr = primaryAddressOf(app);
  const epoch = isPresent(s?.meta?.key_epoch) ? 'ep' + clean(s.meta.key_epoch) : '';
  const money = !balance ? '' : hasBalance ? t.mint(balance) : t.gold(balance);
  const enc = isLocal && s?.encrypted_status === 'local_offline' ? '' : t.muted(ws.encryptedBalanceText(app));
  const funds = [money, enc].filter(Boolean).join(' ');
  const [privLabel, join] = [warnGold ? t.gold(privacy) : t.muted(clean(privacy)), xs => xs.filter(Boolean).join('  ')];
  const [brief, details] = [join([brand(t), tag]), join([funds, t.title(clean(agent)), mode])];
  const walletFull = primaryAddr ? 'OCT wallet  ' + primaryAddr : '';
  const walletShort = primaryAddr ? 'OCT wallet  ' + short(primaryAddr, 9, 6, t.more) : '';
  const walletTiny = primaryAddr ? 'OCT wallet  ' + short(primaryAddr, 6, 5, t.more) : '';
  const richCandidates = [
    walletFull && join([brief, t.title(name), walletFull, privLabel, epoch]),
    walletShort && join([brief, t.title(name), walletShort, privLabel, epoch]),
    walletTiny && join([brief, t.title(name), walletTiny, privLabel, epoch]),
    join([brief, t.title(name), privLabel, epoch])
  ].filter(Boolean);
  const rich = richCandidates.find(x => width(x + details) + 2 <= w);
  if (rich) return layout.pair(t, rich, details, w);
  const compact = [
    warnGold && join([privLabel, funds, mode]),
    warnGold && join([privLabel, money, mode]),
    join([funds, mode]),
    join([money, mode]),
    warnGold && privLabel,
    mode
  ];
  const right = compact.filter(Boolean).find(x => width(brief + x) + 2 <= w);
  return right ? layout.pair(t, brief, right, w) : layout.pair(t, t.title('octra'), demo ? 'demo' : clean(network), w);
}
function header(app, t, w, h) {
  const count = ws.pending(app).length;
  const suffix = key => (key === 'approvals' && count ? ' (' + count + ')' : '');
  const nav = (numbered, sep = ' ') => {
    const label = (key, i) => (numbered ? i + 1 + ' ' : '') + key + suffix(key);
    return ws.sections.map((key, i) => (key === app.tab ? t.active : t.muted)(label(key, i))).join(sep);
  };
  const sep = w >= 160 ? '    ' : w >= 135 ? '   ' : w >= 120 ? '  ' : ' ';
  let line = nav(true, sep);
  if (width(line) > w) line = nav(true, ' ');
  if (width(line) > w) line = nav(false, ' ');
  if (width(line) > w)
    line = layout.pair(t, t.active(app.tab), t.muted('tab ' + (ws.sections.indexOf(app.tab) + 1) + '/' + ws.sections.length), w);
  const head = [...layout.blank(Number(h >= 27)), headlineFor(app, t, w), ...layout.blank(Number(h >= 26))];
  return [...head, line, ...(h >= 12 ? [isLocalMode(app) ? localBanner(app, t, w) : t.rule(w)] : [])];
}
function bottom(app, t, w) {
  const pointer = app.mouse ? 'select text' : 'mouse';
  if (app.busy) return spinner(t, app.spin) + ' ' + clean(app.busy) + (app.cancellable ? '  ' + t.muted('esc cancel') : '');
  if (app.toast) return (app.toast.err ? t.rose : t.mint)(clean(app.toast.text));
  if (app.tab === 'home') {
    const enter = app.input.text ? 'send' : 'open';
    const keys = { enter, 'ctrl+y': 'copy OCT addr', 'ctrl+o': app.showOverview ? 'expand' : 'overview', 'ctrl+t': pointer };
    const more = { 'ctrl+g': 'preview', 'ctrl+n': 'clear', 'ctrl+k': 'find', '?': 'help' };
    return layout.keys(t, w, Object.entries({ ...keys, ...more }));
  }
  const action = ws.creation(app);
  const base = {
    enter: !ws.current(app) && action ? action : 'actions',
    ...(ws.relatedRequests(app).length && { a: 'approvals' })
  };
  const extra = {
    esc: 'home',
    ...(action && { n: 'new' }),
    r: 'refresh',
    'ctrl+y': 'copy OCT addr',
    'ctrl+t': pointer,
    'ctrl+k': 'find'
  };
  return layout.keys(t, w, Object.entries({ ...base, ...extra }));
}
export function detailLines(app, t, o, w) {
  const { tab, customAgents } = app;
  const locked = 'ask the owner to upgrade your circle with /upgrade, then migrate legacy records.';
  if (o.locked) return [t.gold('locked / unverified'), ...wrap(locked, w)];
  const rows = [],
    add = obj => rows.push(...Object.entries(obj));
  if (tab === 'approvals') return layout.fieldRows(t, ws.reviewFields(o), w, undefined, false, true);
  if (tab === 'settings') {
    const head = wrap(clean(o.label), w).map(s => t.strong(t.title(s)));
    const fields = { ...(o.value ? { current: o.value } : {}), description: o.description, ...o.details, action: o.action };
    return [...head, '', ...layout.fieldRows(t, Object.entries(fields), w, undefined, false, true)];
  }
  if (tab === 'wallets') {
    const known = ws.balance(app, o);
    const cachedBal = ws.getWalletCache(app, app.balances, o);
    const balErr = cachedBal?.error || (o.is_primary ? app.status?.balance_error : '');
    const exactAmt = balErr
      ? ''
      : o.is_primary && isPresent(app.status?.balance)
        ? app.status.balance + ' OCT'
        : isPresent(cachedBal?.balance)
          ? cachedBal.balance + ' ' + cachedBal.unit
          : '';
    const rawAmount = exactAmt || known || balErr || 'enter to check';
    const amount = app.demo && known ? rawAmount + ' (sample)' : rawAmount;
    const encRaw = o.is_primary ? ws.encryptedBalanceText(app).slice(4) : '';
    const encrypted = app.demo && encRaw ? encRaw + ' (sample)' : encRaw;
    const access = o.is_primary ? 'primary signer' : o.has_signer ? 'signer' : 'watch only';
    const approxUsd =
      !app.demo && o.chain === 'octra' && known && app.octPriceUsd && (app.network || 'mainnet') === 'mainnet'
        ? `${formatOctUsd(exactAmt.split(' ')[0], app.octPriceUsd)} (OCT ${formatUsdPrice(app.octPriceUsd)})`
        : '';
    add({
      'public balance': amount,
      'approx value': approxUsd,
      encrypted,
      network: ws.walletNetwork(app, o),
      access,
      address: app.demo && o.address ? o.address + ' (sample)' : o.address
    });
    const tokens = ws.getWalletCache(app, app.tokens, o);
    if (tokens?.unavailable_programs?.length) rows.push([ws.tokenTitle(tokens)]);
    else if (tokens && !tokens.tokens.length) rows.push(['no tokens found']);
    if (tokens) rows.push(...tokens.tokens.map(ws.tokenRow));
    const hist = ws.getWalletCache(app, app.txHistory, o);
    rows.push([app.demo ? 'recent transactions (sample)' : 'recent transactions']);
    if (hist?.error || hist?.loading) rows.push(['history', hist.error || 'loading']);
    else rows.push(...historyDetails(o, hist || {}, app));
  }
  if (tab === 'agents') {
    const local = o.id === 'local',
      model = local ? app.localModel : o.id === 'onchain' ? app.computeModel : null;
    const access = describeAccessScope(ws.agentAccess(app, o.id));
    const integration = o.id === 'kimi' ? 'skill + CLI' : 'MCP · ' + mcpToolCount + ' tools';
    const tools = o.wired && !o.modelRoute && !o.custom ? integration : '';
    add({ agent: ws.agentName(o.id, customAgents), status: ws.agentState(o), tools, access });
    const label = model?.model || model?.label || getAgentModel(o.id, app);
    add({ model: label, endpoint: model?.url, 'tool rounds': local ? (model?.max_tool_rounds ?? 8) : '' });
    add({ circle: model?.circle_id, 'pinned set': model?.expected_validator_set_hash, details: o.detail });
    if (app.runs.has(o.id)) rows.push(['enter to stop this prompt']);
  }
  if (tab === 'secrets') add({ access: o.policy, name: o.name, kind: o.kind, description: o.description, revision: o.rev });
  const visibility = local => (local ? 'local-only' : 'shared');
  if (tab === 'memory')
    add({ slot: o.slot, access: visibility(isLocalOnlyContext(o)), revision: o.rev, tags: o.tags?.join(', '), body: o.body });
  if (tab === 'handoffs') {
    const [full, access] = [app.details.get(o.hid) || o, visibility(isLocalOnlyHandoff(o))];
    add({ status: ws.handoffStatus(o), access, from: o.from_agent, to: o.to_agent });
    add({ priority: o.priority, summary: o.summary, body: full.body, result: full.result });
    for (const n of full.timeline || []) rows.push([n.agent || 'note', n.locked ? 'locked' : n.body]);
  }
  for (const p of ws.relatedRequests(app, tab, o)) rows.push(['review #' + p.id, ws.proposalTitle(p)]);
  return layout.fieldRows(t, rows, w, undefined, false, true);
}
function browse(app, t, w, h) {
  const { tab, loading } = app,
    index = app.cursor[tab] || 0;
  const list = ws.sectionItems(app),
    o = list[index];
  const [error, action] = [app.errors[tab], ws.creation(app)];
  const maxLw = w >= 160 ? 54 : 43;
  const split = w >= 69 && h >= 7;
  const lw = split ? layout.clamp(Math.floor(w * (tab === 'wallets' ? 0.39 : 0.34)), tab === 'wallets' ? 31 : 25, maxLw) : w;
  const rw = split ? w - lw - 3 : w;
  const items = error ? [] : [...list];
  if (action) items.push(null);
  const count = split ? h : h < 7 ? 1 : Math.min(5, Math.floor(h / 3)),
    first = layout.optionStart(index, count, items.length);
  const left = items.slice(first, first + count).map((row, i) => {
    const on = i + first === index,
      lead = (on ? t.arrow : ' ') + ' ';
    const [title, sub] = row ? ws.describe(app, tab, row) : ['+ ' + action, ''];
    if (row && tab === 'wallets') {
      const [wNet, wNetShort] = [ws.walletNetwork(app, row), ws.walletCompactNetwork(app, row)];
      const wBal = row.locked ? 'locked' : ws.balance(app, row);
      const [rawName, avail] = [clean(title), Math.max(4, lw - 1 - width(lead))];
      const balInk = !wBal ? '' : row.locked ? t.muted(wBal) : t.mint(clean(wBal));
      let [leftLabel, rightBadge] = ['', balInk];
      const fullFit = width(rawName) + 2 + width(wNet) + (wBal ? 2 + width(wBal) : 0) <= avail;
      const shortFit = width(rawName) + 1 + width(wNetShort) + (wBal ? 1 + width(wBal) : 0) <= avail;
      const nameMax = avail - width(wNetShort) - (wBal ? width(wBal) + 2 : 1);
      if (fullFit) leftLabel = lead + rawName + '  ' + t.muted(wNet);
      else if (shortFit) leftLabel = lead + rawName + ' ' + t.muted(wNetShort);
      else if (nameMax >= 5) leftLabel = lead + layout.middleClip(rawName, nameMax, t.more) + ' ' + t.muted(wNetShort);
      else {
        const badge = wBal || wNetShort;
        leftLabel = lead + layout.middleClip(rawName, Math.max(4, avail - (badge ? width(badge) + 1 : 0)), t.more);
        rightBadge = badge ? t.muted(clean(badge)) : '';
      }
      const line = layout.pair(t, leftLabel, rightBadge, lw - 1, 1);
      return on ? t.focus(pad(line, lw)) : line;
    }
    const icon = row && tab === 'agents' ? layout.stateMark(t, row, app.runs.has(row.id)) + ' ' : '';
    const leftLabel = lead + icon + clean(title);
    const badge = icon ? layout.agentBadge(app, t, row) : row?.policy || clean(sub);
    const rightBadge = !badge ? '' : icon ? badge : t.muted(clean(badge));
    const line = layout.pair(t, leftLabel, rightBadge, lw - 1, 1);
    return on ? t.focus(pad(line, lw)) : line;
  });
  const hint = error || (loading ? 'loading ' + tab : action ? 'press enter to ' + action : 'no ' + tab + ' yet');
  const [lines, room] = [o && !error ? detailLines(app, t, o, rw) : wrap(hint, rw), split ? h : h - left.length - 1];
  const visible = Math.max(0, room - Number(lines.length > room && room > 1));
  layout.setScroll(app, lines.length, visible);
  const detail = lines.slice(app.scroll, app.scroll + visible);
  if (app.maxScroll) detail.push(t.muted('pgup/dn ' + (app.scroll + 1) + '/' + lines.length));
  if (!split) return [...left, t.rule(w), ...detail];
  return Array.from({ length: h }, (_, i) => pad(left[i] || '', lw) + ' ' + t.line(t.bar) + ' ' + (detail[i] || ''));
}
export function frame(app, t, w, h) {
  [w, h] = [Math.max(1, w), Math.max(1, h)];
  app.targets = [];
  if (!layout.fitsScreen(w, h)) return layout.resizeNotice(w, h);
  const [home, g] = [app.tab === 'home', layout.geometry(w, h)];
  if (app.dialog) return dialogView(app, t, g);
  const { margin, inner } = g;
  const [indent, top] = [space(margin), header(app, t, inner, h)];
  const primaryAddr = primaryAddressOf(app);
  if (primaryAddr) {
    const [headY, headLine] = [Number(h >= 27), plain(top[Number(h >= 27)] || '')];
    const shown = [primaryAddr, short(primaryAddr, 9, 6, t.more), short(primaryAddr, 6, 5, t.more)].find(s =>
      headLine.includes(s)
    );
    if (shown) {
      const pos = headLine.indexOf(shown);
      app.targets.push({ x: margin + width(headLine.slice(0, pos)), y: headY, length: width(shown), copyAddr: true });
    }
  }
  if (isLocalMode(app) && h >= 12) app.targets.push({ x: margin, y: top.length - 1, length: inner, upgradeCta: true });
  const navY = top.length - (h >= 12 ? 2 : 1);
  const nav = plain(top[navY]);
  for (const tab of ws.sections) {
    const pos = nav.indexOf(tab);
    if (pos < 0) continue;
    const label = nav.slice(0, pos);
    const before = width(label.replace(/\d $/, ''));
    const suffix = nav.slice(pos + tab.length).match(/^ \(\d+(?:\/\d+)?\)/)?.[0] || '';
    app.targets.push({ x: margin + before, y: navY, length: width(label + tab + suffix) - before, tab });
  }
  const tools = layout.keys(t, inner, Object.entries({ 'ctrl+k': 'find', '?': 'help' }));
  if (home && width(nav) + 6 + width(tools) <= inner && inner >= 100) {
    const x = margin + inner - width(tools);
    top[navY] = layout.pair(t, top[navY], tools, inner);
    app.targets.push({ x, y: navY, length: 11, find: true }, { x: margin + inner - 6, y: navY, length: 6, help: true });
  }
  const hit = (x, y, length, box) => app.targets.push({ x: margin + x, y: top.length + y, length, ...box });
  const [gap, base, inset] = [!home && g.inset ? [''] : [], !home && h >= 12 ? [t.rule(inner)] : [], g.rim ? [''] : []];
  const rest = h - top.length - base.length - gap.length - inset.length - 1;
  const body = home ? desktop(app, t, inner, rest, hit) : browse(app, t, inner, rest);
  const content = [...body.slice(0, rest), ...layout.blank(rest - body.length)];
  const rows = [...top, ...gap, ...content, ...base, bottom(app, t, inner), ...inset];
  return Array.from({ length: h }, (_, i) => (rows[i] ? indent + fit(rows[i], inner) : ''));
}
export function dialogItems(app, d) {
  if (d.type !== 'find') return d.options || [];
  const [q, c] = [d.field.text, d._findCache];
  const refs = [app.wallets, app.agents, app.customAgents, app.handoffs, app.memory, app.secrets, app.approvals];
  const key = [...refs, app.localModel, app.computeModel, app.runs.size, app.balances?.size || 0];
  if (c && c.q === q && key.every((v, i) => v === c.key[i])) return c.items;
  return (d._findCache = { q, key, items: ws.findItems(app, q) }).items;
}
function dialogView(app, t, g) {
  const { inner: w, height } = g;
  const d = app.dialog;
  const items = dialogItems(app, d);
  const [pick, confirm] = [d.type === 'pick' || d.type === 'find', d.type === 'confirm'];
  const context = app.demo ? (w < 24 ? 'demo' : 'preview') : clean(app.network);
  let head = headlineFor(app, t, w);
  if (context && !(app.demo && plain(head).includes('demo')) && !plain(head).includes(context))
    head = layout.pair(t, brand(t), t.badge(' ' + context + ' '), w, 1);
  const meta = pick && items.length > 1 ? d.index + 1 + '/' + items.length : d.step || '';
  const [lines, before, actions, breaks] = [[], [], [], []];
  if (d.description) {
    lines.push(...layout.prose(d.description, w).map(confirm && !app.demo ? t.gold : pick ? t.muted : t.bright));
    if ((d.fields?.length || d.sections?.length) && height >= 12) lines.push('');
  }
  if (d.sections?.length) {
    d.sections.forEach(([heading, body], idx) => {
      if (idx) lines.push('');
      breaks.push(lines.length);
      lines.push(t.strong(t.title(clean(heading))));
      lines.push(...layout.prose(body, w).map(t.bright));
    });
    if (d.fields?.length && height >= 12) lines.push('');
  }
  if (d.fields) layout.appendFields(lines, breaks, groups => layout.fieldRows(t, d.fields, w, groups));
  if (d.messages?.length) lines.push('', ...conversationRows(d.messages, t, w, app.customAgents));
  if (d.field) {
    const [lead, hint] = [t.sky(t.arrow + ' '), clean(d.hint || '')];
    const rows =
      d.multiline && !d.mask
        ? inputRows(t, d.field, w - 2, layout.clamp(Math.floor(height / 3), 1, 10), hint)
        : [inputLine(t, d.field, w - 2, hint, d.mask)];
    const input = d.type === 'find' ? before : actions;
    if (d.type === 'input' && hint && width(hint) > w - 2) lines.push(...wrap(hint, w).map(t.muted));
    input.push(...rows.map(row => (row.includes(CURSOR) ? lead : '  ') + row));
    if (height >= 8) input.push(t.rule(w));
  }
  let menu = pick && items.length ? layout.choicesLayout(t, items, d.index, w) : null;
  if (confirm) {
    const labelOf = (o, i) =>
      d.index === i ? t.active(clean(o.label)) : (o.danger ? t.rose : t.muted)(' ' + clean(o.label) + ' ');
    const buttons = items.map(labelOf);
    const label = buttons.join('   ');
    if (width(label) <= w) actions.push(label);
    else if (height >= buttons.length + 4 && buttons.every(s => width(s) <= w)) {
      menu = { ...layout.choicesLayout(t, items, d.index, w), keepTogether: true };
      if (!t.depth) menu.rows = buttons.map(button => pad(button, w));
    } else {
      const active = buttons[d.index || 0] || '';
      if (width(active) > w) lines.unshift(...wrap(items[d.index || 0]?.label || '', w).map(t.gold));
      actions.push(t.clip(active, w));
    }
  }
  if (pick && !menu) lines.push(t.muted('no matches'));
  const hints = [['enter', 'continue'], ['esc', 'cancel'], d.multiline && ['ctrl+j', 'new line'], ['ctrl+u', 'clear']];
  const select = Object.entries({ [t.keys]: 'choose', enter: 'select', esc: 'back' });
  const infoHints = [...(d.copyValue ? [['ctrl+y', 'copy addr']] : []), ['esc', d.messages ? 'back to chat' : 'close']];
  const [info, move] = [infoHints, menu ? ['tab', 'move'] : [t.tabs, 'choose']];
  const buttons = [move, ['enter', d.index === 0 ? 'select' : 'confirm'], ['esc', 'cancel']];
  const tips = [
    ...(confirm ? buttons : pick ? select : d.type === 'info' ? info : hints),
    ['ctrl+t', app.mouse ? 'select text' : 'mouse']
  ];
  const status = app.toast ? [(app.toast.err ? t.rose : t.mint)(clean(app.toast.text))] : [];
  const [metrics, review] = [{}, d.review && d.index !== 0 && items[d.index]?.value !== 'reject'];
  const content = { header: head, title: d.title, meta, lines, breaks, actions, before, menu, error: d.error, status };
  const out = layout.page(t, g, { ...content, hints: tips, metrics, scroll: d.scroll, review });
  return (Object.assign(d, { pageSize: metrics.pageSize, maxScroll: metrics.lastPage, scroll: metrics.scroll }), out);
}
