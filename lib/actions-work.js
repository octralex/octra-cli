import { agentAccess, agentName, readyAgents, sectionItems } from './workspace.js';
import { invalid, labels, items, rows, option as opt } from './ui-helpers.js';
import { clean } from './terminal.js';
import { saveHandoffReview, loadHandoffReviews } from './session.js';
import { ROUTINES_SLOT } from './routines.js';
import { summarizeResumeWork, resumeSummaryFields, extractDoneWhen, jobLifecycleLabel } from './resume.js';
import { sourceFile, readHandoffMarkdown, importHandoffMarkdown, previewHandoff } from './records.js';
import { normalizeSlotName } from './crypto.js';
import { CHAT_SESSION_SLOT, isChatSyncSlot, isLocalOnlyContext, LOCAL_ONLY_TAG, isLocalOnlyHandoff } from './agent-names.js';
import { checkDispatchAccess, describeAccessScope } from './access.js';
import path from 'node:path';
import { circleCapacity } from './circle-storage.js';
import { createCheckout } from './git-checkout.js';
import { formatHandoffMarkdown } from './handoff-markdown.js';
import { saveEntry, searchRecords } from './work-journal.js';
import { workspaceOperation } from './workspace-ops.js';
import { writeExclusive, expandHomePath } from './fs-safe.js';
import { errorMessage } from './errors.js';
import { promptLocalUpgradeCta } from './wizard-local.js';
const brand = 'powered by egregore';
const describe = rows => rows.map(([k, v]) => k + ': ' + v).join('\n');
function demoReader(app) {
  const listHandoffs = async () => ({ handoffs: app.handoffs });
  const listContexts = async () => ({ contexts: app.memory });
  const getHandoff = async id => app.handoffs.find(h => h.hid === id);
  const snapshot = { index: 1, archived: false, listHandoffs, listContexts, listHeaders: async () => [], getHandoff };
  return { workspaceHistory: () => [snapshot], getContext: async slot => app.memory.find(n => n.slot === slot) };
}
export function recordActions(app, ui) {
  const { ask, pick, confirm, info, notify, busy, client, refresh, open, previewOnly } = ui;
  const reader = app.demo ? demoReader(app) : client;
  async function importFile() {
    const mode = await pick('import handoff', [opt('paste', 'paste markdown'), opt('file', 'read markdown file')], brand);
    const filename = mode === 'file' ? expandHomePath(await ask('import handoff', 'markdown file')) : '';
    if (filename === '-') invalid('use paste for terminal input');
    const input = { multiline: true, exact: true };
    const source = filename ? sourceFile(filename) : await ask('import handoff', 'paste markdown', input);
    const modeOpt = !app.demo && client?.workspaceMode ? { workspaceMode: client.workspaceMode } : {};
    const p = previewHandoff(source, { filename, ...modeOpt });
    const head = describe(rows({ from: p.from, to: p.recipients.join(', '), access: p.audience }));
    const fee =
      client?.workspaceMode === 'local'
        ? '0 OCT (local workspace). no agent will start.'
        : 'up to ' + p.max_writes + ' paid calls. no agent will start.';
    const review = [head, ...p.warnings, clean(source, true), fee].join('\n');
    const choices = labels({ back: 'go back', queue: p.recipient && 'queue for @' + p.recipient, archive: 'archive only' });
    const choice = await pick('review markdown', choices, review, 0, { review: true });
    if (!['archive', 'queue'].includes(choice)) return;
    if (app.demo) return previewOnly('import handoff');
    busy('importing handoff');
    const opts = { filename, archive: choice === 'archive', ...modeOpt };
    const result = await importHandoffMarkdown(client, source, { ...opts, confirm: previewHandoff(source, opts).confirm });
    await refresh(false, false);
    const { hid, circle, action, writes, sha256 } = result;
    if (hid && circle === (client.workspaceId || client.circleId)) open('handoffs', hid);
    return info('handoff · ' + action, circle, rows({ hid, writes, sha256 }));
  }
  async function exportFile(job) {
    const has = job.refs?.some(r => r.startsWith('markdown:sha256:'));
    const original = has && (await pick('export handoff', items('original current'), brand)) === 'original';
    if (!app.demo) busy?.('loading handoff markdown');
    const text = app.demo ? formatHandoffMarkdown(job) : await readHandoffMarkdown(client, job.hid, { original });
    if (!app.demo) busy?.('');
    if ((await pick('handoff #' + job.hid, items('back save'), clean(text, true))) !== 'save') return;
    if (app.demo) return previewOnly('export handoff');
    const file = await ask('save markdown', 'new file path', { value: 'handoff-' + job.hid + '.md' });
    writeExclusive(expandHomePath(file), text);
    notify('saved ' + clean(file));
  }
  async function checkout() {
    if (!app.demo && client?.workspaceMode === 'local') return promptLocalUpgradeCta(ui, 'git checkout');
    const warning = 'readable markdown and git history on this device · 0 OCT · no agent gets folder access';
    if (app.demo) return info('checkout · ' + brand, warning);
    const folder = path.resolve(expandHomePath(await ask('git checkout', 'new directory for shared notes and handoffs')));
    if (!(await confirm('create local checkout', [['folder', folder]], 'create checkout', warning))) return;
    busy('creating git checkout');
    const result = await createCheckout(req => workspaceOperation(client, req), folder);
    return info('checkout ready', 'commit edits then review with octra push', rows(result));
  }
  async function capacity() {
    const local = !app.demo && client?.workspaceMode === 'local';
    const title = local ? 'workspace storage' : 'circle storage';
    const msg = local
      ? 'stored encrypted on this device. run /backup to move to an encrypted octra circle.'
      : '--expand-once permits one paid rollover for supported writes on eligible public circles.';
    return info(title, msg, app.demo ? [] : rows(await circleCapacity(client)));
  }
  async function entry(kind, text = '', op = 'add', slot = '') {
    if (app.demo) return previewOnly('records');
    if (!kind || kind === 'reflect') kind = await pick('reflect', items('decision finding pattern'));
    const to = kind === 'question' && op === 'add' ? await ask('ask a teammate', 'recipient handle') : '';
    text ||= await ask(op + ' · ' + kind, 'write an entry', { multiline: true });
    const options = { kind, text, op, slot, to };
    const p = await saveEntry(client, options);
    if (p.existing) return notify('already saved · ' + p.slot);
    const cost = client?.workspaceMode === 'local' ? 'local only (0 OCT, back up in 8 settings)' : 'paid circle write';
    const fields = rows({ entry: clean(text, true), to, slot: p.slot, access: p.visibility, cost });
    if (!(await confirm('review ' + kind, fields, 'save'))) return;
    busy?.('saving ' + kind);
    const r = await saveEntry(client, { ...options, confirm: p.confirm });
    return ui.saved('saved ' + r.slot, 'memory', r.slot);
  }
  async function browse(mode, query = '') {
    const [history, pending] = [mode === 'history', mode === 'dashboard'];
    if ((history || mode === 'search') && !query) query = await ask('find records', 'blank for all', { optional: true });
    busy(client?.workspaceMode === 'local' ? 'reading workspace records' : 'reading circle records');
    const r = await searchRecords(reader, { query, history, pending, limit: 100 });
    if (!r.matches) return info('records', 'no matching records');
    const found = r.results.map(x => opt(x, x.title, x.kind + ' · ' + (x.status || x.source)));
    const row = await pick(mode + ' · ' + r.matches, found, brand);
    if (!row) return;
    const { kind, title, source, status } = row;
    if (['original', 'handoff'].includes(kind)) return info(title, clean(await readHandoffMarkdown(reader, source), true));
    const note = await reader.getContext(source);
    if (!note) return notify('record changed · refresh and try again', true);
    const actions = { question: 'answer', quest: 'note done', todo: 'done cancel' };
    const extra = actions[kind] && ['pending', 'active', 'open'].includes(status) ? items(actions[kind]) : [];
    const op = await pick(title, [opt('open', 'open in memory'), ...extra, opt('back', 'back')], clean(note.body, true));
    if (op === 'open') return open('memory', source);
    if (op && op !== 'back') return entry(kind, '', op, source);
  }
  async function menu(query = '') {
    if (query) return browse('search', query);
    const all = items('search dashboard activity history reflect question quest todo import checkout capacity');
    const key = await pick('records', all, brand);
    const special = { import: importFile, checkout, capacity };
    if (special[key]) return special[key]();
    if (['reflect', 'question', 'quest', 'todo'].includes(key)) return entry(key);
    if (key) return browse(key);
  }
  return { menu, browse, entry, importFile, exportFile, capacity, checkout };
}
export function workActions(app, ui) {
  const { ask, pick, confirm, info, notify, busy, client, refresh, open, owner, records } = ui;
  const agents = () =>
    sectionItems(app, 'agents')
      .filter(a => a.id !== 'onchain')
      .map(a => opt(a.id, agentName(a.id, app.customAgents)));
  async function writeNote(note, old, archive = false) {
    const { slot, title, body, tags = [], pinned: pin } = note;
    if (!app.demo) {
      busy?.(archive ? 'archiving note' : 'saving note');
      await client.putContext({ slot, title, body, tags, pin, archive, expectedRev: old?.rev ?? 0, agent: owner });
      await refresh(false, false);
    } else if (archive) app.memory = app.memory.filter(n => n !== old);
    else if (old) Object.assign(old, note, { rev: old.rev + 1 });
    else app.memory.unshift({ ...note, rev: 1 });
    open('memory', archive ? null : slot);
    notify((archive ? 'archived ' : 'saved ') + slot);
  }
  async function noteForm(old) {
    const slot = old?.slot || normalizeSlotName(await ask('new note · slot', 'for example projects/app'));
    if ([CHAT_SESSION_SLOT, ROUTINES_SLOT].includes(slot) || isChatSyncSlot(slot))
      invalid('slot reserved for routines or shared chat');
    const title = (await ask('note · title', slot, { value: old?.title || '', optional: true })) || slot;
    const body = await ask('note · content', 'paste text', { value: old?.body || '', multiline: true, exact: true });
    const local = client?.workspaceMode === 'local' || app.workspaceMode === 'local';
    const visOpts = local
      ? [
          opt('shared', 'shared', 'visible to connected agents on this device'),
          opt('local-only', 'local-only', 'hidden from cloud agents, visible to you and @local')
        ]
      : [
          opt('shared', 'shared', 'encrypted onchain, visible to connected agents in this circle'),
          opt('local-only', 'local-only', 'encrypted onchain, hidden from cloud agents (you and @local only)')
        ];
    const scope = await pick('note visibility', visOpts, slot, Number(isLocalOnlyContext(old)));
    const pinned = await pick('save note', [opt(false, 'save'), opt(true, 'save and pin')], slot, old?.pinned ? 1 : 0);
    const tags = (old?.tags || []).filter(t => t.toLowerCase() !== LOCAL_ONLY_TAG);
    if (scope === 'local-only') tags.push(LOCAL_ONLY_TAG);
    return writeNote({ slot, title, body, tags, pinned }, old);
  }
  async function noteMenu(o) {
    const key = await pick(o.title || o.slot, items('edit handoff pin raw archive'), o.slot);
    if (key === 'edit') return noteForm(o);
    if (key === 'handoff') return handoffForm('', o.slot);
    if (key === 'pin') return writeNote({ ...o, pinned: !o.pinned }, o);
    if (key === 'raw' && app.demo) return ui.previewOnly('encrypted record');
    if (key === 'raw') {
      busy?.('reading encrypted record');
      const rawRec = await client.getRawContext(o.cid);
      busy?.('');
      return info(o.slot, JSON.stringify(rawRec, null, 2));
    }
    if (key === 'archive' && (await confirm('archive note', [['slot', o.slot]], 'archive'))) return writeNote(o, o, true);
  }
  function resumeWorkMenu() {
    const summary = summarizeResumeWork(app),
      { primaryJob: top, pendingApprovals, charter } = summary;
    const menu = [
      top && ['open_job', 'inspect #' + top.hid, () => handoffMenu(top.raw)],
      top?.status === 'done' && ['review_job', 'review evidence', () => review(top.raw)],
      pendingApprovals.length && ['approvals', 'review requests', () => open('approvals', pendingApprovals[0].id)],
      ['decision', 'log decision', () => records.entry('decision')],
      ['records', 'find previous work', () => records.menu()],
      charter && ['charter', 'open charter', () => open('memory', charter.slot)],
      ['home', 'back to home', () => open('home')]
    ];
    return ui.menuDispatch('resume work', menu, describe(resumeSummaryFields(summary)));
  }
  async function review(o) {
    const { hid } = o;
    if (!app.demo) busy?.('loading handoff details');
    const full = app.demo ? o : await client.getHandoff(hid, true);
    if (!app.demo) busy?.('');
    const previous = app.handoffReviews?.[hid];
    const checkpoints = (full.timeline || []).map(n => (n.locked ? 'locked' : n.agent + ': ' + n.body)).join('\n');
    const [evidence, stage] = [JSON.stringify(full.result, null, 2), jobLifecycleLabel(o, previous)];
    const fields = rows({ job: full.title, stage, criteria: extractDoneWhen(full), evidence, checkpoints });
    const hint = 'personal sign-off on this device';
    if (!(await confirm('review evidence · #' + hid, fields, 'mark reviewed', hint, { review: true }))) return;
    const note = await ask('review note', 'optional', { optional: true, value: previous?.note || '' });
    const record = { status: 'reviewed', note };
    if (app.demo) app.handoffReviews = { ...app.handoffReviews, [hid]: { ...record, reviewed_at: new Date().toISOString() } };
    else {
      const wsId = client.workspaceId || client.circleId;
      saveHandoffReview(wsId, hid, record);
      app.handoffReviews = loadHandoffReviews(wsId);
    }
    notify('handoff #' + hid + ' marked reviewed by you');
  }
  const executeHandoffInChat = (o, id, approved = false) => ui.runAgent(id, ui.handoffWorkPrompt(o), o, { approved });
  async function handoffMenu(o) {
    const { hid, title, status, ctx_slots: slots = [] } = o;
    const [active, reviewLabel] = [['open', 'claimed'].includes(status), status === 'done' && 'review evidence'];
    const start = { review: reviewLabel, run_now: active && 'run now', launch: active && 'interactive session' };
    const claim = (status === 'open' || o.lease_expired) && 'claim for 300 epochs';
    const links = { memory: slots.length && 'linked memory', claim };
    const update = { note: active && 'checkpoint', done: active && 'mark done', release: status === 'claimed' && 'release' };
    const choices = labels({ ...start, ...links, ...update, export: 'export markdown' });
    const choice = await pick('handoff #' + hid, choices, title);
    if (choice === 'review') return review(o);
    if (choice === 'export') return records.exportFile(o);
    if (choice === 'memory') {
      const list = slots.map(s => opt(s, s));
      const slot = slots.length === 1 ? slots[0] : await pick('linked memory', list);
      if (slot.startsWith('records/handoffs/'))
        return info(slot, clean(await readHandoffMarkdown(client, hid, { original: true }), true));
      if (!app.memory.some(n => n.slot === slot)) invalid('linked note unavailable');
      return open('memory', slot);
    }
    if (['run_now', 'launch'].includes(choice)) {
      const list = isLocalOnlyHandoff(o) ? items('local') : agents();
      const index = list.findIndex(x => x.value === o.to_agent);
      const id = await pick('run handoff #' + hid, list, title, Math.max(0, index));
      return choice === 'launch' ? ui.runAgent(id, '', o) : executeHandoffInChat(o, id);
    }
    if (app.demo) return ui.previewOnly('handoff actions');
    if (choice === 'note') {
      const body = await ask('checkpoint note', 'progress', { multiline: true });
      busy?.('saving checkpoint');
      await client.addHandoffNote(hid, { agent: owner, body });
    } else {
      const summary = choice === 'done' ? await ask('mark done', 'result summary') : '';
      if (!(await confirm('update handoff #' + hid, rows({ title, summary }), choice))) return;
      busy?.('updating handoff #' + hid);
      if (choice === 'claim') await client.claimHandoff(hid, { agent: owner, lease: 300 });
      else await client.updateHandoffStatus(hid, choice, { agent: owner, summary });
    }
    return ui.saved('updated handoff #' + hid);
  }
  async function makeHandoffFromReply() {
    const replies = ui.replies().slice(-10).reverse();
    const list = replies.map(r =>
      opt(r, r.kind + ' · ' + r.text.slice(0, 48), r.fileDerived ? 'derived from local files' : 'chat reply')
    );
    return handoffForm('', '', list.length > 1 ? await pick('make handoff · choose reply', list) : replies[0]);
  }
  async function handoffForm(toAgent = '', ctxSlot = '', reply) {
    const local = slot => isLocalOnlyContext(app.memory.find(n => n.slot === slot));
    if (ctxSlot && local(ctxSlot)) toAgent = 'local';
    toAgent ||= await pick('handoff · recipient', [opt('any', 'any agent'), ...agents()]);
    const title = await ask('handoff · request', 'what needs doing?', { value: reply?.text.split('\n')[0].slice(0, 88) || '' });
    const summary = reply
      ? 'done when: ' + (await ask('handoff · done when', 'verifiable condition'))
      : await ask('handoff · instructions', 'context', { optional: true, multiline: true });
    const include =
      reply && (await pick('selected reply excerpt', [opt(true, 'include only this reply'), opt(false, 'omit')], reply.text));
    const body = include ? summary + '\n\nselected excerpt from ' + reply.kind + ':\n' + reply.text : summary;
    const notes = app.memory.filter(n => !n.locked && (['local', 'any'].includes(toAgent) || !isLocalOnlyContext(n)));
    if (!ctxSlot && notes.length) ctxSlot = await pick('link note', [opt('', 'none'), ...notes.map(n => opt(n.slot, n.slot))]);
    const priority = await pick('handoff · priority', items('normal high urgent low'));
    if (ctxSlot && local(ctxSlot)) toAgent = 'local';
    const hfVisOpts = [
      opt('shared', 'shared', 'visible to any connected agent'),
      opt('local', 'local-only', 'hidden from cloud agents, visible to you and @local')
    ];
    if (!reply && toAgent === 'any' && (await pick('handoff visibility', hfVisOpts)) === 'local') toAgent = 'local';
    const [isPrivate, nextSteps] = [toAgent === 'local', reply ? [summary] : []];
    const data = { fromAgent: owner, toAgent, title, summary, body, nextSteps, ctxSlot, priority, isPrivate };
    const access = agentAccess(app, toAgent);
    const run = !app.demo && readyAgents(app).includes(toAgent) && checkDispatchAccess(access).ok;
    const scope = toAgent === 'any' ? 'depends on claimer' : describeAccessScope(access);
    const pinned = notes.flatMap(n => (n.pinned && (isPrivate || !isLocalOnlyContext(n)) ? [n.slot] : [])).join(', ');
    const visibility = isPrivate ? 'local-only' : 'shared';
    const fields = rows({ toAgent, scope, title, body, ctxSlot, priority, pinned, visibility });
    if (reply?.fileDerived && include) fields.push(['warning', 'derived from local files']);
    const hfCost = app.demo
      ? 'preview'
      : client?.workspaceMode === 'local'
        ? 'local only (0 OCT, back up in 8 settings)'
        : 'paid circle write · running also writes progress';
    fields.push(['cost', hfCost]);
    const options = [opt('back', 'back to chat'), opt('queue', 'save to queue'), run && opt('run', 'save and run')];
    const queueLabel = run ? 'save to queue' : undefined;
    const ans = reply
      ? await pick('review handoff before saving', options.filter(Boolean), describe(fields), 0, { review: true })
      : await confirm('review handoff', fields, run ? 'save and run now' : 'create', '', { queueLabel });
    if (!ans || ans === 'back') return;
    const ctx_slots = ctxSlot ? [ctxSlot] : [];
    const draft = { ...data, status: 'open', from_agent: owner, to_agent: toAgent, ctx_slots, private: isPrivate };
    if (!app.demo) busy?.('saving handoff');
    const hid = app.demo ? Math.max(0, ...app.handoffs.map(h => h.hid)) + 1 : (await client.createHandoff(data)).hid;
    if (app.demo) app.handoffs.unshift({ ...draft, hid });
    else await refresh(false, false);
    open('handoffs', hid);
    notify('saved handoff #' + hid);
    if (!run || !(ans === true || ans === 'run')) return;
    const job = app.handoffs.find(h => h.hid === hid) || { ...draft, hid };
    try {
      await executeHandoffInChat(job, toAgent, true);
    } catch (err) {
      if (typeof err === 'symbol') throw err;
      await ui.recoverSavedHandoff(job, errorMessage(err));
    }
  }
  return { writeNote, noteForm, noteMenu, resumeWorkMenu, handoffMenu, executeHandoffInChat, makeHandoffFromReply, handoffForm };
}
