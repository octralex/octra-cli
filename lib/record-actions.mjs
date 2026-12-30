import fs from 'node:fs';
import path from 'node:path';
import { circleCapacity } from './circle-storage.mjs';
import { createCheckout } from './git-checkout.mjs';
import { formatHandoffMarkdown } from './handoff-markdown.mjs';
import { importHandoffMarkdown, previewHandoff, readHandoffMarkdown } from './records.mjs';
import { sourceFile } from './records-command.mjs';
import { clean } from './terminal.mjs';
import { saveEntry, searchRecords } from './work-journal.mjs';
import { workspaceOperation } from './workspace-ops.mjs';

const item = (value, label, hint = '') => ({ value, label, hint });
const brand = 'Powered by Egregore';
const activity = {
  question: [['answer', 'answer question']],
  quest: [['note', 'add a contribution'], ['done', 'complete quest']],
  todo: [['done', 'mark done'], ['cancel', 'cancel todo']]
};
const fields = s => clean(s, true);

export function recordActions(app, ui) {
  const { ask, pick, confirm, info, notify, busy, client, refresh, open, previewOnly } = ui;
  const run = request => workspaceOperation(client, request);
  const reader = app.demo ? {
    async *workspaceHistory() {
      yield {
        index: 1, archived: false,
        listHandoffs: async () => ({ handoffs: app.handoffs }),
        listContexts: async () => ({ contexts: app.memory }),
        listHeaders: async () => [],
        getHandoff: async id => app.handoffs.find(h => h.hid === id)
      };
    },
    getContext: async slot => app.memory.find(n => n.slot === slot)
  } : client;

  async function importFile() {
    const mode = await pick('import handoff', [
      item('paste', 'paste Markdown', 'one handoff'), item('file', 'read a file', 'choose a single Markdown file')
    ], brand);
    const filename = mode === 'file' ? await ask('import handoff', 'path to one Markdown file') : '';
    if (filename === '-') throw new Error('use paste Markdown for terminal input');
    const source = filename ? sourceFile(filename) : await ask('import handoff', 'paste Markdown', { multiline: true, exact: true });
    const opts = { filename };
    let plan = previewHandoff(source, opts);
    const review = [
      'from  ' + (plan.from || 'unknown') + '   ·   to  ' + (plan.recipients.join(', ') || 'unspecified'),
      'access  ' + plan.audience, ...plan.warnings, '', fields(source),
      '', 'Save makes up to ' + plan.max_writes + ' paid Circle calls. No agent will start.'
    ].join('\n');
    const choice = await pick('review Markdown', [
      item('back', 'go back'),
      plan.recipient && item('queue', 'queue for @' + plan.recipient, 'save original and open a job'),
      item('archive', 'archive only', 'keep the original without assigning work')
    ], review, 0, { longPick: true, review: true });
    if (choice === 'back' || !choice) return;
    if (app.demo) return previewOnly('import handoff');
    if (choice === 'archive') {
      opts.archive = true;
      plan = previewHandoff(source, opts);
    }
    busy('saving handoff');
    const result = await importHandoffMarkdown(client, source, { ...opts, confirm: plan.confirm });
    await refresh(false, false);
    if (result.hid && result.circle === client.circleId) open('handoffs', result.hid);
    return info(result.action === 'existing' ? 'already saved' : 'saved to Circle',
      result.hid ? 'Open the handoff to run or review it.' : 'Find the original in /records under history.', [
        ['handoff', result.hid ? '#' + result.hid : 'archived'], ['source', result.sha256], ['writes', String(result.writes)]
      ]);
  }

  async function exportFile(job) {
    const hasOriginal = job.refs?.some(r => r.startsWith('markdown:sha256:'));
    const kind = hasOriginal ? await pick('export handoff', [
      item('original', 'original Markdown', 'keep the exact bytes'), item('current', 'current handoff', 'include evidence and progress')
    ], brand) : 'current';
    const text = app.demo ? formatHandoffMarkdown(job) : await readHandoffMarkdown(client, job.hid, { original: kind === 'original' });
    const save = await pick('handoff #' + job.hid, [
      item('back', 'go back'), item('save', 'save readable Markdown', 'new file only · 0 OCT')
    ], fields(text), 0, { longPick: true });
    if (save !== 'save') return;
    if (app.demo) return previewOnly('export handoff');
    const file = await ask('save Markdown', 'new file path', { value: 'handoff-' + job.hid + '.md' });
    fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
    return notify('saved ' + clean(file));
  }

  async function checkout() {
    if (app.demo) return info('checkout  /  ' + brand, 'A new private Git folder contains readable Markdown. Your Circle stays available without Git. This preview writes nothing.', [
      ['notes', 'memory/charter.md and memory/decisions.md'], ['jobs', 'handoffs/index.md and dated handoffs'],
      ['refresh', 'octra checkout refresh'], ['share a note', 'octra checkout share memory/charter.md'], ['save Git history', 'octra push']
    ]);
    const folder = await ask('Git checkout', 'new directory for readable Markdown', {
      description: brand + '\nKeep Git optional. Your Circle remains available on every device.'
    });
    const yes = await confirm('create local checkout', [
      ['folder', path.resolve(folder)], ['access', 'readable Markdown and Git history on this device'],
      ['contents', 'saved main branch or shared Circle notes and handoffs'], ['cost', '0 OCT · no agent gets folder access']
    ], 'create checkout');
    if (!yes) return;
    busy('opening Circle memory');
    const result = await createCheckout(run, folder);
    return info('checkout ready', 'Commit local edits, then run octra push inside this folder to review. Use octra checkout refresh to see newer Circle records.',
      [['directory', result.directory], ['files', String(result.files)], ['source', result.source]]);
  }

  async function capacity() {
    if (app.demo) return info('Circle storage  /  preview', 'When a public Circle needs room, an approved save can spawn a successor. Reopen the first address to resume.', [
      ['Circle 1','finished jobs and their evidence'], ['Circle 2','open jobs, permissions and current notes'],
      ['expansion','one paid link per --expand-once approval']
    ]);
    const r = await circleCapacity(client);
    return info('Circle storage', r.expandable
      ? 'When space runs low, --expand-once on a supported save allows one paid rollover. Open the original address to follow the link.'
      : 'Automatic expansion needs the owner of a compatible public Circle.', [
      ['Circle ' + r.index, r.circle], ['previous', r.previous || 'first Circle'],
      ['used', r.used + ' bytes'], [r.limit_source, r.limit + ' bytes'], ['space', r.needs_space ? 'low' : 'available']
    ]);
  }

  async function entry(kind, text = '', op = 'add', slot = '') {
    if (app.demo) return info('records  /  offline preview', 'Capture a decision, finding, question, quest or todo. Every entry can be reviewed before it is saved.', [
      ['question','Which receipt proves the change?'], ['quest','Trace activity from claim through review.'], ['todo','Check the final result.']
    ]);
    if (!kind || kind === 'reflect') kind = await pick('reflect', [item('decision','decision'),item('finding','finding'),item('pattern','pattern')]);
    const to = kind === 'question' && op === 'add' ? await ask('ask a teammate', 'recipient handle') : '';
    const body = text || await ask(op === 'add' ? 'new ' + kind : op + ' · ' + kind, 'write a short entry', { multiline: true });
    const options = { kind, op, text: body, slot, to };
    const p = await saveEntry(client, options);
    if (p.existing) return notify('already saved · ' + p.slot);
    const yes = await confirm('review ' + kind, [
      ['entry', fields(body)], ...(to ? [['to', to]] : []), ['slot',p.slot], ['access',p.visibility], ['cost','paid Circle write']
    ], 'save', kind === 'question' ? 'Saves a question for the recipient. No message is sent outside the Circle.' : '');
    if (!yes) return;
    busy('saving encrypted record');
    const r = await saveEntry(client, { ...options, confirm: p.confirm });
    await refresh(false, false);
    open('memory', r.slot);
    notify('saved ' + r.slot);
  }

  async function browse(mode, query = '') {
    const search = mode === 'search' || mode === 'history';
    if (search && !query) query = await ask('find records', 'words, name, reference or blank for all', { optional: true });
    busy(mode === 'history' ? 'reading linked Circles' : 'reading Circle records');
    const r = await searchRecords(reader, { query, history: mode === 'history', pending: mode === 'dashboard', limit: 100 });
    if (!r.matches) return info('records', query ? 'No matching records.' : 'No records here yet.');
    const row = await pick(mode + ' · ' + r.matches, r.results.map(x => item(x, x.title, x.kind + ' · ' + (x.status || x.source))), brand);
    if (!row) return;
    if (row.kind === 'original' || row.kind === 'handoff') {
      return info(row.title, fields(await readHandoffMarkdown(reader, row.source)), [['source',row.source]]);
    }
    const note = await reader.getContext(row.source);
    if (!note) return notify('record changed · refresh and try again', true);
    const choices = ['pending','active','open'].includes(row.status) ? (activity[row.kind] || []) : [];
    const opt = await pick(row.title, [
      item('open','open in memory', row.source), ...choices.map(([k,v])=>item(k,v)), item('back','go back')
    ], fields(note.body), 0, { longPick: true });
    if (opt === 'open') return open('memory', row.source);
    if (opt && opt !== 'back') return entry(row.kind, '', opt, row.source);
  }

  async function menu(query = '') {
    if (query) return browse('search', query);
    const selected = await pick('records', [
      item('search','find evidence','notes, decisions and jobs'), item('dashboard','pending work','jobs, questions, quests and todos'),
      item('activity','recent activity'), item('history','search previous Circles','includes original Markdown'),
      item('reflect','reflect','decision, finding or pattern'), item('question','ask a teammate'),
      item('quest','start an exploration'), item('todo','personal todo','hidden from cloud tools'),
      item('import','import handoff','read one Markdown file or paste text'), item('checkout','Git checkout','optional local copy'),
      item('capacity','Circle storage','usage and linked history')
    ], brand);
    if (selected === 'import') return importFile();
    if (selected === 'checkout') return checkout();
    if (selected === 'capacity') return capacity();
    if (['reflect','question','quest','todo'].includes(selected)) return entry(selected);
    if (selected) return browse(selected);
  }
  return { menu, entry, browse, importFile, exportFile, capacity, checkout };
}
