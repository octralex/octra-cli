#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { circleRemote, fetchGit, gitWorkspace, pushGit } from '../lib/git-checkout.mjs';
import { pingSession, sessionCall } from '../lib/session.mjs';
import { clean, withSaveProgress } from '../lib/terminal.mjs';

const main = 'refs/heads/main';
const write = s => process.stdout.write(s + '\n');
async function serve() {
  const address = circleRemote(process.argv[3] || process.argv[2]);
  if (process.env.OCTRA_AGENT || process.env.OCTRA_CLOUD_AGENT) throw new Error('use a personal terminal for circle git');
  const session = await pingSession();
  if (!session?.unlocked) throw new Error('unlock this circle with octra unlock --no-shell');
  if (session.session_protocol !== 2) throw new Error('run octra lock and reopen the patched CLI');
  const owner_token = process.env.OCTRA_OWNER_TOKEN;
  if (!owner_token) throw new Error('Git requires an owner-authorized session. Use octra checkout in a personal terminal.');
  const run = req => withSaveProgress(report => sessionCall('workspace_record',
    { ...req, session_id: session.session_id, owner_token }, undefined, undefined, report), Boolean(req.options?.confirm));
  const repo = gitWorkspace(process.cwd(), process.env.GIT_DIR);
  let state, dryRun = false;
  const batch = [];
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (line === 'capabilities') write('fetch\npush\noption\n');
    else if (line === 'list' || line === 'list for-push') {
      state = await run({ action: 'git-head', address });
      if (state.tip) {
        write(state.tip + ' ' + main);
        write('@' + main + ' HEAD');
      }
      write('');
    } else if (line.startsWith('option ')) {
      if (line === 'option dry-run true') {
        dryRun = true;
        write('ok');
      } else write('unsupported');
    } else if (line.startsWith('fetch ') || line.startsWith('push ')) {
      batch.push(line);
    } else if (line === '' && batch.length) {
      if (!state) throw new Error('read the circle reference before transfer');
      if (batch[0].startsWith('fetch ')) {
        if (batch.some(q => q.split(' ')[1] !== state.tip)) throw new Error('only main is available');
        await fetchGit(repo, run, state);
      } else {
        try {
          if (batch.length !== 1 || !/^push (?:refs\/heads\/main|HEAD):refs\/heads\/main$/.test(batch[0])) throw new Error('only fast-forward pushes of main are supported');
          if (repo.git(['symbolic-ref','--quiet','HEAD']) !== main) throw new Error('switch to main first');
          const result = await pushGit(repo, run, state, { dryRun, confirm: process.env.OCTRA_GIT_REVIEW || '' });
          if (result.confirm && !dryRun) throw new Error('review the paid circle update with octra push, then run octra push --save ' + result.confirm);
          if (result.tx_hash) console.error('octra reference receipt  ' + clean(result.tx_hash));
          write('ok ' + main);
        } catch (err) {
          write('error ' + main + ' ' + clean(err.message));
        }
      }
      batch.length = 0;
      write('');
    } else if (!line) break;
    else throw new Error('unsupported circle git operation');
  }
}
serve().catch(err => {
  console.error('octra  ' + clean(err.message));
  process.exitCode = 1;
}).finally(() => process.stdin.destroy());
