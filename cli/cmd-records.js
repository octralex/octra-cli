import { invalid } from '../lib/ui-helpers.js';
import fs from 'node:fs';
import { clean } from '../lib/terminal.js';
import path from 'node:path';
import { checkoutNote, createCheckout, refreshCheckout, syncCheckout } from '../lib/git-checkout.js';
import { showTable } from '../lib/cli-output.js';
import { previewHandoff, sourceFile } from '../lib/records.js';
import { loadLocalConfig } from '../lib/session.js';
const isHandoff = pos => ['handoff', 'hf'].includes(pos[0]);
const want = (value, what) => {
  if (typeof value !== 'string' || !value.trim()) invalid(what + ' required');
  return value;
};
const present = fields => Object.entries(fields).filter(([, v]) => v);
const table = (title, fields, rows = []) => showTable(title, [...present(fields), ...rows]);
const json = result => console.log(JSON.stringify(result, null, 2));
const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
const paid = r => 'repeat with --save ' + r.confirm + ' for a paid circle write';
export function showImportPlan(p) {
  const [topic, from, addressed] = [p.topic || 'untitled', p.from || 'unknown', p.recipients.join(', ') || 'unspecified'];
  const intro = { topic, from, 'addressed to': addressed, request: p.ask, 'done when': p.doneWhen };
  const action = p.recipient ? 'queue for @' + p.recipient + ' without launching' : 'archive without opening a job';
  const review = p.warnings.join(' · ');
  const info = { action, 'accessible to': p.audience, source: p.bytes + ' bytes', sha256: p.sha256, review };
  const cost = '0 OCT to preview. saving takes up to ' + p.max_writes + ' paid calls before any expansion.';
  const confirm = 'repeat import with --save ' + p.confirm;
  table('handoff  /  powered by egregore', { ...intro, ...info, cost, confirm });
}
export function markdownCommand(pos, opts) {
  if (!isHandoff(pos) || !['preview', 'import'].includes(pos[1])) return null;
  const filename = want(pos[2], 'markdown path or - for stdin');
  if (pos.length !== 3) invalid('provide one markdown path');
  const source = sourceFile(filename);
  const file = filename === '-' ? '' : path.join(path.basename(path.dirname(filename)), path.basename(filename));
  const [to, archive] = [opts.to === undefined ? '' : want(opts.to, 'recipient'), Boolean(opts.archive)];
  const localMode = !opts.circle && loadLocalConfig().workspace_mode === 'local';
  const options = {
    filename: file,
    to,
    archive,
    private: Boolean(opts.private),
    expandOnce: opts['expand-once'] === true,
    ...(localMode && { workspaceMode: 'local' })
  };
  const plan = previewHandoff(source, options);
  if (pos[1] === 'preview' || !opts.save) {
    (opts.json ? json : showImportPlan)(plan);
    return { preview: true };
  }
  options.confirm = want(opts.save, 'review code after --save');
  if (options.confirm !== plan.confirm) invalid('the file or destination changed. preview the import again.');
  return { action: 'handoff-import', source, options };
}
export async function runRecordCommand(pos, opts, run, prepared) {
  const [cmd, sub, key] = pos;
  const expandOnce = opts['expand-once'] === true;
  const review = () => ({ confirm: opts.save === undefined ? '' : want(opts.save, 'review code'), expandOnce });
  const show = (r, title, fields, rows) => (opts.json ? json(r) : table(title, fields, rows));
  if (prepared) {
    const r = await run(prepared);
    const handoff = r.hid ? '#' + r.hid + ' · ' + r.status : 'archived';
    const info = { circle: r.circle, handoff, writes: String(r.writes), source: r.source_tx, job: r.job_tx, sha256: r.sha256 };
    const details = { ...info, 'linked from': r.expansion?.previous, next: r.hid && 'octra handoff show ' + r.hid };
    return show(r, r.action === 'existing' ? 'already saved' : 'handoff saved', details);
  }
  if (isHandoff(pos) && sub === 'export') {
    const id = want(key, 'handoff ID');
    const content = await run({ action: 'handoff-export', id, options: { original: Boolean(opts.original) } });
    if (opts.out) {
      const dest = want(opts.out, 'output path');
      fs.writeFileSync(dest, content, { flag: 'wx', mode: 0o600 });
      if (opts.json) json({ path: dest, bytes: Buffer.byteLength(content) });
      else console.log('saved readable markdown  ' + clean(dest));
    } else if (opts.json) json({ markdown: content });
    else process.stdout.write(process.stdout.isTTY ? clean(content, true) : content);
    return;
  }
  if (cmd === 'checkout' && sub === 'share') {
    const r = await run({ action: 'checkout-share', options: { ...checkoutNote(key), ...review() } });
    if (opts.json) return json(r);
    if (r.confirm) {
      if (r.previous) console.log('current circle note\n\n' + clean(r.previous, true));
      console.log('proposed shared note\n\n' + clean(r.content, true));
      const audience = 'circle members and connected agents';
      const fields = { circle: r.circle, slot: r.slot, revision: String(r.revision), audience };
      table('review  /  share with agents', { ...fields, confirm: paid(r) });
    } else table(r.existing ? 'already shared' : 'shared with agents', { slot: r.slot, receipt: r.tx_hash });
    return;
  }
  if (cmd === 'checkout' && sub === 'refresh') {
    const apply = opts.apply === undefined ? '' : want(opts.apply, 'checkout review code');
    const r = await refreshCheckout(run, process.cwd(), { apply });
    if (opts.json) return json(r);
    if (!r.apply)
      return console.log(r.changed ? r.changed.length + ' files updated. review git status.' : 'circle records are current.');
    const changes = r.changes.map(c => [c.before ? 'replace' : 'add', c.name]);
    const confirm = 'octra checkout refresh --apply ' + r.apply;
    const cost = '0 OCT · local changes only. inspect git diff before committing.';
    return showTable('review  /  circle to this folder', [...changes, ['confirm', confirm], ['cost', cost]]);
  }
  if (cmd === 'checkout') {
    if (pos.length !== 2) invalid('octra checkout <new directory> creates a readable, private markdown folder');
    const r = await createCheckout(run, sub);
    const fields = { folder: r.directory, circle: r.root, source: r.source, markdown: r.files + ' readable files' };
    const next = 'commit any changes, then review with octra push from this folder';
    return show(r, 'checkout  /  powered by egregore', { ...fields, cost: '0 OCT · local git checkout', next });
  }
  if (cmd === 'push') {
    const r = await syncCheckout(run, process.cwd(), review());
    if (r.confirm) {
      const quote = await run({ action: 'git-estimate', max_writes: r.max_writes }).catch(err => {
        r.estimate_error = err.message || String(err);
        return null;
      });
      r.estimated_oct = quote?.estimated_oct ?? null;
      const changes = plural(r.commits, 'commit') + ' · ' + plural(r.files, 'markdown file') + ' at tip';
      const included = 'all versions, messages and author identities in these commits';
      const cost = 'up to ' + r.max_writes + ' paid calls before expansion';
      const quoteText = r.estimated_oct + ' OCT for ' + r.max_writes + ' calls. fees can change.';
      const estimate = r.estimated_oct ? quoteText : 'OCT quote unavailable. check fees before saving.';
      const confirm = 'octra push --save ' + r.confirm;
      show(r, 'review  /  encrypted git push', { circle: r.root, main: r.tip, changes, included, cost, estimate, confirm });
    } else {
      const saved = { commit: r.tip, receipt: r.tx_hash, 'linked from': r.expansion?.previous };
      show(r, r.existing ? 'main is current' : 'main saved', saved);
    }
    return;
  }
  if (cmd === 'records') {
    const op = sub || 'activity';
    if (['find', 'activity', 'dashboard'].includes(op)) {
      const query = pos.slice(2).join(' ');
      const q = { query, limit: Number(opts.limit || 30), history: Boolean(opts.history), pending: op === 'dashboard' };
      const r = await run({ action: 'records-find', options: q });
      if (opts.json) return json(r);
      if (!r.matches) return console.log(query ? 'no matching records.' : 'no records here yet.');
      const rows = r.results.flatMap(n => {
        const title = [n.title, n.status, n.local_only ? 'local-only' : ''].filter(Boolean).join(' · ');
        const source = n.source + (n.line ? ' · line ' + n.line : '');
        return [[n.kind, title], ['source', source], ...(n.excerpt ? [['', n.excerpt]] : [])];
      });
      return showTable(r.matches + ' records  /  powered by egregore', rows);
    }
    if (!['add', 'answer', 'note', 'done', 'cancel'].includes(op)) invalid('see octra help records');
    const text = opts.file ? sourceFile(want(opts.file, 'path')) : want(opts.body, 'a body or --file');
    const { to, title } = opts;
    const fields = { op, [op === 'add' ? 'kind' : 'slot']: key, text, to, title, private: Boolean(opts.private), ...review() };
    const r = await run({ action: 'records-write', options: fields });
    if (r.confirm) {
      const info = { [r.kind]: r.title, entry: r.text, slot: r.slot, visibility: r.visibility, confirm: paid(r) };
      show(r, 'review record  /  powered by egregore', info);
    } else show(r, r.existing ? 'already saved' : 'record saved', { slot: r.slot, receipt: r.tx_hash, revision: r.revision });
    return;
  }
  if (cmd === 'capacity') {
    const r = await run({ action: 'capacity' });
    const usage = r.used + ' bytes of ' + r.limit + ' · ' + r.limit_source;
    const reserve = '15% · ' + (r.needs_space ? 'space is low' : 'space available');
    const eligible = 'eligible · --expand-once permits one paid rollover on save';
    const expansion = r.expandable ? eligible : 'unavailable for this account or circle';
    const describe = h => (h.archived ? 'archived' : 'active') + ' · ' + h.bytes + ' bytes · ' + h.circle;
    const rows = r.history.map(h => ['circle ' + h.index, describe(h)]);
    return show(r, 'workspace storage', { 'open with': r.root, active: r.circle, usage, reserve, expansion }, rows);
  }
  invalid('invalid records command');
}
