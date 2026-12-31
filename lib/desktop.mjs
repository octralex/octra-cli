import { prose } from './screen-layout.mjs';
import { describeAccessScope } from './access.mjs';
import { chatAuthor, chatExcerpt, chatHandle, chatTarget, isLocalChatEntry } from './chat.mjs';
import { isLocalOnlyContext, isOutdatedCircleVersion } from './client.mjs';
import { isLoopbackUrl } from './rpc.mjs';
import { short } from './portal.mjs';
import { parseLatestDecision, summarizeResumeWork } from './resume.mjs';
import { clean, fit, inputLine, pad, plain, space, width, wrap } from './terminal.mjs';
import { agentBadge, blank, clamp, frameHeading, optionRows, optionStart, pair, stateMark } from './view-parts.mjs';
import {
  agentName, balance, chainName, handoffStatus, itemId, jumpList, nextAction, promptRoute, proposalTitle,
  readyAgents, sectionItems
} from './workspace.mjs';

const walletKeys = ['/send', '/receive', '/encrypt', '/stealth', '/claim', '/decrypt'];
const anchor = (hit, x, y) => (col, row, length, target) => hit(x + col, y + row, length, target);
const rowLink = (tab, item) => ({ tab, id: itemId(tab, item) });
const visibleAgents = app => sectionItems(app, 'agents')
  .filter(a => a.installed || a.checking || app.runs.has(a.id) || a.comingSoon);

function windowRows(t, title, detail, rows, w, main = false, dense = false) {
  const [tl, tr, bl, br] = t.ascii ? '++++' : '┌┐└┘';
  const bar = t.line(t.bar);
  const gutter = dense ? '' : ' ';
  const inner = w - 2 - 2 * gutter.length;
  const label = main ? t.badge(' ' + title + ' ') : ' ' + t.title(title) + ' ';
  const end = detail ? ' ' + t.muted(detail) + ' ' : '';
  const fill = w - width(label) - width(end) - 4;
  const head = t.line(tl + t.lineChar) + label + t.rule(fill) + end + t.line(t.lineChar + tr);
  return [head, ...rows.map(line => bar + gutter + pad(fit(line, inner), inner) + gutter + bar),
    t.line(bl + t.lineChar.repeat(w - 2) + br)];
}

function shortcuts(t, labels, w, hit, y) {
  const parts = [];
  for (const cmd of labels) {
    const x = width(t.join(parts)) + (parts.length ? 3 : 0);
    if (x + width(cmd) > w) break;
    hit(x, y, width(cmd), { insert: cmd });
    parts.push(t.sky(cmd));
  }
  return t.join(parts);
}

function walletAlert(app, t, w) {
  const n = app.stealthOutputs?.length;
  if (n) return t.gold(t.clip(n + (n === 1 ? ' stealth transfer' : ' stealth transfers') + ' ready', w));
  if (!app.demo && app.status?.balance != null && Number(app.status.balance) < 0.5) {
    return t.gold(t.clip('low OCT for circle writes', w));
  }
  const isOwner = Boolean(!app.demo && app.status?.address && app.status?.meta?.owner === app.status.address);
  if (isOwner && isOutdatedCircleVersion(app.status?.meta?.version)) {
    return t.gold(t.clip('circle update ready · run /upgrade', w));
  }
  const hasLockedWallets = app.wallets.some(x => x.locked);
  const hasLockedSecrets = app.secrets.some(x => x.locked);
  if (isOwner && (hasLockedWallets || hasLockedSecrets)) {
    const target = hasLockedWallets && hasLockedSecrets ? 'wallets or secrets' : hasLockedWallets ? 'wallets' : 'secrets';
    return t.gold(t.clip('legacy vault record · open ' + target, w));
  }
  return '';
}

function walletRows(app, t, w, h, hit, compact) {
  const rows = [];
  const alert = walletAlert(app, t, w);
  const extra = !compact && h >= 6;
  const limit = h - Number(Boolean(alert)) - Number(!compact) - Number(extra);
  const cap = Math.max(1, limit - Number(!compact && app.wallets.length > limit));
  const address = app.wallets.find(o => o.is_primary)?.address;
  const showAddress = !compact && address && cap > app.wallets.length;
  const spaced = !compact && limit >= app.wallets.length * 2 + Number(Boolean(showAddress));
  for (const wallet of app.wallets.slice(0, cap)) {
    if (spaced && rows.length) rows.push('');
    const amount = clean(balance(app, wallet));
    const value = amount && width(amount) + 8 <= w ? t.mint(amount) : t.muted(chainName(wallet.chain));
    const name = (wallet.is_primary ? t.gold(t.small) + ' ' : '  ') + clean(wallet.name);
    hit(0, rows.length, w, rowLink('wallets', wallet));
    rows.push(pair(t, name, value, w));
    if (wallet.is_primary && showAddress) {
      hit(0, rows.length, w, rowLink('wallets', wallet));
      rows.push('  ' + t.muted(short(clean(address), 10, 6, t.more)));
    }
  }
  if (!app.wallets.length && !app.loading) rows.push(t.muted('no wallets'));
  if (compact) return rows;
  if (alert) rows.push(alert);
  const remaining = h - rows.length - 1 - Number(extra);
  if (remaining > 0 && app.wallets.length > cap) rows.push(t.muted('+' + (app.wallets.length - cap) + ' more'));
  rows.push(...blank(h - rows.length - 1 - Number(extra)));
  rows.push(shortcuts(t, walletKeys.slice(0, 3), w, hit, rows.length));
  if (extra) rows.push(shortcuts(t, walletKeys.slice(3), w, hit, rows.length));
  return rows;
}

function agentRows(app, t, w, h, hit, compact) {
  const rows = [];
  const list = visibleAgents(app);
  const size = Math.max(1, h - Number(list.length > h && h >= 3));
  const active = Math.max(0, list.findIndex(a => a.id === app.activeAgent));
  const first = Math.floor(active / size) * size;
  const ready = readyAgents(app);
  const spaced = !compact && h >= list.length * 2 + 1;
  for (const a of list.slice(first, first + size)) {
    if (spaced && rows.length) rows.push('');
    const selected = a.id === app.activeAgent;
    const lead = (selected ? t.arrow : ' ') + ' ';
    const label = clean(a.id === 'onchain' && w < 29 ? '@onchain' : agentName(a.id, app.customAgents));
    const who = lead + stateMark(t, a, app.runs.has(a.id)) + ' ' + label;
    const badge = agentBadge(app, t, a);
    const state = a.comingSoon ? t.muted('soon') : '';
    const line = pair(t, who, width(who + badge) + 1 <= w ? badge : state, w, 1);
    hit(0, rows.length, w, ready.includes(a.id) ? { agent: a.id } : rowLink('agents', a));
    rows.push(selected ? t.focus(pad(line, w)) : line);
  }
  if (!list.length && !app.loading) rows.push(t.muted('connect in agents (tab 3)'));
  if (size < list.length && rows.length < h) {
    rows.push(t.muted((first + 1) + '-' + Math.min(first + size, list.length) + ' of ' + list.length));
  } else if (!compact && h >= rows.length + 2) {
    rows.push(...blank(h - rows.length - 1));
    rows.push(shortcuts(t, ['/model', '/dir'], w, hit, rows.length));
  }
  return rows;
}

function memoryRows(app, t, w, h, hit) {
  const rows = [];
  const notes = app.memory.filter(o => !o.locked);
  const decision = parseLatestDecision(app.memory);
  const text = clean(decision?.text || '').replace(/^\d{4}-\d\d-\d\d:\s*/, '');
  const showDecision = text && !/^initialized encrypted octra workspace on .+ \(circle /i.test(text);
  const room = h - Number(h >= 5);
  const spaced = room >= notes.length * 2 + (showDecision ? 2 + Math.min(4, wrap(text, w).length) : 0);
  for (const note of notes.slice(0, room)) {
    if (spaced && rows.length) rows.push('');
    const label = clean(note.title || note.slot);
    const lead = note.pinned ? t.gold(t.small) : ' ';
    hit(0, rows.length, w, rowLink('memory', note));
    rows.push(pair(t, lead + ' ' + label, isLocalOnlyContext(note) ? t.sky('local') : '', w));
  }
  if (!notes.length && !app.loading) rows.push(t.muted(app.memory.length ? 'notes locked' : 'no saved notes'));
  if (showDecision && room - rows.length >= 4) {
    rows.push('', t.muted('last decision'));
    const lines = wrap(text, w);
    const count = Math.min(room - rows.length - 1, lines.length, 4);
    for (let i = 0; i < count; i++) {
      hit(0, rows.length, w, rowLink('memory', decision));
      rows.push(i === count - 1 && lines.length > count ? fit(lines[i], w - width(t.more)) + t.more : lines[i]);
    }
  }
  if (room < h) {
    rows.push(...blank(room - rows.length));
    rows.push(shortcuts(t, ['/memory new', '/decision'], w, hit, rows.length));
  }
  return rows;
}

function workRows(app, t, w, h, hit, brief = false) {
  const focus = nextAction(app);
  const request = focus.tab === 'approvals' && focus.item;
  const title = clean(focus.title);
  const task = request && clean(proposalTitle(request));
  const from = request && clean(agentName(request.agent, app.customAgents)) + ' ' + t.next + ' ';
  const source = request && t.muted([clean(request.wallet), chainName(request.chain).replace(/^octra /, '')].filter(Boolean).join(' ' + t.dot + ' '));
  const detail = request ? (width(from + task) <= w ? from + task : task) : clean(focus.detail);
  const summary = t.title(title) + '   ' + detail;
  const rows = brief && width(summary) <= w ? [summary] :
    brief && width(title) > w && request ? [t.title(t.clip('review #' + request.id, w)), t.clip(detail, w)] : [t.title(t.clip(title, w)), t.clip(detail, w)];
  if (source && !brief && h >= 5) rows.push(source);
  const target = focus.create ? { insert: '/handoffs new' } : rowLink(focus.tab, focus.item);
  for (let i = 0; i < Math.min(h, rows.length); i++) hit(0, i, brief ? width(rows[i]) : w, target);
  if (brief) return rows.slice(0, h);
  const { jobs } = summarizeResumeWork(app);
  const room = h - 1;
  for (const job of jobs) {
    if (job.raw === focus.item || rows.length + 3 > room) continue;
    const who = clean(job.claimerLabel || job.toLabel);
    const id = '#' + clean(job.hid);
    const state = job.status === 'claimed' ? t.gold('claimed') : t.muted(clean(job.lifecycle).toLowerCase());
    rows.push('');
    hit(0, rows.length, w, rowLink('handoffs', job.raw));
    rows.push(pair(t, t.sky(id) + '  ' + who, state, w));
    hit(0, rows.length, w, rowLink('handoffs', job.raw));
    rows.push(t.clip(clean(job.title), w));
  }
  if (focus.create && !jobs.length && h >= 6) {
    const reply = app.feed.some(e => {
      const author = chatAuthor(e.kind, app.customAgents);
      return !author.self && author.agent && e.text?.trim();
    });
    const links = [
      reply && ['/make', 'use a reply'],
      ['/resume', 'pick up work'],
      ['/dashboard', 'tasks and questions'],
      ['/cron', 'routines']
    ].filter(Boolean);
    rows.push('');
    for (const [cmd, label] of links.slice(0, h - rows.length)) {
      hit(0, rows.length, w, { insert: cmd });
      rows.push(pad(t.sky(cmd), 13) + t.muted(label));
    }
    return rows;
  }
  rows.push(...blank(room - rows.length));
  rows.push(shortcuts(t, ['/make', '/resume'], w, hit, rows.length));
  return rows;
}

const panels = { wallets: walletRows, agents: agentRows, handoffs: workRows, memory: memoryRows };

function panel(app, t, tab, w, h, hit) {
  const failed = app.errors[tab];
  const count = tab === 'agents' ? readyAgents(app).length + ' ready' :
    tab === 'handoffs' ? '' : String(app[tab].length);
  const detail = failed ? 'unavailable' : app.loading ? 'loading' : count;
  const focus = tab === 'handoffs' ? nextAction(app) : null;
  hit(0, 0, w, focus ? rowLink(focus.tab, focus.item) : { tab });
  const tall = h >= 11;
  const size = h - 2 - Number(tall) * 2;
  const rows = failed && !focus?.item ? [t.gold('/refresh to retry')] :
    panels[tab](app, t, w - 4, size, anchor(hit, 2, tall ? 2 : 1));
  const title = tab === 'handoffs' ? 'current work' : tab;
  const body = [...(tall ? [''] : []), ...rows.slice(0, size)];
  return windowRows(t, title, detail, [...body, ...blank(h - 2 - body.length)], w);
}

function audience(app, t, w, split) {
  const command = app.input.text.startsWith('/');
  const id = chatTarget(app, jumpList(app)[app.match]);
  const local = id === 'local';
  const title = local ? 'local chat' : id === 'onchain' ? 'octra private' : 'shared chat';
  const { items, skippedLocal } = chatExcerpt(app.feed, { includeLocal: local });
  const count = items.length + (items.length === 1 ? ' message' : ' messages');
  const ready = readyAgents(app).includes(id);
  const next = id && t.title(clean(chatHandle(id)));
  const syncBadge = local || id === 'onchain' ? 'sync excluded' :
    app.ephemeralChat || app.chatSyncStatus?.mode === 'memory-only' ? 'memory only' :
    clean(app.chatSyncStatus?.badge || (app.chatSync?.getHeaderBadge?.() || 'this device'));
  const syncTag = syncBadge === 'synced' ? t.mint(syncBadge)
    : syncBadge === 'paused' ? t.gold(syncBadge)
    : syncBadge === 'syncing' || syncBadge.startsWith('queued') ? t.sky(syncBadge)
    : t.muted(syncBadge);
  const baseRoute = ready && next ? t.bright(count) + ' ' + t.next + ' ' + next : '';
  const routeWithSync = baseRoute ? t.join([baseRoute, syncTag]) : (next ? t.join([next, syncTag]) : syncTag);
  const paid = app.chatSyncStatus?.mode === 'sync' && !local && id !== 'onchain';
  const room = w - width(title) - 7;
  const route = paid
    ? [routeWithSync, next && t.join([next, syncTag]), syncTag].find(s => s && width(s) <= room)
    : width(routeWithSync) <= room - 3 ? routeWithSync : baseRoute;
  const preview = t.sky('ctrl+g') + t.muted(' preview');
  const scope = !id ? '' : id === 'onchain' ? app.computeModel ? 'devnet preview' : 'coming soon' :
    !ready ? 'setup required' : local ? (isLoopbackUrl(app.localModel?.url) ? 'includes local turns' : 'remote endpoint') :
    clean(describeAccessScope({
      agentId: id, customAgents: app.customAgents || [], folderGrant: app.folderGrant || null,
      allowUnrestricted: Boolean(app.unrestrictedAgents?.has?.(id))
    }));
  const tag = scope === 'circle only' ? t.mint(scope) : t.gold(t.clip(scope, Math.max(12, w - 16)));
  const skipped = skippedLocal && t.muted(skippedLocal + ' local skipped');
  const detail = t.join([tag, skipped, preview]);
  const caption = route || next || t.muted('@ choose an agent');
  const label = [t.join([caption, detail]), t.join([caption, tag, preview]), t.join([caption, tag]),
    paid && t.join([syncTag, tag]), t.join([caption, preview]), paid && caption,
    tag, caption, next, ''].find(s => s && width(s) <= room) || '';
  const status = [detail, t.join([tag, preview]), tag, preview].find(s => width(s) <= w);
  if (command) return { title, label: split ? '' : w >= 34 ? 'octra command' : '', status: t.muted('octra command') };
  return { title, label: split ? caption : label, status };
}

function compose(app, t, w) {
  const target = promptRoute(app);
  const compact = target === 'octra private' ? 'onchain' : target === 'claude code' ? 'claude' : target;
  const label = w < 36 ? compact : target;
  const prefix = t.title(t.clip(clean(label), Math.max(4, w - 11))) + ' ' + t.sky(t.arrow) + ' ';
  const remaining = Math.max(1, w - width(prefix));
  const hints = app.activeAgent || app.localModel || app.computeModel ? app.feed.length
    ? ['reply here or @ another agent to continue', 'reply or @ another agent', 'reply']
    : ['write a message or type / for commands', 'type a message', 'message']
    : ['choose an agent with @ or type /', '@ agent  / menu', '/ menu'];
  return prefix + inputLine(t, app.input, remaining, hints.find(s => width(s) < remaining) || '');
}

const wrappedMessages = new WeakMap();

export function conversationRows(items, t, w, customAgents = [], starts = null) {
  const lines = [];
  for (const item of items) {
    const { self, label } = chatAuthor(item.kind, customAgents);
    const color = item.kind === 'error' ? t.rose : self || label === 'you' ? t.sky : t.mint;
    const sender = color((self ? 'you ' + t.next + ' ' : '') + clean(label));
    const localMark = isLocalChatEntry(item) ? t.muted('  ' + t.dot + '  local only') : '';
    const fileMark = item.fileDerived ? t.gold('  ' + t.dot + '  derived from ' + clean(item.folder || 'local files')) : '';
    const head = sender + localMark + fileMark;
    const cached = wrappedMessages.get(item);
    const key = item.id ?? cached?.key ?? Symbol();
    let rows;
    if (cached && cached.t === t && cached.w === w && cached.head === head && cached.text === item.text) {
      rows = cached.rows;
    } else {
      if (w >= 58 && width(head) <= 20 && !item.text.includes('\n') && width(item.text) <= (w - 21) * 3) {
        rows = prose(item.text, w - 21).map((s, i) => (i ? space(21) : pad(head, 21)) + t.bright(s));
      } else {
        rows = [t.clip(head, w)];
        for (const s of prose(item.text, w - 2)) rows.push('  ' + s);
      }
      wrappedMessages.set(item, { t, w, head, text: item.text, rows, key });
    }
    starts?.push({ start: lines.length, head, key });
    for (const row of rows) lines.push(row);
    lines.push('');
  }
  lines.pop();
  return lines;
}

function suggestions(app, t, w, h, hit) {
  const items = jumpList(app);
  if (!items.length || h < 1) return [];
  const index = app.match = clamp(app.match, 0, items.length - 1);
  const title = items[0].agent ? (w >= 30 ? 'who replies next?' : 'choose agent') : 'commands';
  const rows = h >= 3 ? [frameHeading(t, title, (index + 1) + '/' + items.length, w)] : [];
  const list = optionRows(t, items, index, w, Math.min(6, h - rows.length));
  const first = optionStart(index, list.length, items.length);
  const spaced = h >= list.length * 2 + 2 + (app.feed.length ? 8 : 0);
  const stride = spaced ? 2 : 1;
  const start = h - 1 - (list.length - 1) * stride;
  list.forEach((line, i) => {
    if (spaced) rows.push('');
    hit(0, start + i * stride, w, { option: first + i });
    rows.push(line);
  });
  return rows;
}

function examples(app, t, w, h, hit) {
  if (w < 30 || h < 2) return [];
  const ready = readyAgents(app).filter(id => id !== 'onchain');
  const first = ready.includes(app.activeAgent) ? app.activeAgent : ready[0];
  const other = ready.find(id => id !== first && id !== 'local');
  if (!first) return [t.muted('press 3 to connect an agent.')];
  const a = clean(chatHandle(first));
  const b = first !== 'local' && other && clean(chatHandle(other));
  const ideas = [[a, 'design a tip jar circle']];
  if (b) ideas.push([b, 'test who can withdraw']);
  const rows = [t.muted(b && h > 2 ? 'try a handoff in chat' : 'try a message')];
  for (const [name, task] of ideas) {
    if (rows.length >= h || width(name + task) + 1 > w) break;
    rows.push(t.title(name) + ' ' + task);
  }
  if (rows.length < 2) return [];
  for (let i = 1; i < rows.length; i++) hit(0, h - rows.length + i, width(rows[i]), { insert: plain(rows[i]) });
  return rows;
}

function thread(app, t, w, h, hit) {
  const reserve = !app.feed.length ? 0 : Math.min(h - 1, w < 58 ? 3 : 2);
  const menu = h > 0 ? suggestions(app, t, w, h - Math.max(0, reserve), anchor(hit, 0, reserve)) : [];
  const size = Math.max(0, h - menu.length);
  const starts = [];
  const lines = conversationRows(app.feed, t, w, app.customAgents, starts);
  const showBar = size >= 4 && lines.length > size;
  const visible = size - Number(showBar);
  if (app.newLines && app.scroll > 0 && app.chatWidth === w) {
    const anchor = starts.find(o => o.key === app.chatAnchor?.key);
    if (anchor) app.scroll = lines.length - visible - anchor.start - app.chatAnchor.offset;
    else app.scroll += Math.max(0, lines.length - app.chatLines);
  }
  app.chatAnchor = null;
  app.newLines = false;
  app.chatWidth = w;
  app.chatLines = lines.length;
  app.pageSize = visible;
  app.maxScroll = Math.max(0, lines.length - visible);
  app.scroll = clamp(app.scroll, 0, app.maxScroll);
  if (!lines.length) {
    const rows = examples(app, t, w, size, hit);
    return [...blank(size - rows.length), ...rows, ...menu];
  }
  const end = lines.length - app.scroll;
  const start = Math.max(0, end - visible);
  const pos = `${start + 1}-${end}/${lines.length}`;
  const entry = starts.findLast(o => o.start <= start);
  if (app.scroll > 0 && entry) app.chatAnchor = { key: entry.key, offset: start - entry.start };
  const continued = entry && entry.start < start && lines[start] ? entry.head : '';
  const page = t.muted(pos + '  ' + t.dot + (app.scroll ? '  esc latest' : '  pgup to scroll'));
  const info = continued ? pair(t, continued, page, w) : t.clip(page, w);
  const rows = lines.slice(start, end);
  return [...(showBar ? [info] : []), ...blank(visible - rows.length), ...rows, ...menu];
}

function chat(app, t, w, h, hit, framed, action = false) {
  const inner = framed ? w - 4 : w;
  const top = [];
  const full = !app.showOverview;
  const info = audience(app, t, inner, framed);
  const start = framed ? 1 : 0;
  const left = framed ? 2 : 0;
  if (framed) hit(0, 0, w, { zoom: true });
  if (action) {
    top.push(...workRows(app, t, inner, 2, anchor(hit, left, start), true), t.rule(inner));
  } else if (full && h >= 13 && w >= 40) {
    let x = 0;
    const names = readyAgents(app).map(id => {
      const label = clean(chatHandle(id));
      if (x + 2 + width(label) <= w) hit(x, 0, width(label) + 2, { agent: id });
      x += width(label) + 4;
      return id === app.activeAgent ? t.title(t.arrow + ' ' + label) :
        (app.runs.has(id) ? t.mint(t.half + ' ' + label) : t.muted('  ' + label));
    }).join('  ');
    const hint = t.sky('@') + t.muted(' choose who replies');
    if (names) top.push(pair(t, names, width(names + hint) + 3 <= w ? hint : '', w));
  }
  const task = app.focusHandoff == null ? null : app.handoffs.find(o => o.hid === app.focusHandoff);
  if (task && !task.locked && h >= 11) {
    const state = handoffStatus(task);
    hit(left, start + top.length, inner, rowLink('handoffs', task));
    top.push(pair(t, t.title('handoff #' + task.hid) + '  ' + clean(task.title || ''), t.muted(clean(state)), inner));
  }
  const foot = [];
  if (framed) {
    const note = info.status || '';
    const gap = inner - width(note) - 1;
    if (!app.input.text.startsWith('/')) hit(left + inner - width(note), h - 3, width(note), { preview: true });
    foot.push((gap > 0 ? t.rule(gap) + ' ' : '') + note);
  } else if (h >= 4) {
    const y = h - (h >= 7 ? 3 : 2);
    hit(0, y, width(info.title) + 2, { zoom: true });
    if (info.label && !app.input.text.startsWith('/')) hit(w - width(info.label), y, width(info.label), { preview: true });
    foot.push(frameHeading(t, info.title, info.label, w));
  }
  foot.push(compose(app, t, inner));
  if (!framed && h >= 7) foot.push(t.rule(w));
  const spaceLeft = h - 2 * start - top.length - foot.length;
  const inset = framed && spaceLeft >= 11 ? 1 : 0;
  const rows = thread(app, t, inner, spaceLeft - inset, anchor(hit, left, start + top.length));
  const body = [...top, ...rows, ...blank(inset), ...foot];
  return framed ? windowRows(t, info.title, plain(t.clip(info.label, w - width(info.title) - 10)), body, w, true) : body;
}

function latestRows(app, t, w, h, hit) {
  const focus = nextAction(app).item;
  const rows = [];
  const add = (tab, item, title, badge) => {
    if (rows.length >= h || item === focus || item.locked) return;
    hit(0, rows.length, w, rowLink(tab, item));
    rows.push(pair(t, clean(title), badge, w));
  };
  for (const p of app.approvals.slice(0, 3)) {
    const badge = p.status === 'pending' ? t.gold('pending') : t.muted(clean(p.status));
    add('approvals', p, '#' + p.id + ' ' + proposalTitle(p), badge);
  }
  for (const job of app.handoffs.slice(0, 3)) {
    add('handoffs', job, '#' + job.hid + ' ' + job.title, t.muted(clean(handoffStatus(job))));
  }
  for (const note of app.memory.slice(0, 3)) {
    add('memory', note, note.title || note.slot, t.muted('r' + clean(note.rev || 1)));
  }
  return rows;
}

function compactDesktop(app, t, w, h, hit) {
  const top = [];
  const primary = app.wallets.find(o => o.is_primary);
  if (primary && w >= 42 && h >= 10) {
    const name = t.title(t.small + ' ' + clean(primary.name));
    const address = primary.address && short(clean(primary.address), 10, 6, t.more);
    const label = w >= 62 && address ? t.bright(address) : name;
    const start = Math.min(width(label) + 3, w - 24);
    hit(0, 0, start, rowLink('wallets', primary));
    top.push(pad(t.clip(label, start - 2), start) + shortcuts(t, walletKeys, w - start, anchor(hit, start, 0), 0));
    const alert = walletAlert(app, t, w);
    if (alert) top.push(alert);
  }
  if (h >= 4) {
    top.push(...workRows(app, t, w, h < 7 && w >= 20 ? 1 : 2, anchor(hit, 0, top.length), true));
  }
  if (w >= 46 && h - top.length >= 13) {
    const columns = w >= 70 ? ['wallets', 'agents', 'latest'] : ['wallets', 'agents'];
    const gap = 1;
    const size = Math.floor((w + gap) / columns.length) - gap;
    const count = Math.min(5, Math.max(3, visibleAgents(app).length), h - top.length - 11);
    const groups = columns.map((tab, i) => {
      const x = (size + gap) * i;
      const cols = i === columns.length - 1 ? w - x : size;
      const right = tab === 'agents' && cols >= 23 ? readyAgents(app).length + ' ready' : '';
      if (tab !== 'latest') hit(x, top.length, cols, { tab });
      const content = tab === 'latest' ? latestRows : panels[tab];
      const rows = app.errors[tab] ? [t.gold('/refresh to retry')] :
        content(app, t, cols - 2, count, anchor(hit, x + 1, top.length + 1), true);
      const body = [...rows.slice(0, count), ...blank(count - rows.length)];
      return windowRows(t, tab, right, body, cols, false, true);
    });
    for (let y = 0; y < count + 2; y++) top.push(groups.map(group => group[y]).join(space(gap)));
  }
  return [...top, ...chat(app, t, w, h - top.length, anchor(hit, 0, top.length), false)];
}

function stack(app, t, tabs, w, h, hit) {
  const gap = tabs.length === 2 && h >= 25 ? 2 : 1;
  const rows = [];
  const sizes = tabs.length === 3 ? [Math.floor(h * 0.31), Math.floor(h * 0.36)] :
    [Math.floor((h - gap) / 2)];
  for (const [i, tab] of tabs.entries()) {
    if (i) rows.push(...blank(gap));
    const n = sizes[i] ?? h - rows.length;
    rows.push(...panel(app, t, tab, w, n, anchor(hit, 0, rows.length)));
  }
  return rows;
}

export function desktop(app, t, w, h, hit) {
  if (!app.showOverview) return chat(app, t, w, h, hit, false);
  if (w < 98 || h < 16) return compactDesktop(app, t, w, h, hit);
  const wide = w >= 140 && h >= 19;
  const gap = w >= 170 ? 3 : 2;
  const height = h >= 24 ? h - 2 : h;
  const offset = Math.floor((h - height) / 2);
  const left = wide ? clamp(Math.floor(w * 0.23), 35, 46) : clamp(Math.floor(w * 0.32), 32, 39);
  const right = wide ? left : 0;
  const center = w - left - gap - (wide ? right + gap : 0);
  const tabs = !wide && height >= 21 ? ['wallets', 'agents', 'memory'] : ['wallets', 'agents'];
  const west = stack(app, t, tabs, left, height, anchor(hit, 0, offset));
  const main = chat(app, t, center, height, anchor(hit, left + gap, offset), true, !wide);
  const east = wide && stack(app, t, ['handoffs', 'memory'], right, height, anchor(hit, w - right, offset));
  const lines = main.map((line, i) => pad(west[i], left) + space(gap) + line + (wide ? space(gap) + east[i] : ''));
  return [...blank(offset), ...lines, ...blank(h - offset - height)];
}
