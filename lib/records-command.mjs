import fs from 'node:fs';
import path from 'node:path';
import { checkoutNote, createCheckout, refreshCheckout, syncCheckout } from './git-checkout.mjs';
import { showTable } from './cli-output.mjs';
import { markdownText, RECORD_BYTES } from './handoff-markdown.mjs';
import { previewHandoff } from './records.mjs';
import { clean } from './terminal.mjs';

const isHandoff = pos => ['handoff', 'hf'].includes(pos[0]);
const want = (value, what) => {
  if (typeof value !== 'string' || !value.trim()) throw new Error(what + ' required');
  return value;
};

export function sourceFile(file) {
  if (file === '-') return markdownText(fs.readFileSync(0));
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > RECORD_BYTES) throw new Error('choose a regular markdown file up to 2 MiB');
  return markdownText(fs.readFileSync(file));
}

export function showImportPlan(p) {
  showTable('handoff  /  powered by egregore', [
    ['topic', p.topic || 'untitled'], ['from', p.from || 'unknown'],
    ['addressed to', p.recipients.join(', ') || 'unspecified'], ['request', p.ask], ['done when', p.doneWhen],
    ['action', p.recipient ? 'queue for @' + p.recipient + ' without launching' : 'archive without opening a job'],
    ['accessible to', p.audience], ['source', p.bytes + ' bytes'], ['sha256', p.sha256],
    ['review', p.warnings.join(' · ')], ['cost', '0 OCT to preview. saving takes up to ' + p.max_writes + ' paid calls before any expansion.'],
    ['confirm', 'repeat import with --save ' + p.confirm]
  ].filter(([,v]) => v));
}

export function markdownCommand(pos, opts) {
  if (!isHandoff(pos) || !['preview', 'import'].includes(pos[1])) return null;
  const filename = want(pos[2], 'markdown path or - for stdin');
  if (pos.length !== 3) throw new Error('provide one markdown path');
  const source = sourceFile(filename);
  const options = {
    filename: filename === '-' ? '' : path.join(path.basename(path.dirname(filename)), path.basename(filename)),
    to: opts.to === undefined ? '' : want(opts.to, 'recipient'),
    archive: Boolean(opts.archive), private: Boolean(opts.private), expandOnce: opts['expand-once'] === true
  };
  const plan = previewHandoff(source, options);
  if (pos[1] === 'preview' || !opts.save) {
    if (opts.json) console.log(JSON.stringify(plan, null, 2));
    else showImportPlan(plan);
    return { preview: true };
  }
  options.confirm = want(opts.save, 'review code after --save');
  if (options.confirm !== plan.confirm) throw new Error('the file or destination changed. preview the import again.');
  return { action: 'handoff-import', source, options };
}

export async function runRecordCommand(pos, opts, run, prepared) {
  const json = result => console.log(JSON.stringify(result, null, 2));
  if (prepared) {
    const r = await run(prepared);
    if (opts.json) json(r);
    else showTable(r.action === 'existing' ? 'already saved' : 'handoff saved', [
      ['circle', r.circle], ['handoff', r.hid ? '#' + r.hid + ' · ' + r.status : 'archived'],
      ['writes', String(r.writes)], ['source', r.source_tx], ['job', r.job_tx], ['sha256', r.sha256],
      ['linked from', r.expansion?.previous], ['next', r.hid && 'octra handoff show ' + r.hid]
    ].filter(([,v]) => v));
    return true;
  }
  if (isHandoff(pos) && pos[1] === 'export') {
    const id = want(pos[2], 'handoff ID');
    const content = await run({ action: 'handoff-export', id, options: { original: Boolean(opts.original) } });
    if (opts.out) {
      const dest = want(opts.out, 'output path');
      fs.writeFileSync(dest, content, { flag: 'wx', mode: 0o600 });
      if (opts.json) json({ path: dest, bytes: Buffer.byteLength(content) });
      else console.log('saved readable markdown  ' + clean(dest));
    } else if (opts.json) json({ markdown: content });
    else process.stdout.write(process.stdout.isTTY ? clean(content, true) : content);
    return true;
  }
  if (pos[0] === 'checkout' && pos[1] === 'share') {
    const note = checkoutNote(pos[2]);
    const confirm = opts.save === undefined ? '' : want(opts.save, 'share review code');
    const r = await run({ action: 'checkout-share', options: { ...note, confirm, expandOnce: opts['expand-once'] === true } });
    if (opts.json) json(r);
    else if (r.confirm) {
      if (r.previous) console.log('current circle note\n\n' + clean(r.previous, true));
      console.log('proposed shared note\n\n' + clean(r.content, true));
      showTable('review  /  share with agents', [
        ['circle', r.circle], ['slot', r.slot], ['revision', String(r.revision)],
        ['audience','circle members and connected agents'], ['confirm','repeat with --save ' + r.confirm + ' for a paid circle write']
      ]);
    } else showTable(r.existing ? 'already shared' : 'shared with agents', [['slot', r.slot], ['receipt', r.tx_hash]].filter(([,v])=>v));
    return true;
  }
  if (pos[0] === 'checkout' && pos[1] === 'refresh') {
    const apply = opts.apply === undefined ? '' : want(opts.apply, 'checkout review code');
    const r = await refreshCheckout(run, process.cwd(), { apply });
    if (opts.json) json(r);
    else if (r.apply) showTable('review  /  circle to this folder', [
      ...r.changes.map(c => [c.before ? 'replace' : 'add', c.name]),
      ['confirm', 'octra checkout refresh --apply ' + r.apply],
      ['cost', '0 OCT · local changes only. inspect git diff before committing.']
    ]);
    else console.log(r.changed ? r.changed.length + ' files updated. review git status.' : 'circle records are current.');
    return true;
  }
  if (pos[0] === 'checkout') {
    if (pos.length !== 2) throw new Error('octra checkout <new directory> creates a readable, private markdown folder');
    const result = await createCheckout(run, pos[1]);
    if (opts.json) json(result);
    else showTable('checkout  /  powered by egregore', [
      ['folder', result.directory], ['circle', result.root], ['source', result.source], ['markdown', String(result.files) + ' readable files'],
      ['cost', '0 OCT · local git checkout'], ['next', 'commit any changes, then review with octra push from this folder']
    ]);
    return true;
  }
  if (pos[0] === 'push') {
    const confirm = opts.save === undefined ? '' : want(opts.save, 'push review code');
    const r = await syncCheckout(run, process.cwd(), { confirm, expandOnce: opts['expand-once'] === true });
    if (r.confirm) {
      const quote = await run({ action: 'git-estimate', max_writes: r.max_writes }).catch(() => null);
      r.estimated_oct = quote?.estimated_oct ?? null;
    }
    if (opts.json) json(r);
    else if (r.confirm) showTable('review  /  encrypted git push', [
      ['circle', r.root], ['main', r.tip], ['changes', r.commits + (r.commits === 1 ? ' commit' : ' commits') + ' · ' + r.files + (r.files === 1 ? ' markdown file' : ' markdown files') + ' at tip'],
      ['included', 'all versions, messages and author identities in these commits'], ['cost', 'up to ' + r.max_writes + ' paid calls before expansion'],
      ['estimate', r.estimated_oct ? r.estimated_oct + ' OCT for ' + r.max_writes + ' calls. fees can change.' : 'OCT quote unavailable. check fees before saving.'],
      ['confirm', 'octra push --save ' + r.confirm]
    ]);
    else showTable(r.existing ? 'main is current' : 'main saved', [['commit', r.tip], ['receipt', r.tx_hash], ['linked from', r.expansion?.previous]].filter(([,v]) => v));
    return true;
  }
  if (pos[0] === 'records') {
    const op = pos[1] || 'activity';
    if (['find','activity','dashboard'].includes(op)) {
      const q = { query: pos.slice(2).join(' '), limit: Number(opts.limit || 30), history: Boolean(opts.history), pending: op === 'dashboard' };
      const r = await run({ action: 'records-find', options: q });
      if (opts.json) json(r);
      else if (!r.matches) console.log(q.query ? 'no matching records.' : 'no records here yet.');
      else showTable(r.matches + ' records  /  powered by egregore', r.results.flatMap(n => [
        [n.kind, [n.title,n.status,n.local_only ? 'local-only' : ''].filter(Boolean).join(' · ')],
        ['source', n.source + (n.line ? ' · line ' + n.line : '')],
        ...(n.excerpt ? [['', n.excerpt]] : [])
      ]));
      return true;
    }
    if (!['add','answer','note','done','cancel'].includes(op)) throw new Error('see octra help records');
    const text = opts.file ? sourceFile(want(opts.file, 'path')) : want(opts.body, 'a body or --file');
    const fields = {
      op, ...(op === 'add' ? { kind: pos[2] } : { slot: pos[2] }),
      text, to: opts.to, title: opts.title, private: Boolean(opts.private),
      confirm: opts.save === undefined ? '' : want(opts.save,'review code'),
      expandOnce: opts['expand-once'] === true
    };
    const r = await run({ action: 'records-write', options: fields });
    if (opts.json) json(r);
    else if (r.confirm) showTable('review record  /  powered by egregore', [
      [r.kind, r.title], ['entry',r.text], ['slot',r.slot], ['visibility',r.visibility], ['confirm','repeat with --save ' + r.confirm + ' for a paid circle write']
    ]);
    else showTable(r.existing ? 'already saved' : 'record saved', [['slot',r.slot],['receipt',r.tx_hash],['revision',r.revision]].filter(([,v])=>v));
    return true;
  }
  if (pos[0] === 'capacity') {
    const r = await run({ action: 'capacity' });
    if (opts.json) json(r);
    else showTable('workspace storage', [
      ['open with', r.root], ['active', r.circle], ['usage', r.used + ' bytes of ' + r.limit + ' · ' + r.limit_source],
      ['reserve', '15% · ' + (r.needs_space ? 'space is low' : 'space available')],
      ['expansion', r.expandable ? 'eligible · --expand-once permits one paid rollover on save' : 'unavailable for this account or circle'],
      ...r.history.map(h => ['circle ' + h.index, (h.archived ? 'archived' : 'active') + ' · ' + h.bytes + ' bytes · ' + h.circle])
    ]);
    return true;
  }
  return false;
}
