import * as ws from './workspace.js';
import { pair, blank, clamp, middleClip, stateMark, agentBadge } from './screen-layout.js';
import { frameHeading, optionRows, optionStart, prose, setScroll } from './screen-layout.js';
import { clean, width, pad, space, fit, inputLine, plain } from './terminal.js';
import { short } from './portal.js';
import { isPresent } from './ui-helpers.js';
import { isOutdatedCircleVersion } from './agent-names.js';
import { chatAuthor, chatTarget, chatExcerpt, chatHandle, isLocalChatEntry } from './chat.js';
import { formatAgentMessage } from './chat-format.js';
import { isLoopbackUrl } from './rpc.js';
import { describeAccessScope } from './access.js';
import { LOCAL_HEADER_CTA } from './wizard-local.js';
import { formatOctUsd, formatUsdPrice } from './octra-price.js';
export const walletKeys = ['/send', '/receive', '/encrypt', '/stealth', '/claim', '/decrypt'];
export const anchor = (hit, x, y) => (col, row, length, target) => hit(x + col, y + row, length, target);
export const rowLink = (tab, item) => ({ tab, id: ws.itemId(tab, item) });
export const visibleAgents = app =>
  ws.sectionItems(app, 'agents').filter(a => a.installed || a.checking || app.runs.has(a.id) || a.comingSoon);
export function windowRows(t, title, detail, rows, w, main = false, dense = false) {
  const [tl, tr, bl, br] = t.ascii ? '++++' : '┌┐└┘';
  const [bar, gutter] = [t.line(t.bar), dense ? '' : ' '];
  const [inner, label] = [w - 2 - 2 * gutter.length, main ? t.badge(' ' + title + ' ') : ' ' + t.title(title) + ' '];
  const end = detail ? ' ' + t.muted(detail) + ' ' : '';
  const head = t.line(tl + t.lineChar) + label + t.rule(w - width(label) - width(end) - 4) + end + t.line(t.lineChar + tr);
  const body = rows.map(line => bar + gutter + pad(fit(line, inner), inner) + gutter + bar);
  return [head, ...body, t.line(bl + t.lineChar.repeat(w - 2) + br)];
}
export function shortcuts(t, labels, w, hit, y) {
  const parts = [];
  for (const cmd of labels) {
    const x = width(t.join(parts)) + (parts.length ? 3 : 0);
    if (x + width(cmd) > w) break;
    hit(x, y, width(cmd), { insert: cmd });
    parts.push(t.sky(cmd));
  }
  return t.join(parts);
}
function audience(app, t, w, split) {
  const id = chatTarget(app, ws.jumpList(app)[app.match]);
  const [local, compute] = [id === 'local', id === 'onchain'];
  const title = local ? 'local chat' : compute ? 'octra private' : 'shared chat';
  if (app.input.text.startsWith('/')) return { title, label: split ? '' : 'octra command', status: 'octra command' };
  const { items, skippedLocal } = chatExcerpt(app.feed, { includeLocal: local });
  const routeScope = isLoopbackUrl(app.localModel?.url) ? 'includes local turns' : 'remote endpoint';
  const scope = local ? routeScope : describeAccessScope(ws.agentAccess(app, id));
  const [room, count] = [Math.max(0, w - width(title) - 7), items.length + (items.length === 1 ? ' message' : ' messages')];
  const next = id ? clean(chatHandle(id)) : '@ choose an agent';
  const mode = app.ephemeralChat ? 'memory only' : clean(app.chatSyncStatus?.badge || 'this device');
  const [badge, route] = [local || compute ? 'sync excluded' : mode, count + ' ' + t.next + ' ' + next];
  const status = t.clip(t.join([skippedLocal && skippedLocal + ' local skipped', clean(scope), 'ctrl+g preview']), w);
  const remoteLocal = local && Boolean(app.localModel?.url) && !isLoopbackUrl(app.localModel?.url);
  const remoteShort = next + '  remote endpoint';
  const short = remoteLocal ? remoteShort : app.chatSyncStatus?.mode === 'sync' ? badge : route;
  const choices = [
    t.join([route, badge, status]),
    remoteLocal && t.join([route, 'remote endpoint', badge]),
    t.join([route, badge]),
    short,
    remoteLocal ? remoteShort : next,
    next
  ].filter(Boolean);
  return { title, label: choices.find(s => width(s) <= room) || '', status };
}
function workRows(app, t, w, h, hit) {
  const { item, tab, title, detail, create } = ws.nextAction(app);
  const req = tab === 'approvals' && item;
  const [name, sub] = [req && width(title) > w ? 'review #' + req.id : clean(title), clean(req ? ws.proposalTitle(req) : detail)];
  const rows = width(name + sub) + 3 <= w ? [t.title(name) + '   ' + sub] : [t.title(t.clip(name, w)), t.clip(sub, w)];
  const target = create ? { insert: '/handoffs new' } : rowLink(tab, item);
  for (let i = 0; i < Math.min(h, rows.length); i++) hit(0, i, w, target);
  return rows.slice(0, h);
}
const panelCommands = {
  wallets: walletKeys,
  handoffs: ['/make', '/resume'],
  agents: ['/model', '/dir'],
  memory: ['/memory new', '/decision']
};
function panel(app, t, tab, w, h, hit, compact = false) {
  const [inner, room] = [w - (compact ? 2 : 4), h - 2];
  const [rows, link] = [[], anchor(hit, compact ? 1 : 2, 1)];
  const [agents, wallets, jobs, latest] = [tab === 'agents', tab === 'wallets', tab === 'handoffs', tab === 'latest'];
  hit(0, 0, w, { tab: latest ? (app.handoffs.length ? 'handoffs' : 'memory') : tab });
  const commands = compact ? [] : panelCommands[tab] || [];
  const limit = room - Number(commands.length > 0);
  if (jobs) rows.push(...workRows(app, t, inner, limit, link));
  const visible = agents ? visibleAgents(app) : latest ? [...app.handoffs, ...app.memory] : ws.sectionItems(app, tab);
  const start = optionStart(agents ? visible.findIndex(x => x.id === app.activeAgent) : 0, Math.max(1, limit), visible.length);
  for (const row of visible.slice(start)) {
    if (rows.length >= limit) break;
    const [target, on] = [latest ? (row.hid ? 'handoffs' : 'memory') : tab, agents && row.id === app.activeAgent];
    const [name, sub] = ws.describe(app, target, row);
    if (wallets) {
      const knownBal = ws.balance(app, row);
      const cachedBal = ws.getWalletCache(app, app.balances, row);
      const balErr = cachedBal?.error || (row.is_primary ? app.status?.balance_error : '');
      const [netLabel, netShort] = [ws.walletNetwork(app, row), ws.walletCompactNetwork(app, row)];
      const rawBal = knownBal || (balErr ? 'unavailable' : row.is_primary ? 'check' : '');
      const bal = app.demo && knownBal ? knownBal + ' (sample)' : rawBal;
      const octUsd =
        !app.demo && row.is_primary && knownBal && app.octPriceUsd && (app.network || 'mainnet') === 'mainnet'
          ? formatOctUsd(knownBal.split(' ')[0], app.octPriceUsd)
          : '';
      const [rowW, gap, rawName] = [compact ? inner : inner - 1, compact ? 1 : 2, clean(name)];
      const balWithUsd = octUsd ? `${bal} (${octUsd})` : bal;
      const useUsd = octUsd && width(clean(balWithUsd)) + Math.min(width(rawName), 8) + gap <= rowW;
      const balText = useUsd ? balWithUsd : bal;
      const addr = row.address ? short(row.address, 9, 6, t.more) : '';
      const titleOf = s => (row.is_primary ? t.title(s) : s);
      const rightText = !balText
        ? ''
        : balErr
          ? t.gold(clean(balText))
          : row.is_primary && knownBal
            ? t.mint(clean(balText))
            : t.muted(clean(balText));
      const leftAvail = balText ? rowW - width(clean(balText)) - gap : rowW;
      const hasSubLine = !compact && rows.length + 1 < limit;
      const sep = compact ? ' ' : '  ';
      let [leftText, netShown, addrShown, stackedCompact] = ['', false, false, false];
      if (!compact && addr && width(rawName + '  ' + netLabel + '  ' + addr) <= leftAvail) {
        leftText = titleOf(rawName) + '  ' + t.muted(netLabel + '  ' + addr);
        netShown = addrShown = true;
      } else if (width(rawName + sep + netLabel) <= leftAvail) {
        leftText = titleOf(rawName) + sep + t.muted(netLabel);
        netShown = true;
      } else if ((!hasSubLine || compact) && width(rawName + ' ' + netShort) <= leftAvail) {
        leftText = titleOf(rawName) + ' ' + t.muted(netShort);
        netShown = true;
      } else if ((!hasSubLine || compact) && leftAvail - width(netShort) - 1 >= Math.min(width(rawName), 6)) {
        const clipped = middleClip(rawName, leftAvail - width(netShort) - 1, t.more);
        leftText = titleOf(clipped) + ' ' + t.muted(netShort);
        netShown = true;
      } else if (hasSubLine) {
        leftText = titleOf(middleClip(rawName, Math.max(4, leftAvail), t.more));
      } else if (compact && rightText && rows.length + 1 < limit) {
        const nMax = Math.max(4, rowW - width(netShort) - 1);
        link(0, rows.length, inner, rowLink(target, row));
        rows.push(pair(t, titleOf(middleClip(rawName, nMax, t.more)), t.muted(netShort), rowW, 1));
        link(0, rows.length, inner, rowLink(target, row));
        rows.push('  ' + fit(rightText, Math.max(1, rowW - 2)));
        stackedCompact = true;
      } else {
        leftText = titleOf(middleClip(rawName, Math.max(4, leftAvail), t.more));
      }
      if (!stackedCompact) {
        const line = pair(t, leftText, rightText, rowW, gap);
        link(0, rows.length, inner, rowLink(target, row));
        rows.push(line);
        if (!addrShown && (addr || !netShown) && !compact && rows.length < limit) {
          link(0, rows.length, inner, rowLink(target, row));
          const subLeft = netShown ? addr : [netLabel, addr].filter(Boolean).join('  ');
          const subRight = !balText.includes('~$') && octUsd ? t.muted(octUsd) : '';
          rows.push(
            subRight ? pair(t, t.muted('  ' + subLeft), subRight, rowW, 1) : t.muted('  ' + fit(subLeft, Math.max(1, inner - 2)))
          );
        }
      }
      continue;
    }
    const mark = agents ? (on ? t.arrow : ' ') + ' ' + stateMark(t, row, app.runs.has(row.id)) + ' ' : '';
    const label = mark + (row.hid ? '#' + clean(row.hid) + ' ' : '') + clean(name);
    const hint = agents ? agentBadge(app, t, row) : row.pinned ? 'pinned' : clean(sub);
    const line = pair(t, label, agents ? hint : t.muted(clean(hint)), inner - 1, 1);
    link(0, rows.length, inner, agents && ws.readyAgents(app).includes(row.id) ? { agent: row.id } : rowLink(target, row));
    rows.push(on ? t.focus(pad(line, inner)) : line);
  }
  if (wallets && !compact && rows.length < limit) {
    if (!app.demo && app.workspaceMode === 'local') {
      const st = app.backupJob?.status;
      const cta =
        st === 'running'
          ? 'backup running, open /backup'
          : st === 'paused'
            ? 'backup paused, run /backup'
            : st === 'complete'
              ? 'backup verified, run /backup to open Circle'
              : LOCAL_HEADER_CTA;
      link(0, rows.length, inner, { upgradeCta: true });
      rows.push(t.gold(cta));
    } else {
      const { meta, address } = app.status || {};
      if (address && address === meta?.owner && isOutdatedCircleVersion(meta.version))
        rows.push(t.gold('circle update ready · run /upgrade'));
    }
  }
  rows.push(...blank(limit - rows.length));
  if (commands.length) rows.push(shortcuts(t, commands, inner, link, rows.length));
  const priceDetail =
    wallets && !compact && app.demo
      ? 'sample preview'
      : wallets && !compact && app.octPriceUsd && (app.network || 'mainnet') === 'mainnet'
        ? 'OCT ' + formatUsdPrice(app.octPriceUsd)
        : '';
  return windowRows(t, tab, priceDetail, rows.slice(0, room), w, false, compact);
}
function compactDesktop(app, t, w, h, hit) {
  const top = [];
  if (w >= 42 && h >= 10) top.push(shortcuts(t, walletKeys, w, hit, 0));
  if (h >= 4) top.push(...workRows(app, t, w, h < 7 && w >= 20 ? 1 : 2, anchor(hit, 0, top.length)));
  if (w >= 46 && h - top.length >= 13) {
    const tabs = w >= 70 ? ['wallets', 'agents', 'latest'] : ['wallets', 'agents'];
    const height = Math.min(7, h - top.length - 9);
    const walletsW = tabs.length === 3 ? Math.min(36, Math.max(24, w - 41)) : Math.min(34, Math.ceil((w - 1) * 0.56));
    const rem = w - (tabs.length - 1) - walletsW;
    const agentsW = Math.max(21, Math.ceil(rem / 2));
    const widths = tabs.length === 3 ? [walletsW, agentsW, rem - agentsW] : [walletsW, rem];
    let x = 0;
    const groups = tabs.map((tab, i) => {
      const g = panel(app, t, tab, widths[i], height, anchor(hit, x, top.length), true);
      x += widths[i] + 1;
      return g;
    });
    for (let i = 0; i < height; i++) top.push(groups.map(g => g[i]).join(' '));
  }
  return [...top, ...chat(app, t, w, h - top.length, anchor(hit, 0, top.length), false)];
}
function stack(app, t, tabs, w, h, hit) {
  const [gap, rows] = [tabs.length === 2 && h >= 25 ? 2 : 1, []];
  const sizes = tabs.length === 3 ? [Math.floor(h * 0.31), Math.floor(h * 0.36)] : [Math.floor((h - gap) / 2)];
  for (const [i, tab] of tabs.entries()) {
    if (i) rows.push(...blank(gap));
    rows.push(...panel(app, t, tab, w, sizes[i] ?? h - rows.length, anchor(hit, 0, rows.length)));
  }
  return rows;
}
export function desktop(app, t, w, h, hit) {
  if (!app.showOverview) return chat(app, t, w, h, hit, false);
  if (w < 98 || h < 16) return compactDesktop(app, t, w, h, hit);
  const [wide, gap, height] = [w >= 140 && h >= 19, w >= 170 ? 3 : 2, h >= 24 ? h - 2 : h];
  const offset = Math.floor((h - height) / 2);
  const left = wide
    ? w >= 160
      ? clamp(Math.floor(w * 0.26), 42, 56)
      : clamp(Math.floor(w * 0.23), 35, 46)
    : clamp(Math.floor(w * 0.32), 32, 39);
  const tabs = !wide && height >= 21 ? ['wallets', 'agents', 'memory'] : ['wallets', 'agents'];
  const west = stack(app, t, tabs, left, height, anchor(hit, 0, offset));
  const main = chat(app, t, w - (left + gap) * (wide ? 2 : 1), height, anchor(hit, left + gap, offset), true, !wide);
  const east = wide && stack(app, t, ['handoffs', 'memory'], left, height, anchor(hit, w - left, offset));
  const lines = main.map((line, i) => pad(west[i], left) + space(gap) + line + (wide ? space(gap) + east[i] : ''));
  return [...blank(offset), ...lines, ...blank(h - offset - height)];
}
function compose(app, t, w) {
  const target = ws.promptRoute(app);
  const compact = target === 'octra private' ? 'onchain' : target === 'claude code' ? 'claude' : target;
  const prefix = t.title(t.clip(clean(w < 36 ? compact : target), Math.max(4, w - 11))) + ' ' + t.sky(t.arrow) + ' ';
  const remaining = Math.max(1, w - width(prefix));
  const reply = ['reply here or @ another agent to continue', 'reply or @ another agent', 'reply'];
  const start = ['write a message or type / for commands', 'type a message', 'message'];
  const choose = ['choose an agent with @ or type /', '@ agent  / menu', '/ menu'];
  const hints = app.activeAgent || app.localModel || app.computeModel ? (app.feed.length ? reply : start) : choose;
  return prefix + inputLine(t, app.input, remaining, hints.find(s => width(s) < remaining) || '');
}
const wrappedMessages = new WeakMap();
export function conversationRows(items, t, w, customAgents = [], starts = null) {
  const lines = [];
  for (const item of items) {
    const { self, peer, label } = chatAuthor(item.kind, customAgents);
    const color = item.kind === 'error' ? t.rose : self || label === 'you' ? t.sky : peer ? t.gold : t.mint;
    const who = self ? 'you ' + t.next + ' ' : peer ? clean(peer) + ' ' + t.next + ' ' : '';
    const sender = color(who + clean(label));
    const localMark = isLocalChatEntry(item) ? t.muted('  ' + t.dot + '  local only') : '';
    const fileMark = item.fileDerived ? t.gold('  ' + t.dot + '  derived from ' + clean(item.folder || 'local files')) : '';
    const head = sender + localMark + fileMark;
    let entry = wrappedMessages.get(item);
    if (!entry || entry.t !== t || entry.head !== head || entry.text !== item.text) {
      entry = { t, head, text: item.text, key: item.id ?? entry?.key ?? Symbol(), byW: new Map() };
      wrappedMessages.set(item, entry);
    }
    let rows = entry.byW.get(w);
    if (!rows) {
      const isAgent = !self && !peer && item.kind !== 'error';
      if (w >= 58 && width(head) <= 20 && !item.text.includes('\n')) {
        const inline = isAgent ? formatAgentMessage(item.text, t, w - 21) : prose(item.text, w - 21).map(t.bright);
        if (inline.length <= 3) rows = inline.map((s, i) => (i ? space(21) : pad(head, 21)) + s);
      }
      if (!rows) {
        const body = isAgent ? formatAgentMessage(item.text, t, Math.max(1, w - 2)) : prose(item.text, w - 2);
        rows = [t.clip(head, w), ...body.map(s => (s ? '  ' + s : ''))];
      }
      if (entry.byW.size >= 2) entry.byW.delete(entry.byW.keys().next().value);
      entry.byW.set(w, rows);
    }
    starts?.push({ start: lines.length, head, key: entry.key });
    for (const row of rows) lines.push(row);
    lines.push('');
  }
  lines.pop();
  return lines;
}
function suggestions(app, t, w, h, hit) {
  const items = ws.jumpList(app);
  if (!items.length || h < 1) return [];
  const index = (app.match = clamp(app.match, 0, items.length - 1));
  const title = items[0].agent ? (w >= 30 ? 'who replies next?' : 'choose agent') : 'commands';
  const rows = h >= 3 ? [frameHeading(t, title, index + 1 + '/' + items.length, w)] : [];
  const list = optionRows(t, items, index, w, Math.min(6, h - rows.length));
  const [first, spaced] = [optionStart(index, list.length, items.length), h >= list.length * 2 + 2 + (app.feed.length ? 8 : 0)];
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
  const ready = ws.readyAgents(app).filter(id => id !== 'onchain');
  const first = ready.includes(app.activeAgent) ? app.activeAgent : ready[0];
  if (!first) return [t.muted('press 3 to connect an agent.')];
  const other = first !== 'local' && ready.find(id => id !== first && id !== 'local');
  const ideas = [[clean(chatHandle(first)), 'design a tip jar circle']];
  if (other) ideas.push([clean(chatHandle(other)), 'test who can withdraw']);
  const rows = [t.muted(other && h > 2 ? 'try a handoff in chat' : 'try a message')];
  for (const [name, task] of ideas) if (rows.length < h && width(name + task) + 1 <= w) rows.push(t.title(name) + ' ' + task);
  if (rows.length < 2) return [];
  for (let i = 1; i < rows.length; i++) hit(0, h - rows.length + i, width(rows[i]), { insert: plain(rows[i]) });
  return rows;
}
function thread(app, t, w, h, hit) {
  const reserve = !app.feed.length ? 0 : Math.min(h - 1, w < 58 ? 3 : 2);
  const menu = h > 0 ? suggestions(app, t, w, h - Math.max(0, reserve), anchor(hit, 0, reserve)) : [];
  const [size, starts] = [Math.max(0, h - menu.length), []];
  const lines = conversationRows(app.feed, t, w, app.customAgents, starts);
  const showBar = size >= 4 && lines.length > size;
  const visible = size - Number(showBar);
  if (app.newLines && app.scroll > 0 && app.chatWidth === w) {
    const anchor = starts.find(o => o.key === app.chatAnchor?.key);
    if (anchor) app.scroll = lines.length - visible - anchor.start - app.chatAnchor.offset;
    else app.scroll += Math.max(0, lines.length - app.chatLines);
  }
  Object.assign(app, { chatAnchor: null, newLines: false, chatWidth: w, chatLines: lines.length });
  setScroll(app, lines.length, visible);
  if (!lines.length) {
    const rows = examples(app, t, w, size, hit);
    return [...blank(size - rows.length), ...rows, ...menu];
  }
  const end = lines.length - app.scroll;
  const start = Math.max(0, end - visible);
  const entry = starts.findLast(o => o.start <= start);
  if (app.scroll > 0 && entry) app.chatAnchor = { key: entry.key, offset: start - entry.start };
  const continued = entry && entry.start < start && lines[start] ? entry.head : '';
  const page = t.muted(`${start + 1}-${end}/${lines.length}` + '  ' + t.dot + (app.scroll ? '  esc latest' : '  pgup to scroll'));
  const [info, rows] = [continued ? pair(t, continued, page, w) : t.clip(page, w), lines.slice(start, end)];
  return [...(showBar ? [info] : []), ...blank(visible - rows.length), ...rows, ...menu];
}
export function chat(app, t, w, h, hit, framed, action = false) {
  const [inner, top] = [framed ? w - 4 : w, []];
  const info = audience(app, t, inner, framed);
  const [start, left] = framed ? [1, 2] : [0, 0];
  if (framed) hit(0, 0, w, { zoom: true });
  if (action) top.push(...workRows(app, t, inner, 2, anchor(hit, left, start)), t.rule(inner));
  else if (!app.showOverview && h >= 13 && w >= 40) {
    let x = 0;
    const render = id => {
      const label = clean(chatHandle(id)),
        n = width(label) + 2;
      if (x + n <= w) hit(x, 0, n, { agent: id });
      x += n + 2;
      if (id === app.activeAgent) return t.title(t.arrow + ' ' + label);
      return app.runs.has(id) ? t.mint(t.half + ' ' + label) : t.muted('  ' + label);
    };
    const [names, hint] = [ws.readyAgents(app).map(render).join('  '), t.sky('@') + t.muted(' choose who replies')];
    if (names) top.push(pair(t, names, width(names + hint) + 3 <= w ? hint : '', w));
  }
  const task = !isPresent(app.focusHandoff) ? null : app.handoffs.find(o => o.hid === app.focusHandoff);
  if (task && !task.locked && h >= 11) {
    const state = ws.handoffStatus(task);
    hit(left, start + top.length, inner, rowLink('handoffs', task));
    top.push(pair(t, t.title('handoff #' + clean(task.hid)) + '  ' + clean(task.title || ''), t.muted(clean(state)), inner));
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
