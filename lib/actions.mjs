import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  adapterAccessPolicy,
  checkDispatchAccess,
  describeAccessScope,
  isSensitiveRootDir,
  normalizeFolderGrant
} from './access.mjs';
import { AGENT_IDS, connectAgent, launchAgent, resolveAgentId, unwireAgentIntegration } from './agents.mjs';
import { chatAuthor } from './chat.mjs';
import { buildModelPromptParams, DEFAULT_COMPUTE_LIMITS, validateComputeSpec } from './compute.mjs';
import { CHAT_SESSION_SLOT, EXPECTED_WASM_VERSION, isChatSyncSlot, isLocalOnlyContext, isLocalOnlyHandoff, isOutdatedCircleVersion, LOCAL_ONLY_TAG } from './client.mjs';
import { DEFAULT_CHAT_SYNC_CAP_OU } from './chat-sync.mjs';
import { formatOctRaw, parseOctRaw } from './networks.mjs';
import { CIRCLE_RE, normalizeSlotName, openVaultV2 } from './crypto.mjs';
import { getDocsCacheStatus, listCachedDocs, queryDocsCache, syncOctraDocs } from './docs-sync.mjs';
import { buildOctraDocsReference } from './octra-docs.mjs';
import { buildCustomAgentInitPrompt, inspectCustomAgent, loadCustomAgents, removeCustomAgent, saveCustomAgent } from './custom-agents.mjs';
import { findWallet, guidedSend } from './intents.mjs';
import { normalizeLocalBaseUrl, probeLocalRuntimes, runLocalModelTurn, validateLocalModelConfig } from './local-model.mjs';
import { isLoopbackUrl, readWasmUpgradePayload } from './rpc.mjs';
import { getAgentModel, PROVIDER_MODELS, saveAgentModel, shortModelName } from './models.mjs';
import { AGENTS_PLAYBOOK_SLOT, buildAgentsPlaybook } from './playbook.mjs';
import {
  buildRecoveryRecord,
  copySingleFieldToClipboard,
  copyTextToClipboard,
  defaultRecoveryPath,
  readRecoveryFile,
  savePasswordToKeychain,
  verifyRecoveryRestore,
  writeRecoveryFile
} from './recovery.mjs';
import { extractDoneWhen, jobLifecycleLabel, resumeSummaryFields, summarizeResumeWork } from './resume.mjs';
import { buildCloudRoutineGuide, checkLocalRunnerStatus, createRoutineRecord, formatCrontabLine, installLocalCrontab, loadRoutines, recordRoutineResult, ROUTINES_SLOT, ROUTINE_TEMPLATES, sameRoutine, saveRoutines, validateCronExpr } from './routines.mjs';
import { clearChatHistory, loadChatHistory, pendingChatReset, syncChatReset, loadHandoffReviews, loadLocalConfig, saveActiveAgent, saveHandoffReview, saveLocalConfig, sessionCall, setEphemeralChat, updateWorkspaceVault } from './session.mjs';
import { agentName, agentState, connected, current, handle, nextAction, openWork, readyAgents, reviewFields, sections } from './workspace.mjs';
import { readHandoffMarkdown } from './records.mjs';
import { recordActions } from './record-actions.mjs';
import { clean } from './terminal.mjs';
import { createData } from './workspace-data.mjs';
import { walletActions } from './actions-wallet.mjs';

const opt = (value, label, hint = '', danger = false) => ({ value, label, hint, danger });
const agents = (app) => [
  opt('local', 'local model', '@local'),
  ...AGENT_IDS.map(id => opt(id, agentName(id), '@' + handle(id))),
  ...((app?.customAgents || []).map(a => opt(a.id, a.label || a.id, '@' + a.id)))
];
const guidance = [
  ['shared chat & scope'],
  ['@', 'choose who replies. agents default to circle-only mode (no local files or shell).'],
  ['/dir', 'attach a local folder read-only for 1 turn (default), or detach back to circle-only.'],
  ['ctrl+g', 'preview what goes in your next prompt vs what tools can fetch later (/chat).'],
  ['/chat sync', 'turn on encrypted onchain group chat sync across devices, set spending cap, pause or retry.'],
  ['ctrl+n', 'start a fresh local chat on this device instantly (0 OCT). jobs and notes stay in the circle.'],
  ['/reset-devices', 'write an explicit circle chat reset marker for all devices (paid circle tx).'],
  ['/model', 'choose a provider or local model. private onchain models are coming soon.'],
  ['from a good reply to a finished job'],
  ['/make', 'turn a selected agent reply into an encrypted handoff with done when and 1 excerpt (or press enter in chat).'],
  ['/resume', 'open the circle on any device to see the last decision, open job, claimer, and evidence.'],
  ['/decision', 'append a durable encrypted decision to memory/decisions.'],
  ['4 handoffs', 'track open -> claimed -> agent reported done -> reviewed by you.'],
  ['records  /  powered by egregore'],
  ['/records', 'find decisions and evidence. see pending questions, explorations and todos.'],
  ['/handoffs import', 'preview markdown and choose archive or queue. open any job to export its original or current state.'],
  ['/checkout', 'create a local git copy of shared markdown. your agents keep their current access.'],
  ['/capacity', 'see circle storage, links and expansion options.'],
  ['wallets, secrets & recovery'],
  ['2 wallets', '/balances, /receive, /history, /send, /encrypt, /stealth, /claim, /decrypt'],
  ['7 approvals', 'review transfers and signatures before signing (/sign, /approve <id>, /reject <id>).'],
  ['6 secrets', '/secret for a masked value, /secret env for a bundle. keep credentials out of chat.'],
  ['/recovery', 'export or verify your recovery file (.octra.json) separately from your password.'],
  ['/upgrade', 'check circle WASM version and upgrade to ' + EXPECTED_WASM_VERSION + ' in place.'],
  ['/cron', 'save schedules, inspect runner status, run now, or export to VPS / cloud routines.'],
  ['navigation'],
  ['left / right', 'change tabs at an empty prompt. tab and shift+tab work too.'],
  ['up / down', 'choose an agent on the desktop or recall a prompt in expanded chat. alt+up/down changes agent while drafting.'],
  ['pgup/dn', 'read long screens. use fn+up/down on a mac. resize to restart a review.'],
  ['copy', 'press ctrl+t, select text and use your terminal copy shortcut. /copy copies the last reply. /copy all copies the chat.'],
  ['ctrl+t', 'switch between mouse scroll/clicks (default) and plain drag-to-select. pgup and pgdn work in both modes.'],
  ['ctrl+o', 'expand chat for copying across lines, or return to the desktop with your draft intact.'],
  ['ctrl+k', 'find a command or workspace item.'],
  ['esc', 'close a dialog, clear a draft, jump to the latest reply, or switch between desktop and expanded chat.'],
  ['enter / n', 'with an empty prompt, open the next item on the desktop or chat actions in expanded chat. use n to create an item in a list.'],
  ['ctrl+c', 'quit octra. use /lock to close the local session too.']
];

export function createActions(app, ui) {
  const { ask, pick, confirm, info, feed, notify, open, client, cloudCliPath, busy, subprocess, quit } = ui;
  const data = createData(app, ui);
  const { refresh, poll } = data;
  const owner = client?.handle || 'owner';
  const previewOnly = title => info('offline preview / ' + title,
    'this action needs a live workspace. run octra to create or unlock one. no changes were made.');
  const wallet = walletActions(app, { ...ui, ...data, previewOnly });
  const records = recordActions(app, { ...ui, ...data, previewOnly });

  async function writeNote(note, old = null, archive = false) {
    if (app.demo) {
      if (archive) app.memory = app.memory.filter(n => n !== old);
      else if (old) Object.assign(old, note, { rev: old.rev + 1 });
      else app.memory.unshift({ ...note, rev: 1 });
    } else {
      busy('saving encrypted note');
      await client.putContext({
        slot: note.slot, title: note.title, body: note.body, tags: note.tags || [],
        pin: note.pinned, archive, expectedRev: old?.rev ?? 0, agent: owner
      });
      await refresh(false, false);
    }
    open('memory', archive ? null : note.slot);
    notify((archive ? 'archived ' : 'saved ') + note.slot);
  }
  async function noteForm(old) {
    const slot = old?.slot || normalizeSlotName(await ask('new note / slot', 'for example projects/app', {
      description: 'use a short path. names are lowercase with dashes for spaces.'
    }));
    if (slot === CHAT_SESSION_SLOT || slot === ROUTINES_SLOT || isChatSyncSlot(slot)) {
      throw new Error('choose a different note name. this slot is reserved for ' + (slot === ROUTINES_SLOT ? 'routines.' : 'shared chat.'));
    }
    const title = await ask('note / title', slot, { value: old?.title || '', optional: true }) || slot;
    const body = await ask('note / content', 'write or paste text', { value: old?.body || '', multiline: true, exact: true });
    const wasLocalOnly = isLocalOnlyContext(old);
    const scope = await pick('note visibility', [
      opt('shared', 'shared with connected agents', 'available to local and cloud agents'),
      opt('local-only', 'local-only', 'available to you and @local')
    ], slot, wasLocalOnly ? 1 : 0);
    const pinned = await pick('save note', [
      opt(false, 'save to memory', 'order by last update'), opt(true, 'save and pin', 'keep at the top')
    ], slot, old?.pinned ? 1 : 0);
    const baseTags = (old?.tags || []).filter(t => String(t).toLowerCase() !== LOCAL_ONLY_TAG);
    const tags = scope === 'local-only' ? [...baseTags, LOCAL_ONLY_TAG] : baseTags;
    return writeNote({ ...old, slot, title, body, tags, pinned }, old);
  }
  async function noteMenu(o) {
    const choice = await pick(o.title || o.slot, [
      opt('edit', 'edit note'), opt('handoff', 'attach to a new handoff'), opt('pin', o.pinned ? 'unpin' : 'pin to top'),
      opt('raw', 'view encrypted record'), opt('archive', 'archive note', '', true)
    ], o.slot);
    if (choice === 'edit') return noteForm(o);
    if (choice === 'handoff') return handoffForm('', o.slot);
    if (choice === 'pin') return writeNote({ ...o, pinned: !o.pinned }, o);
    if (choice === 'raw') {
      if (app.demo) return previewOnly('encrypted record');
      busy('reading encrypted record');
      return info('encrypted record', JSON.stringify(await client.getRawContext(o.cid), null, 2));
    }
    if (choice === 'archive' && await confirm('archive note', [['slot', o.slot]], 'archive')) return writeNote(o, o, true);
  }

  function handoffWorkPrompt(o) {
    const slots = (o.ctx_slots || []).length ? ` linked memory: ${o.ctx_slots.join(', ')}.` : '';
    return `execute handoff #${o.hid}: ${o.title}.${o.summary ? ' ' + o.summary : ''}${slots} use the linked notes, complete the work, add a short checkpoint and mark it done with a verifiable result.`;
  }

  async function executeHandoffInChat(o, id, approved = false) {
    return runAgent(id, handoffWorkPrompt(o), o, { approved });
  }

  async function createHandoff({ toAgent, title, summary, body = '', nextSteps = [], ctxSlot, priority, isPrivate = false }) {
    let hid;
    const priv = Boolean(isPrivate || toAgent === 'local');
    let record;
    if (app.demo) {
      hid = Math.max(0, ...app.handoffs.map(o => o.hid)) + 1;
      record = { hid, from_agent: owner, to_agent: toAgent, title, summary, body: body || summary,
        next_steps: nextSteps, priority, ctx_slots: ctxSlot ? [ctxSlot] : [], private: priv, status: 'open' };
      app.handoffs.unshift(record);
    } else {
      busy('saving encrypted handoff');
      ({ hid } = await client.createHandoff({ fromAgent: owner, toAgent, title, summary, body, nextSteps, ctxSlot, priority, isPrivate: priv }));
      await refresh(false, false);
      record = app.handoffs.find(h => h.hid === hid) || { hid, to_agent: toAgent, title, summary, body: body || summary, ctx_slots: ctxSlot ? [ctxSlot] : [], private: priv, status: 'open' };
    }
    open('handoffs', hid);
    notify('handoff #' + hid + ' for ' + agentName(toAgent, app.customAgents));
    return record;
  }

  async function recoverSavedHandoff(created, reason) {
    const id = created.hid;
    if (app.dialog || app.input.text || app.tab !== 'home' && app.tab !== 'handoffs') {
      return notify('handoff #' + id + ' saved · run failed · inspect in the handoffs tab', true);
    }
    const act = await pick(
      'handoff #' + id + ' saved · run failed',
      [
        opt('open', 'open #' + id + ' in the handoffs tab', 'check its claim and run this job again'),
        opt('home', 'back to chat', 'keep #' + id + ' in the queue')
      ],
      'use saved handoff #' + id + ' to continue. ' + String(reason?.message || reason || 'the agent stopped early.')
    );
    if (act === 'open') return open('handoffs', id);
    return open('home');
  }

  async function runSavedHandoffOrRecover(created, targetAgent) {
    try {
      await executeHandoffInChat(created, targetAgent, true);
    } catch (err) {
      if (typeof err === 'symbol') throw err;
      await recoverSavedHandoff(created, err);
    }
  }

  function canLaunchHandoff(toAgent) {
    if (app.demo || toAgent === 'any' || toAgent === 'onchain') return false;
    const ready = toAgent === 'local' ? app.localModel :
      [...app.agents, ...(app.customAgents || [])].some(a => a.id === toAgent && a.authenticated);
    return Boolean(ready && checkDispatchAccess({
      agentId: toAgent, customAgents: app.customAgents, folderGrant: app.folderGrant,
      allowUnrestricted: app.unrestrictedAgents?.has(toAgent)
    }).ok);
  }

  async function makeHandoffFromReply() {
    const replies = app.feed
      .map((entry, idx) => ({ entry, idx, author: chatAuthor(entry.kind, app.customAgents) }))
      .filter(r => !r.author.self && r.entry.kind !== 'error' && r.entry.kind !== 'octra' && String(r.entry.text || '').trim());
    if (!replies.length) return handoffForm();

    const ordered = replies.slice().reverse();
    const chosen = ordered.length === 1
      ? ordered[0]
      : await pick(
          'make handoff · choose reply',
          ordered.slice(0, 10).map((r, i) => opt(
            r,
            r.author.label + ': ' + String(r.entry.text).split('\n')[0].trim().slice(0, 48),
            (i === 0 ? 'latest · ' : '') + (r.entry.fileDerived ? 'derived from local files' : 'chat reply')
          )),
          'only this single selected reply will be attached (other chat turns are not appended).'
        );

    const sourceText = String(chosen.entry.text || '').trim();
    const firstSentence = sourceText.split(/\n+/)[0].replace(/^[-*#\s]+/, '').trim().slice(0, 88);
    const defaultTitle = firstSentence || ('follow up on ' + chosen.author.label + ' reply');
    const sourceAgentId = resolveAgentId(chosen.entry.kind, false);
    const ready = readyAgents(app);
    const suggested = ready.find(id => id !== sourceAgentId && id !== 'onchain' && adapterAccessPolicy(id, app.customAgents).circleOnlySupported)
      || ready.find(id => id !== sourceAgentId && id !== 'onchain')
      || ready.find(id => id !== 'onchain')
      || 'any';

    const agentChoices = [opt('any', 'any agent'), ...agents(app)];
    let toAgent = await pick(
      'make handoff · recipient',
      agentChoices,
      'assign the job to a verifying or implementing agent.',
      Math.max(0, agentChoices.findIndex(c => c.value === suggested))
    );
    const title = await ask('make handoff · request', 'what should the recipient do?', { value: defaultTitle });
    const doneWhen = await ask('make handoff · done when', 'verifiable completion condition', {
      value: 'tests pass and verifiable evidence is logged on this handoff.'
    });
    const includeExcerpt = await pick('selected reply excerpt', [
      opt(true, 'include selected reply only', '1 excerpt · other chat turns are excluded'),
      opt(false, 'omit excerpt', 'send request and done when only')
    ], sourceText.slice(0, 140), 0);

    const notes = app.memory.filter(o => !o.locked && (toAgent === 'local' || toAgent === 'any' || !isLocalOnlyContext(o)));
    const ctxSlot = notes.length ? await pick('make handoff · link a circle note', [
      opt('', 'no linked note'),
      ...notes.map(o => opt(o.slot, o.title || o.slot, isLocalOnlyContext(o) ? 'local-only / ' + o.slot : o.slot))
    ]) : '';
    const linked = notes.find(o => o.slot === ctxSlot);
    if (isLocalOnlyContext(linked)) toAgent = 'local';
    const priority = await pick('make handoff · priority', ['normal', 'high', 'urgent', 'low'].map(p => opt(p, p)));
    const isPrivate = toAgent === 'local';

    const summary = 'done when: ' + doneWhen;
    const excerptBody = includeExcerpt
      ? [
          'done when: ' + doneWhen,
          '',
          `selected excerpt from ${chosen.author.label}:`,
          sourceText
        ].join('\n')
      : summary;

    const pol = toAgent === 'any' ? { providerType: 'any assigned agent' } : adapterAccessPolicy(toAgent, app.customAgents);
    const scopeLabel = toAgent === 'any'
      ? 'depends on claimer'
      : describeAccessScope({
          agentId: toAgent,
          customAgents: app.customAgents,
          folderGrant: app.folderGrant,
          allowUnrestricted: app.unrestrictedAgents?.has(toAgent)
        });
    const pinnedNotes = app.memory.filter(n => n.pinned && !n.locked && (toAgent === 'local' || !isLocalOnlyContext(n))).map(n => n.slot);
    const canRunNow = canLaunchHandoff(toAgent);

    const reviewFieldsList = [
      ['recipient', agentName(toAgent, app.customAgents) + ' (' + (pol.providerType || 'agent') + ')'],
      ['scope', scopeLabel],
      ...(!canRunNow && !app.demo && toAgent !== 'any' ? [['run', 'queue only / choose an available agent to run now']] : []),
      ['request', title],
      ['done when', doneWhen],
      ['excerpt', includeExcerpt ? `1 selected reply from ${chosen.author.label} (${sourceText.length} chars, other chat turns excluded)` : 'none'],
      ...(includeExcerpt ? [['selected text', sourceText]] : []),
      ['linked note', ctxSlot || 'none'],
      ['pinned notes', pinnedNotes.length ? pinnedNotes.join(', ') : 'none'],
      ['save fee', app.demo ? '0 OCT (preview)' : '~0.001 OCT (1 encrypted circle write)'],
      ...(canRunNow ? [['if running now', 'separate claim, checkpoint, and completion writes']] : []),
      ...(chosen.entry.fileDerived ? [['file warning', 'selected reply was derived from local files (' + (chosen.entry.folder || 'folder') + ').']] : [])
    ];

    const reviewDesc = reviewFieldsList.map(([k, v]) => `${k}: ${v}`).join('\n');
    const decision = await pick(
      'review handoff before saving',
      [
        opt('back', 'back to chat', 'default · nothing saved'),
        opt('queue', 'save to queue', 'writes encrypted handoff to circle'),
        canRunNow && opt('run', 'save and run', 'saves handoff, then claims and runs with ' + agentName(toAgent, app.customAgents))
      ],
      reviewDesc,
      0,
      { longPick: true, review: true }
    );
    if (decision === 'back') return;

    const created = await createHandoff({
      toAgent,
      title,
      summary,
      body: excerptBody,
      nextSteps: ['done when: ' + doneWhen],
      ctxSlot,
      priority,
      isPrivate
    });
    if (decision === 'run' && created) {
      return runSavedHandoffOrRecover(created, toAgent);
    }
  }

  async function logDecision(initialText = '') {
    const decisionText = String(initialText || '').trim() || await ask('log decision', 'durable decision to save in memory/decisions');
    if (!decisionText) return;
    const today = new Date().toISOString().slice(0, 10);
    const bullet = `- ${today}: ${decisionText}`;
    const existing = app.memory.find(n => !n.locked && n.slot === 'memory/decisions');
    const nextBody = existing?.body
      ? existing.body.trimEnd() + '\n' + bullet + '\n'
      : `# decision log\n\n${bullet}\n`;
    if (!app.demo && !await confirm('save encrypted decision', [
      ['slot', 'memory/decisions'],
      ['revision', existing ? `${existing.rev} -> ${existing.rev + 1}` : 'new (rev 1)'],
      ['entry', bullet]
    ], 'save decision')) return;
    return writeNote({
      ...(existing || {}),
      slot: 'memory/decisions',
      title: existing?.title || 'decision log',
      tags: existing?.tags?.length ? existing.tags : ['memory', 'decisions'],
      pinned: Boolean(existing?.pinned),
      body: nextBody
    }, existing || null);
  }

  async function resumeWorkMenu() {
    const summary = summarizeResumeWork(app);
    const rows = resumeSummaryFields(summary);
    const desc = rows.map(([k, v]) => `${k}: ${v}`).join('\n');
    const top = summary.primaryJob;
    const choice = await pick('resume work', [
      top && opt('open_job', `continue / inspect #${top.hid}`, `${top.lifecycle} · ${top.title}`),
      top && top.status === 'done' && !top.reviewed && opt('review_job', `review evidence for #${top.hid}`, 'mark reviewed by you on this device'),
      summary.pendingApprovals.length && opt('approvals', `review ${summary.pendingApprovals.length} pending request${summary.pendingApprovals.length === 1 ? '' : 's'}`, '7 approvals'),
      opt('decision', 'log a decision', 'append encrypted entry to memory/decisions'),
      opt('records', 'find previous work', 'search notes, handoffs and linked circles'),
      summary.charter && opt('charter', `open ${summary.charter.slot}`, summary.charter.title),
      opt('home', 'back to home', 'keep local chat clean')
    ], desc, 0, { longPick: true });
    if (choice === 'open_job' && top) {
      open('handoffs', top.hid);
      return handoffMenu(top.raw);
    }
    if (choice === 'review_job' && top) return reviewHandoffEvidence(top.raw);
    if (choice === 'approvals') return open('approvals', summary.pendingApprovals[0]?.id);
    if (choice === 'decision') return logDecision();
    if (choice === 'records') return records.menu();
    if (choice === 'charter' && summary.charter) return open('memory', summary.charter.slot);
    return open('home');
  }

  async function reviewHandoffEvidence(o) {
    const full = app.details.get(o.hid) || (app.demo ? o : await client.getHandoff(o.hid, true)) || o;
    if (full && !app.demo) app.details.set(o.hid, full);
    const doneWhen = extractDoneWhen(full);
    const existingReview = app.handoffReviews?.[String(o.hid)] || null;
    const timelineLines = (full.timeline || []).map(n => n.locked ? 'locked checkpoint' : `[${n.agent || 'agent'}] ${n.body}`);
    const fields = [
      ['job', `#${o.hid}  ${full.title || ''}`],
      ['stage', jobLifecycleLabel(o, existingReview)],
      ...(doneWhen ? [['done when', doneWhen]] : []),
      ['reported by', full.result?.agent ? agentName(full.result.agent, app.customAgents) : agentName(o.to_agent, app.customAgents)],
      ['result', full.result?.summary || 'no completion summary provided'],
      ...(full.result?.body && full.result.body !== full.result.summary ? [['details', full.result.body]] : []),
      ...(full.result?.refs?.length ? [['refs', full.result.refs.join(', ')]] : []),
      ...(timelineLines.length ? [['checkpoints', timelineLines.join('\n')]] : []),
      ...(existingReview ? [['your review', existingReview.note || 'marked reviewed on ' + existingReview.reviewed_at]] : [])
    ];
    const ok = await confirm(
      'review evidence · #' + o.hid,
      fields,
      existingReview ? 'update review' : 'mark reviewed by you',
      'this review is saved locally on this device to record your sign-off. it does not sign or send any wallet transaction.'
    );
    if (!ok) return;
    const note = await ask('review note (optional)', 'e.g. verified tests and diff', { optional: true, value: existingReview?.note || '' });
    if (app.demo) {
      app.handoffReviews = { ...(app.handoffReviews || {}), [String(o.hid)]: { status: 'reviewed', note, reviewed_at: new Date().toISOString() } };
    } else {
      saveHandoffReview(client.circleId, o.hid, { status: 'reviewed', note });
      app.handoffReviews = loadHandoffReviews(client.circleId);
    }
    notify('handoff #' + o.hid + ' marked reviewed by you');
  }

  async function homeChatAction() {
    const hasReply = app.feed.some(e => {
      const a = chatAuthor(e.kind, app.customAgents);
      return !a.self && e.kind !== 'error' && e.kind !== 'octra' && String(e.text || '').trim();
    });
    const focus = nextAction(app);
    const choice = await pick('home actions', [
      hasReply && opt('make', 'make handoff from a reply', 'turn a reply into an encrypted circle job'),
      opt('resume', 'resume work', 'last decision, open job, claimer, and evidence'),
      opt('preview', 'preview what goes next (ctrl+g)', 'see what goes now vs what tools can fetch later'),
      opt('dir', app.folderGrant ? 'manage folder grant (' + app.folderGrant.label + ')' : 'attach a local folder (/dir)', app.folderGrant ? 'detach or change access' : 'read-only for 1 turn by default'),
      opt('clear', 'clear chat on this device (0 OCT)', 'instant local clear, circle jobs stay intact'),
      opt('next', focus.title, focus.detail)
    ], 'choose an action or press esc to continue typing.', 0);
    if (choice === 'make') return makeHandoffFromReply();
    if (choice === 'resume') return resumeWorkMenu();
    if (choice === 'preview') return ui.previewChat?.();
    if (choice === 'dir') return dirMenu();
    if (choice === 'clear') return clearChat({ quick: true });
    if (choice === 'next') {
      open(focus.tab, focus.item ? (focus.tab === 'handoffs' ? focus.item.hid : focus.item.id ?? focus.item.name) : undefined);
      if (focus.create) return newItem(focus.tab);
    }
  }
  async function handoffForm(agent = '', slot = '') {
    const attached = slot ? app.memory.find(note => note.slot === slot) : null;
    let toAgent = isLocalOnlyContext(attached) ? 'local' : agent;
    toAgent ||= await pick('new handoff / assign to', [opt('any', 'any agent'), ...agents(app)]);
    const title = await ask('handoff / task for ' + agentName(toAgent, app.customAgents), 'what needs doing?');
    const summary = await ask('handoff / instructions', 'optional context and next steps', { optional: true, multiline: true });
    const notes = app.memory.filter(o => !o.locked && (toAgent === 'local' || toAgent === 'any' || !isLocalOnlyContext(o)));
    const ctxSlot = slot || (notes.length ? await pick('handoff / attach a note', [
      opt('', 'continue without a note'), ...notes.map(o => opt(o.slot, o.title || o.slot, isLocalOnlyContext(o) ? 'local-only / ' + o.slot : o.slot))
    ]) : '');
    const priority = await pick('handoff / priority', ['normal', 'high', 'urgent', 'low'].map(p => opt(p, p)));
    const linked = notes.find(o => o.slot === ctxSlot);
    if (isLocalOnlyContext(linked)) toAgent = 'local';
    if (toAgent === 'any') {
      const visibility = await pick('handoff visibility', [
        opt('shared', 'shared', 'available to any connected agent'),
        opt('local', 'local-only', 'assign to @local')
      ]);
      if (visibility === 'local') toAgent = 'local';
    }
    const isPrivate = toAgent === 'local';
    const canRunNow = canLaunchHandoff(toAgent);
    const ans = await confirm(
      'review handoff',
      [['to', agentName(toAgent, app.customAgents)], ['task', title], ['instructions', summary],
        ['memory', ctxSlot], ['visibility', isPrivate ? 'local-only' : 'shared'], ['priority', priority]],
      canRunNow ? 'save and run now' : 'create',
      canRunNow ? 'save and run writes the handoff to the circle, claims it for ' + agentName(toAgent, app.customAgents) + ' and starts work in chat. save to queue leaves it open.' : '',
      canRunNow ? { queueLabel: 'save to queue' } : null
    );
    if (!ans) return;
    const created = await createHandoff({ toAgent, title, summary, ctxSlot, priority, isPrivate });
    if (canRunNow && ans === true && created) {
      return runSavedHandoffOrRecover(created, toAgent);
    }
  }
  async function handoffMenu(o) {
    const active = ['open', 'claimed'].includes(o.status);
    const openOrExpired = o.status === 'open' || o.lease_expired;
    const reviewed = app.handoffReviews?.[String(o.hid)]?.status === 'reviewed';
    const choice = await pick('handoff #' + o.hid + ' (' + jobLifecycleLabel(o, app.handoffReviews?.[String(o.hid)]) + ')', [
      o.status === 'done' && opt('review', reviewed ? 'update personal review' : 'review evidence & mark reviewed', 'personal sign-off on this device (does not sign wallet txs)'),
      active && opt('run_now', openOrExpired ? 'run now (claim & execute)' : 'continue in home chat',
        openOrExpired ? 'claim, execute, checkpoint, and complete' : 'resume and complete #' + o.hid),
      active && opt('launch', 'launch interactive session', 'full agent terminal with task context'),
      o.ctx_slots?.length && opt('memory', 'open linked memory'),
      openOrExpired && opt('claim', 'claim for yourself', 'lease for 300 epochs'),
      active && opt('note', 'add a checkpoint note'),
      active && opt('done', 'mark agent reported done'),
      o.status === 'claimed' && opt('release', 'release to the queue'),
      opt('export', 'export markdown', 'original or current handoff · 0 OCT')
    ], o.title);
    if (choice === 'review') return reviewHandoffEvidence(o);
    if (choice === 'export') return records.exportFile(o);
    if (choice === 'memory') {
      const slot = o.ctx_slots.length === 1 ? o.ctx_slots[0] : await pick('linked memory', o.ctx_slots.map(s => opt(s, s)));
      if (slot.startsWith('records/handoffs/')) {
        const source = await readHandoffMarkdown(client, o.hid, { original: true });
        return info('original handoff · #' + o.hid, clean(source, true));
      }
      if (!app.memory.some(n => n.slot === slot)) throw new Error('linked note unavailable');
      return open('memory', slot);
    }
    if (choice === 'run_now' || choice === 'launch') {
      const choices = isLocalOnlyHandoff(o) ? [opt('local', 'local model', '@local')] : agents(app);
      const ids = choices.map(c => c.value);
      const id = await pick((choice === 'run_now' ? 'run handoff #' : 'launch session for #') + o.hid, choices, o.title, Math.max(0, ids.indexOf(o.to_agent)));
      if (choice === 'run_now') return executeHandoffInChat(o, id);
      return runAgent(id, '', o);
    }
    if (app.demo) return previewOnly('handoff actions');
    if (choice === 'note') {
      const body = await ask('add a checkpoint note', 'progress or context', { multiline: true });
      busy('adding note');
      await client.addHandoffNote(o.hid, { agent: owner, body });
    } else {
      const summary = choice === 'done' ? await ask('mark done', 'summary of the result') : '';
      if (!await confirm('update handoff #' + o.hid, [['task', o.title], ['summary', summary]], choice)) return;
      busy('updating handoff');
      if (choice === 'claim') await client.claimHandoff(o.hid, { lease: 300, agent: owner });
      else await client.updateHandoffStatus(o.hid, choice, { agent: owner, summary });
    }
    await refresh(false, false);
    notify('updated handoff #' + o.hid);
  }

  function rememberActiveAgent(id) {
    if (app.activeAgent && id && app.activeAgent !== id && app.folderGrant) {
      app.folderGrant = null;
    }
    app.activeAgent = id;
    if (!app.demo && client?.circleId) saveActiveAgent(client.circleId, id);
  }

  async function ensureDispatchAccess(id, { preserveDraft = '' } = {}) {
    const access = checkDispatchAccess({
      agentId: id,
      customAgents: app.customAgents,
      folderGrant: app.folderGrant,
      allowUnrestricted: app.unrestrictedAgents?.has(id)
    });
    if (access.ok) return { access, agentId: id };
    if (typeof pick !== 'function') {
      const err = new Error(access.reason);
      err.code = access.code;
      throw err;
    }
    const label = agentName(id, app.customAgents);
    const circleOnlyReady = readyAgents(app)
      .filter(aid => aid !== id && aid !== 'onchain' && adapterAccessPolicy(aid, app.customAgents).circleOnlySupported);
    const choice = await pick(
      'circle-only mode unavailable · ' + label,
      [
        ...circleOnlyReady.map(aid => opt('switch:' + aid, 'switch to @' + handle(aid) + ' (circle-only enforced)', agentName(aid, app.customAgents))),
        opt('allow', 'allow local tools for ' + label + ' this session', 'exposes local files and shell tools to ' + label, true),
        opt('cancel', 'cancel (nothing was sent)', 'keep your draft intact')
      ],
      access.reason
    );
    if (String(choice).startsWith('switch:')) {
      const nextId = choice.slice(7);
      rememberActiveAgent(nextId);
      const nextAccess = checkDispatchAccess({
        agentId: nextId,
        customAgents: app.customAgents,
        folderGrant: app.folderGrant,
        allowUnrestricted: app.unrestrictedAgents?.has(nextId)
      });
      return { access: nextAccess, agentId: nextId };
    }
    if (choice === 'allow') {
      const confirmed = await confirm(
        'allow local tools for ' + label,
        [
          ['agent', label],
          ['risk', label + ' can read local files and run commands in this session'],
          ['scope', 'applies until you lock or quit octra']
        ],
        'allow local tools',
        'only allow local tools when you intend for ' + label + ' to access files on this machine.'
      );
      if (confirmed) {
        app.unrestrictedAgents.add(id);
        const allowed = checkDispatchAccess({
          agentId: id,
          customAgents: app.customAgents,
          folderGrant: app.folderGrant,
          allowUnrestricted: true
        });
        return { access: allowed, agentId: id };
      }
    }
    if (preserveDraft) ui.restoreInput?.(preserveDraft);
    notify('nothing was sent');
    return null;
  }

  async function maybeWarnFileDerived(nextAgentId) {
    if (nextAgentId === 'local' || !app.feed.some(m => m.fileDerived)) return true;
    if (app.fileWarnedProviders?.has(nextAgentId)) return true;
    const label = agentName(nextAgentId, app.customAgents);
    const choice = await pick(
      'chat contains file-derived replies',
      [
        opt('fresh', 'start a fresh local chat first (0 OCT)', 'clears file-derived replies before sending to ' + label),
        opt('continue', 'send anyway to ' + label, 'recent replies in chat will be included in its prompt'),
        opt('cancel', 'cancel', 'nothing sent')
      ],
      'earlier replies in this chat came from a local /dir grant. switching to ' + label + ' includes recent chat replies unless you clear chat first.'
    );
    if (choice === 'cancel') return false;
    if (choice === 'fresh') {
      await clearChat({ quick: true });
      return true;
    }
    app.fileWarnedProviders.add(nextAgentId);
    return true;
  }

  async function dirMenu(rest = '') {
    const trimmed = String(rest || '').trim();
    if (['off', 'clear', 'detach', 'none'].includes(trimmed.toLowerCase())) {
      app.folderGrant = null;
      notify('folder detached · back to circle-only mode');
      return;
    }
    if (app.folderGrant && !trimmed) {
      const g = app.folderGrant;
      const act = await pick('folder access active', [
        opt('detach', 'detach folder (return to circle-only)', g.path),
        opt('change', 'attach a different folder', 'replace current grant'),
        opt('keep', 'keep current grant', `${g.mode} · ${g.remainingTurns} turn(s) left`)
      ], `attached: ${g.path} (${g.mode}, ${g.remainingTurns} turn(s) left). detaches automatically when you switch agents, clear chat, or lock.`);
      if (act === 'detach') { app.folderGrant = null; notify('folder detached · back to circle-only mode'); return; }
      if (act === 'keep') return;
    }
    const rawPath = trimmed || await ask('attach local folder (/dir)', 'path to a project folder (avoid ~ or /)', { value: process.cwd() });
    const expanded = rawPath === '~' ? os.homedir() : rawPath.startsWith('~/') ? path.join(os.homedir(), rawPath.slice(2)) : rawPath;
    const abs = path.resolve(expanded);
    if (isSensitiveRootDir(abs)) {
      const ok = await confirm(
        'sensitive folder warning',
        [['folder', abs], ['risk', 'contains credentials (~/.ssh, configs) or system files.']],
        'attach anyway',
        'prefer attaching a specific project subfolder instead of your home or root directory.'
      );
      if (!ok) return;
    }
    const preset = await pick('folder access mode · ' + path.basename(abs), [
      opt({ mode: 'read', turns: 1 }, 'read-only for 1 turn (recommended)', 'auto-detaches after 1 reply · enforced on claude code'),
      opt({ mode: 'read', turns: 10 }, 'read-only until agent switch or /clear', 'no edits or shell · enforced on claude code'),
      opt({ mode: 'write', turns: 1 }, 'read + write for 1 turn', 'allows file edits inside this folder · no shell'),
      opt({ mode: 'shell', turns: 1 }, 'read + write + shell for 1 turn', 'allows local shell commands in this folder', true)
    ], 'files read by a cloud agent can be sent to that provider. replies produced under a folder grant are flagged before sharing onward.');
    app.folderGrant = normalizeFolderGrant({
      path: abs,
      mode: preset.mode,
      turns: preset.turns,
      agent: app.activeAgent || ''
    });
    notify(`attached ${app.folderGrant.label} (${preset.mode}, ${preset.turns} turn${preset.turns === 1 ? '' : 's'})`);
  }

  function setDefault(id) {
    if (id === 'local') {
      if (!app.localModel) throw new Error('configure a local model with /model local first');
      rememberActiveAgent('local');
      notify('chatting with local (' + (app.localModel.label || app.localModel.model) + ')');
      return;
    }
    if (id === 'onchain') {
      rememberActiveAgent('onchain');
      notify(app.computeModel ? 'chatting with octra private (devnet preview)' : 'octra private onchain is coming soon (configure devnet preview in /model)');
      return;
    }
    const custom = (app.customAgents || []).find(x => x.id === id);
    if (custom) {
      if (!custom.authenticated) throw new Error(custom.label + ' binary not found on PATH');
      rememberActiveAgent(id);
      notify('chatting with ' + (custom.label || id));
      return;
    }
    const a = app.agents.find(x => x.id === id);
    if (!a?.authenticated) throw new Error('sign in to ' + agentName(id) + ' in the agents tab first');
    rememberActiveAgent(id);
    notify('chatting with ' + agentName(id));
  }

  function cycleAgent(step = 1) {
    const list = readyAgents(app);
    if (!list.length) {
      notify('open agents (tab 3) or set up a model with /model local', true);
      return false;
    }
    if (list.length === 1) {
      if (app.activeAgent !== list[0]) setDefault(list[0]);
      return false;
    }
    const cur = list.indexOf(app.activeAgent);
    const next = list[(cur < 0 ? 0 : cur + step + list.length) % list.length];
    rememberActiveAgent(next);
    const label = next === 'local' && app.localModel
      ? 'local (' + (app.localModel.label || app.localModel.model) + ')'
      : agentName(next, app.customAgents);
    notify('chatting with ' + label);
    return true;
  }

  function recordUsage(agentId, usage) {
    if (!usage || typeof usage !== 'object') return;
    const used = Number(usage.used || usage.total_tokens || (Number(usage.prompt_tokens || 0) + Number(usage.completion_tokens || 0)) || 0);
    if (used > 0) {
      app.contextUsage.set(agentId, {
        used,
        context_window: Number(usage.context_window || 0)
      });
    }
  }

  function reviewNewProposals(knownIds) {
    return poll().then(() => {
      const createdList = app.approvals.filter(p => p.status === 'pending' && !knownIds.has(p.id));
      if (!createdList.length) return;
      if (!app.dialog && !app.input.text && app.tab === 'home') {
        const first = createdList[0];
        if (createdList.length > 1) notify(createdList.length + ' requests queued, reviewing #' + first.id + ' first');
        wallet.review(first, 'review').catch(err => {
          if (err?.message && !/cancel/i.test(err.message)) notify(err.message, true);
        });
      } else {
        notify(createdList.length === 1
          ? 'request #' + createdList[0].id + ' ready for confirmation (press enter or 7)'
          : createdList.length + ' requests ready in the approvals tab');
      }
    }).catch(() => {});
  }

  async function stopPrompt(id) {
    const run = app.runs.get(id);
    if (!run) return notify('prompt finished');
    if (!await confirm('stop ' + agentName(id), [], 'stop prompt', 'completed actions will remain in the workspace.')) return;
    if (app.runs.get(id) !== run) return notify('prompt finished');
    app.runs.delete(id);
    run.abort();
    notify('stopped ' + agentName(id));
  }

  async function localMenu() {
    const cur = app.localModel;
    const running = app.runs.has('local');
    const place = cur && (isLoopbackUrl(cur.url) ? 'on this machine' : 'remote endpoint');
    const choice = await pick('local model', [
      running && opt('stop', 'stop current prompt', 'keep completed actions', true),
      cur && opt('default', 'chat with @local', cur.label || cur.model),
      cur && opt('view', 'model details', place),
      !running && opt('detect', 'find models on this machine', 'ollama, LM studio, llama.cpp or MLX'),
      !running && opt('set', cur ? 'edit model settings' : 'set up manually', 'endpoint, model and tools'),
      !running && cur && opt('clear', 'remove model', 'clear these settings', true)
    ], cur
      ? `${cur.label || cur.model} @ ${cur.url}`
      : 'start a model on this machine, then select it here. you can also enter a compatible endpoint.');
    if (choice === 'stop') return stopPrompt('local');
    if (choice === 'view') {
      return info('local model / ' + place, 'the selected endpoint receives your prompts and any notes and handoffs included in the request.', [
        ['model', cur.model],
        ['label', cur.label],
        ['endpoint', cur.url],
        ['token secret', cur.token_secret || '(none)'],
        ['tool rounds', String(cur.max_tool_rounds ?? 8)]
      ]);
    }
    if (choice === 'default') { open('home'); return setDefault('local'); }
    if (app.demo) return previewOnly('local model');
    if (choice === 'clear') {
      if (!await confirm('clear local model', [['model', cur.model], ['endpoint', cur.url]], 'clear')) return;
      const cfg = loadLocalConfig();
      delete cfg.local_model;
      saveLocalConfig(cfg);
      app.localModel = null;
      if (app.activeAgent === 'local') rememberActiveAgent('');
      notify('cleared local model');
      return;
    }
    if (choice === 'detect') {
      busy('probing local runtimes on 127.0.0.1');
      const found = await probeLocalRuntimes();
      busy('');
      if (!found.length) {
        return info('no local runtime detected',
          'start ollama, LM studio, or llama-server on 127.0.0.1 first, then re-run /model local.\n\nquick start on macos:\n  brew install ollama\n  ollama pull qwen3:8b\n  ollama serve');
      }
      const choices = [];
      for (const r of found) {
        for (const m of r.models) choices.push(opt({ url: r.url, model: m, label: m }, m, r.runtime + ' / ' + r.url));
      }
      const picked = await pick('detected local models', choices, 'choose a model to connect as @local');
      const saved = validateLocalModelConfig({ ...picked, max_tool_rounds: cur?.max_tool_rounds });
      const cfg = loadLocalConfig();
      saveLocalConfig({ ...cfg, local_model: saved });
      app.localModel = saved;
      rememberActiveAgent('local');
      notify('connected @local (' + saved.model + ')');
      return;
    }
    const url = await ask('local / endpoint URL', 'http://127.0.0.1:11434/v1', { value: cur?.url || 'http://127.0.0.1:11434/v1' });
    const model = await ask('local / model name', 'for example qwen3:8b or gemma3:4b', { value: cur?.model || '' });
    const label = await ask('local / short label', 'optional display label', { value: cur?.label || model, optional: true });
    const sameEndpoint = cur?.url === normalizeLocalBaseUrl(url);
    const tokenSecret = await ask('local / token secret name', 'optional vault entry, leave blank for ollama', {
      value: sameEndpoint ? cur?.token_secret || '' : '', optional: true
    });
    const rounds = await ask('local / tool rounds', '0 for chat only, up to 16 for tools', {
      value: String(cur?.max_tool_rounds ?? 8),
      validate: s => /^(?:[0-9]|1[0-6])$/.test(s) ? '' : 'enter a whole number from 0 to 16'
    });
    const saved = validateLocalModelConfig({
      url, model, label, token_secret: tokenSecret, max_tool_rounds: rounds,
      allow_insecure: sameEndpoint && cur?.allow_insecure
    });
    if (!isLoopbackUrl(saved.url) && !await confirm('use remote model', [
      ['endpoint', saved.url], ['model', saved.model], ['tool rounds', String(saved.max_tool_rounds)]
    ], 'use endpoint', 'this endpoint will receive your prompts and included circle context, including local-only notes and handoffs.')) return;
    const cfg = loadLocalConfig();
    saveLocalConfig({ ...cfg, local_model: saved });
    app.localModel = saved;
    rememberActiveAgent('local');
    notify('saved @local (' + saved.model + ')');
  }

  function startChatTurn(id, label, prompt, routine, run, { handoff = null, grantSnapshot = null } = {}) {
    rememberActiveAgent(id);
    const knownIds = new Set(app.approvals.map(p => p.id));
    const recentChat = handoff ? [] : app.feed.slice(-20);
    const gen = app.chatGen || 0;
    const controller = new AbortController();
    const { signal } = controller;
    if (routine) app.focusHandoff = null;
    open('home');
    const userCapture = app.chatSync?.captureMessage?.({
      role: 'user',
      from: 'owner',
      to: id,
      source: routine ? 'routine' : handoff ? 'handoff' : 'chat',
      visibility: id === 'local' ? 'local-only' : 'shared',
      fileDerived: Boolean(grantSnapshot),
      text: prompt
    });
    const userMeta = userCapture?.id ? { id: userCapture.id, ...(userCapture.msg?.gen ? { gen: userCapture.msg.gen } : {}), ...(grantSnapshot ? { fileDerived: true, folder: grantSnapshot.label } : {}) } : (grantSnapshot ? { fileDerived: true, folder: grantSnapshot.label } : null);
    feed('you / ' + label, prompt, userMeta);
    app.runs.set(id, controller);
    const stillInChat = () => !signal.aborted && (app.chatGen || 0) === gen;
    async function finish() {
      let status = 'error';
      let failure = '';
      try {
        const res = await run({ prompt, recentChat, signal });
        status = res.code ? 'error' : 'ok';
        if (res.code) failure = 'agent exited with code ' + res.code + '.';
        if (stillInChat()) {
          recordUsage(id, res.usage);
          const replyText = res.stdout || res.stderr || 'no reply';
          let replyMeta = grantSnapshot ? { fileDerived: true, folder: grantSnapshot.label } : null;
          if (!res.code && res.stdout && userCapture?.queued) {
            const agentCapture = app.chatSync?.captureMessage?.({
              role: 'agent',
              from: id,
              to: 'owner',
              replyTo: userCapture?.id || null,
              source: routine ? 'routine' : handoff ? 'handoff' : 'chat',
              visibility: id === 'local' ? 'local-only' : 'shared',
              fileDerived: Boolean(grantSnapshot),
              text: res.stdout
            });
            if (agentCapture?.id) {
              replyMeta = { ...(replyMeta || {}), id: agentCapture.id, ...(agentCapture.msg?.gen ? { gen: agentCapture.msg.gen } : {}) };
            }
          }
          feed(res.code ? 'error' : label, replyText, replyMeta);
          if (app.tab !== 'home') notify(label + ' replied on home');
        }
      } catch (err) {
        failure = err;
        if (stillInChat()) feed('error', err.message || err);
      } finally {
        if (app.runs.get(id) === controller) app.runs.delete(id);
        if (grantSnapshot && app.folderGrant && app.folderGrant.path === grantSnapshot.path) {
          app.folderGrant.remainingTurns = Math.max(0, (app.folderGrant.remainingTurns ?? 1) - 1);
          if (app.folderGrant.remainingTurns <= 0) {
            app.folderGrant = null;
            if (!signal.aborted) notify('folder access expired · back to circle-only mode');
          }
        }
      }
      if (!signal.aborted) {
        ui.draw();
        reviewNewProposals(knownIds);
      }
      if (routine) {
        try {
          app.routines = await recordRoutineResult(client, routine, signal.aborted ? 'cancelled' : status, owner);
        } catch (err) {
          notify('run status was not saved. ' + err.message, true);
        }
      }
      if (!signal.aborted) await refresh(false, false);
      if (handoff && failure && stillInChat()) {
        await recoverSavedHandoff(handoff, failure);
      }
    }
    finish().catch(err => { if (typeof err !== 'symbol') notify(err.message, true); });
  }

  async function runLocalPrompt(promptText, handoff = null, claim = false, routine = null) {
    if (app.demo) return previewOnly('local model');
    if (!app.localModel) {
      if (!handoff) ui.restoreInput?.('@local ' + promptText);
      return localMenu();
    }
    if (app.runs.has('local')) throw new Error('local model is working. wait for its reply or stop it.');
    const runner = ui.runLocal || runLocalModelTurn;
    startChatTurn('local', 'local', promptText, routine, turn => runner({
      ...turn, config: app.localModel, client, handoff, handoffId: handoff?.hid, claim, promptLocalOnly: !handoff && !routine
    }), { handoff });
  }

  async function runCustomOpenAiPrompt(custom, promptText, handoff = null, claim = false, routine = null) {
    const label = custom.label || custom.id;
    if (app.demo) return previewOnly(label);
    if (app.runs.has(custom.id)) throw new Error(label + ' is working. wait for its reply or stop it.');
    if (!handoff && !await maybeWarnFileDerived(custom.id)) return;
    const model = getAgentModel(custom.id, app);
    const runner = ui.runLocal || runLocalModelTurn;
    startChatTurn(custom.id, label, promptText, routine, turn => runner({
      ...turn, client, handoff, handoffId: handoff?.hid, claim,
      config: {
        url: custom.manifest.url,
        model: model === 'default' ? (custom.manifest.default_model || 'default') : model,
        label,
        max_tool_rounds: 8
      },
      callerScope: 'cloud',
      agentId: custom.id
    }), { handoff });
  }

  async function computeModelMenu() {
    const cur = app.computeModel;
    const choice = await pick('octra private onchain (coming soon)', [
      cur && opt('view', 'view devnet preview circle', cur.label || cur.circle_id.slice(0, 14)),
      opt('set', cur ? 'update devnet preview circle' : 'configure devnet preview circle', 'resource compute root circle + 4 roots'),
      cur && opt('default', 'chat with @onchain (preview)', 'review each compute quote'),
      cur && opt('clear', 'remove preview circle', 'clear devnet compute settings', true)
    ], cur
      ? 'private onchain models are coming soon. devnet preview active: ' + (cur.label || cur.circle_id)
      : 'private onchain models are coming soon. use @local for private inference today, or configure a devnet resource compute preview circle below.');
    if (choice === 'view') {
      return info('octra private onchain / devnet preview', '', [
        ['status', 'coming soon (devnet preview)'],
        ['label', cur.label],
        ['circle', cur.circle_id],
        ['method', cur.method_name],
        ['graph root', cur.graph_root],
        ['model root', cur.model_root],
        ['program root', cur.program_root],
        ['executor root', cur.executor_root],
        ['unit price', cur.unit_price],
        ['fee cap', cur.fee_cap],
        ['template', cur.params_template]
      ]);
    }
    if (choice === 'default') { open('home'); return setDefault('onchain'); }
    if (app.demo) return previewOnly('octra private onchain');
    if (choice === 'clear') {
      if (!await confirm('clear preview circle', [['circle', cur.circle_id]], 'clear')) return;
      const cfg = loadLocalConfig();
      delete cfg.compute_model;
      saveLocalConfig(cfg);
      app.computeModel = null;
      if (app.activeAgent === 'onchain') rememberActiveAgent('');
      notify('cleared onchain preview circle');
      return;
    }
    const label = await ask('model / label', 'for example qwen3-0.6b', { value: cur?.label || '', optional: true });
    const circleId = await ask('model / root circle ID', 'oct...', { value: cur?.circle_id || '' });
    const methodName = await ask('model / method name', 'for example generate or infer', { value: cur?.method_name || 'infer' });
    const graphRoot = await ask('model / graph_root', '64-char lowercase hex', { value: cur?.graph_root || '' });
    const modelRoot = await ask('model / model_root', '64-char lowercase hex', { value: cur?.model_root || '' });
    const programRoot = await ask('model / program_root', '64-char lowercase hex', { value: cur?.program_root || '' });
    const executorRoot = await ask('model / executor_root', '64-char lowercase hex', { value: cur?.executor_root || '' });
    const unitPrice = await ask('model / unit_price', 'decimal integer', { value: String(cur?.unit_price || DEFAULT_COMPUTE_LIMITS.unit_price) });
    const feeCap = await ask('model / fee_cap', 'decimal integer', { value: String(cur?.fee_cap || DEFAULT_COMPUTE_LIMITS.fee_cap) });
    const template = await ask('model / params template', 'leave blank for ["<prompt>"] or use {{prompt}}', { value: cur?.params_template || '', optional: true });
    const spec = validateComputeSpec({
      label, circle_id: circleId, method_name: methodName,
      graph_root: graphRoot, model_root: modelRoot, program_root: programRoot, executor_root: executorRoot,
      unit_price: unitPrice, fee_cap: feeCap
    });
    if (template) buildModelPromptParams('test', template);
    const saved = { ...spec, params_template: template };
    const cfg = loadLocalConfig();
    saveLocalConfig({ ...cfg, compute_model: saved });
    app.computeModel = saved;
    notify('saved devnet onchain preview circle');
  }

  async function pickProviderModel(agentId) {
    if (agentId === 'local') return localMenu();
    if (agentId === 'onchain') return computeModelMenu();
    const cur = getAgentModel(agentId, app);
    const spec = PROVIDER_MODELS[agentId];
    if (spec) {
      const choices = [
        ...spec.models.map(m => opt(
          m.id,
          m.label,
          (m.id === cur ? 'current / ' : '') + Math.round(m.context_window / 1000) + 'k ctx'
        )),
        opt('__custom__', '+ enter custom model id', 'override with any model string')
      ];
      const idx = Math.max(0, spec.models.findIndex(m => m.id === cur));
      const picked = await pick('model / ' + spec.label, choices, (agentId === 'codex' && ['low', 'medium', 'high'].includes(cur) ? 'reasoning effort  ' : 'current model  ') + cur, idx);
      const nextModel = picked === '__custom__'
        ? await ask('model id for ' + spec.label, 'exact model id', { value: cur })
        : picked;
      if (app.demo) return previewOnly('save model');
      saveAgentModel(agentId, nextModel);
      notify(spec.label + ' model -> ' + shortModelName(agentId, nextModel));
      return;
    }
    const custom = (app.customAgents || []).find(a => a.id === agentId);
    if (!custom) throw new Error('unknown agent: ' + agentId);
    const nextModel = await ask('model id for ' + (custom.label || custom.id), 'model id passed via ' + (custom.manifest.model_flag || 'config'), { value: cur === 'default' ? '' : cur });
    if (app.demo) return previewOnly('save model');
    saveAgentModel(agentId, nextModel);
    notify((custom.label || custom.id) + ' model -> ' + shortModelName(agentId, nextModel));
  }

  async function modelMenu(rest = '') {
    const parts = String(rest || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      const rawProvider = parts[0].toLowerCase();
      const targetModel = parts.slice(1).join(' ');
      const custom = (app.customAgents || []).find(a => a.id === rawProvider);
      const id = rawProvider === 'local' || rawProvider === 'onchain' || custom
        ? rawProvider
        : resolveAgentId(rawProvider, false);
      if (id === 'local') return localMenu();
      if (id === 'onchain') return computeModelMenu();
      if (!PROVIDER_MODELS[id] && !custom) throw new Error('unknown provider: ' + parts[0]);
      if (app.demo) return previewOnly('save model');
      saveAgentModel(id, targetModel);
      notify(agentName(id, app.customAgents) + ' model -> ' + shortModelName(id, targetModel));
      return;
    }
    if (parts.length === 1) {
      const arg = parts[0].toLowerCase();
      if (arg === 'local') return localMenu();
      if (arg === 'onchain' || arg === 'octra') return computeModelMenu();
      const custom = (app.customAgents || []).find(a => a.id === arg);
      if (custom) return pickProviderModel(custom.id);
      const id = resolveAgentId(arg, false);
      if (PROVIDER_MODELS[id]) return pickProviderModel(id);
      if (app.activeAgent && (PROVIDER_MODELS[app.activeAgent] || (app.customAgents || []).some(a => a.id === app.activeAgent))) {
        if (app.demo) return previewOnly('save model');
        saveAgentModel(app.activeAgent, parts[0]);
        notify(agentName(app.activeAgent, app.customAgents) + ' model -> ' + shortModelName(app.activeAgent, parts[0]));
        return;
      }
      throw new Error('specify provider: /model <claude|codex|kimi|antigravity> <model-id>');
    }
    const active = app.activeAgent;
    const providerChoices = [
      opt('local', 'local model (private)', app.localModel ? (app.localModel.label || app.localModel.model) : 'set up ollama / MLX / llama.cpp'),
      ...AGENT_IDS.map(id => {
        const cur = getAgentModel(id, app);
        return opt(id, agentName(id), (active === id ? 'active / ' : '') + shortModelName(id, cur));
      }),
      ...(app.customAgents || []).map(a => opt(a.id, a.label || a.id, shortModelName(a.id, getAgentModel(a.id, app)) || 'custom')),
      opt('onchain', 'octra private onchain', app.computeModel ? 'coming soon (devnet preview set)' : 'coming soon')
    ];
    const startIdx = Math.max(0, providerChoices.findIndex(c => c.value === active));
    const provider = await pick('models / choose provider', providerChoices, 'choose a model or reasoning effort. private onchain models are coming soon.', startIdx);
    return pickProviderModel(provider);
  }

  function applyLocalChatClear() {
    app.contextUsage.clear();
    app.chatGen = (app.chatGen || 0) + 1;
    app.focusHandoff = null;
    app.folderGrant = null;
    app.fileWarnedProviders.clear();
    const syncClear = app.chatSync?.clearLocal?.() || { cancelled: 0, inflight_tx: null };
    if (ui.clearFeed) ui.clearFeed();
    else { app.history = []; app.feed = []; }
    open('home');
    return syncClear;
  }

  async function resetAllDevicesChat() {
    if (app.demo) return previewOnly('cross-device chat reset');
    if (app.runs.size) {
      return notify('stop the prompt in the agents tab or wait for it to finish before resetting chat.', true);
    }
    app.pendingResetTx = pendingChatReset(client.circleId) || app.pendingResetTx;
    if (app.pendingResetTx) {
      const checkChoice = await pick(
        'pending cross-device reset receipt',
        [
          opt('check', 'check receipt for ' + String(app.pendingResetTx).slice(0, 14), 'verify confirmation without sending another tx'),
          opt('cancel', 'back', 'keep local chat clean')
        ],
        'previous reset tx: ' + app.pendingResetTx
      );
      if (checkChoice === 'cancel') return;
      if (checkChoice === 'check') {
        busy('checking reset transaction receipt');
        const st = await syncChatReset(client, { pending: app.pendingResetTx });
        app.pendingResetTx = st.state === 'unknown' ? st.tx_hash : null;
        if (st.ok) {
          await app.chatSync?.completeSharedReset?.();
          await refresh(false, false);
          return notify('cross-device reset confirmed');
        }
        if (st.state === 'failed') app.chatSync?.failSharedReset?.('cross-device reset failed');
        return notify(st.state === 'failed' ? 'reset failed · no retry sent' : 'execution receipt pending · no retry sent', true);
      }
      return;
    }
    const ok = await confirm(
      'reset chats on all devices',
      [
        ['cost', '~0.001 OCT (1 encrypted circle write)'],
        ['circle', app.status?.circle_id || client?.circleId],
        ['slot', 'chat/session'],
        ['keep', 'circle notes, decisions, handoffs, wallets, and secrets'],
        ['immutable', 'past onchain history is never erased, starts a new session generation']
      ],
      'write cross-device reset',
      'clears this device immediately and writes a reset marker to the circle so all devices start a fresh session generation.'
    );
    if (!ok) return;
    app.chatSync?.beginSharedReset?.();
    applyLocalChatClear();
    busy('writing cross-device reset marker to circle');
    try {
      const res = await syncChatReset(client, { agent: owner });
      if (!res?.ok) {
        if (res?.tx_hash) app.pendingResetTx = res.tx_hash;
        if (res?.state === 'failed') app.chatSync?.failSharedReset?.('cross-device reset failed');
        return notify('local chat cleared. circle reset unconfirmed, run /reset-devices to check receipt.', true);
      }
      app.pendingResetTx = null;
      app.chatSession = { session_epoch: res.session_epoch, cleared_at: res.cleared_at, cleared_by: owner };
      await app.chatSync?.completeSharedReset?.();
      await refresh(false, false);
      notify('all-device chat reset · tx ' + String(res.tx_hash || '').slice(0, 12));
    } catch (err) {
      app.chatSync?.failSharedReset?.(err.message || String(err));
      notify('local chat cleared, but circle reset failed: ' + (err.message || err), true);
    }
  }

  async function clearChat({ quick = false } = {}) {
    if (app.runs.size) {
      return notify('stop the prompt in the agents tab or wait for it to finish before clearing chat.', true);
    }
    if (quick) {
      const c = applyLocalChatClear();
      const note = c.inflight_tx
        ? 'fresh local chat (0 OCT · in-flight tx ' + String(c.inflight_tx).slice(0, 12) + ' already submitted)'
        : c.cancelled
          ? 'fresh local chat (0 OCT · ' + c.cancelled + ' unsent cancelled)'
          : 'fresh local chat (0 OCT · circle jobs and notes kept)';
      notify(note);
      return;
    }
    const choice = await pick('clear chat', [
      opt('local', 'clear chat on this device (free, 0 OCT)', 'instant · cancels unsent queue · keeps circle jobs, notes, and other devices'),
      opt('ephemeral', app.ephemeralChat ? 'disable memory-only chat mode' : 'enable memory-only chat mode', 'when on, chat stays in RAM only and is never written to disk or synced'),
      !app.demo && opt('devices', 'reset chat on all devices (paid circle tx)', 'starts a new shared session generation (~0.001 OCT)')
    ], 'device-local chat is free to clear. neither action erases immutable chain history.');
    if (choice === 'local') {
      const c = applyLocalChatClear();
      const note = c.inflight_tx
        ? 'chat cleared locally (0 OCT · already-submitted tx ' + String(c.inflight_tx).slice(0, 12) + ' cannot be recalled)'
        : c.cancelled
          ? 'chat cleared locally (0 OCT · ' + c.cancelled + ' unsent cancelled)'
          : 'chat cleared on this device (0 OCT · circle work kept)';
      notify(note);
      return;
    }
    if (choice === 'ephemeral') {
      if (app.demo) app.ephemeralChat = !app.ephemeralChat;
      else if (!await switchChatMode(app.ephemeralChat ? 'device' : 'memory-only')) return;
      notify(app.ephemeralChat ? 'memory-only chat enabled (nothing saved to disk or chain)' : 'local chat persistence restored');
      return;
    }
    if (choice === 'devices') return resetAllDevicesChat();
  }

  async function switchChatMode(mode, options) {
    const sync = app.chatSync;
    const previous = sync?.getStatus?.() || { mode: app.ephemeralChat ? 'memory-only' : 'device' };
    const changing = previous.mode !== mode;
    if (changing && app.runs?.size) {
      notify('wait for the current replies or stop the agents before switching chat modes', true);
      return false;
    }
    if (changing && mode === 'memory-only' && (previous.queued || app.feed.length || loadChatHistory(client.circleId).length)) {
      const ok = await confirm('start memory-only chat', [
        ['this device', 'removes the local chat file, encrypted cache and unsent queue'],
        ['circle', 'confirmed history stays onchain. submitted writes can still confirm.']
      ], 'clear and continue');
      if (!ok) return false;
    }
    sync?.setMode?.(mode, options);
    app.ephemeralChat = mode === 'memory-only';
    setEphemeralChat(app.ephemeralChat);
    if (app.ephemeralChat && client?.circleId) clearChatHistory(client.circleId);
    if (changing) {
      app.chatGen = (app.chatGen || 0) + 1;
      app.feed = mode === 'sync' ? sync.getVisibleFeedEntries() :
        mode === 'device' ? loadChatHistory(client.circleId) : [];
      app.history = [];
      app.historyPos = -1;
      app.draft = '';
      app.scroll = 0;
      app.newLines = false;
      app.contextUsage.clear();
      app.focusHandoff = null;
    }
    return true;
  }

  async function chatSyncMenu(argStr = '') {
    if (app.demo) return previewOnly('chat sync');
    const sync = app.chatSync;
    if (!sync) throw new Error('chat sync requires an unlocked circle session');
    const parts = String(argStr || '').trim().split(/\s+/).filter(Boolean);
    const sub = (parts[0] || '').toLowerCase();
    const tail = parts.slice(1).join(' ').trim();

    const optInConsent = async (initialCapOu = null) => {
      const modeChoice = await pick('chat persistence mode', [
        opt('sync', 'encrypted circle sync (paid writes)', 'sync eligible new turns across devices under a finite OCT cap'),
        opt('device', 'this device only (free, 0 OCT)', 'local history on this machine, no onchain chat writes'),
        opt('memory-only', 'memory-only (0 OCT, no disk)', 'RAM only, never saved to disk or synced onchain')
      ], 'choose how group chat is stored for this circle on this device.');
      if (modeChoice === 'device') {
        if (!await switchChatMode('device')) return;
        notify('chat mode set to this device only (0 OCT)');
        return;
      }
      if (modeChoice === 'memory-only') {
        if (!await switchChatMode('memory-only')) return;
        notify('memory-only chat enabled (no disk or onchain sync)');
        return;
      }
      const capStr = initialCapOu != null
        ? formatOctRaw(initialCapOu)
        : await ask('spending cap in OCT', 'finite budget cap for encrypted chat sync (for example 0.05)', {
            value: formatOctRaw(sync.getStatus().max_budget_ou || DEFAULT_CHAT_SYNC_CAP_OU),
            validate: v => {
              try { return BigInt(parseOctRaw(v)) >= 1000n ? '' : 'enter at least 0.001 OCT'; }
              catch (e) { return e.message; }
            }
          });
      const capOu = Number(parseOctRaw(capStr));
      const ok = await confirm(
        'enable encrypted circle chat sync',
        [
          ['encrypted', 'circle key holders can read synced messages. a provider sees what you send it.'],
          ['public', 'wallet, circle, time, fees and sizes stay visible onchain, even after a reset.'],
          ['on this device', 'old chat stays here. switch back to device mode to read it.'],
          ['excluded', '@local, /dir file turns, errors and drafts. keep secrets in the vault.'],
          ['device cap', `${formatOctRaw(capOu)} OCT (${capOu} OU) · applies to this device`]
        ],
        'enable encrypted sync',
        'send immediately. eligible new turns sync in the background. enable on each device to continue the same chat.'
      );
      if (!ok) return;
      if (!await switchChatMode('sync', { maxBudgetOu: capOu })) return;
      notify('encrypted circle chat sync enabled · cap ' + formatOctRaw(capOu) + ' OCT');
    };

    if (sub === 'enable' || sub === 'on') {
      const capOu = tail ? Number(parseOctRaw(tail)) : null;
      return optInConsent(capOu);
    }
    if (sub === 'mode') return optInConsent();
    if (sub === 'off' || sub === 'device') {
      if (!await switchChatMode('device')) return;
      return notify('chat sync turned off · this device only');
    }
    if (sub === 'memory-only' || sub === 'ephemeral') {
      if (!await switchChatMode('memory-only')) return;
      return notify('memory-only chat enabled (no disk or onchain sync)');
    }
    if (sub === 'pause') {
      sync.pause('paused by owner');
      return notify('chat sync paused');
    }
    if (sub === 'resume' || sub === 'retry') {
      sync.resume({ retryUnknown: true });
      return notify('chat sync resumed');
    }
    if (sub === 'now' || sub === 'flush' || sub === 'pull') {
      busy('syncing encrypted group chat');
      await sync.pull();
      await sync.flush();
      busy('');
      const st = sync.getStatus();
      return notify('chat sync: ' + st.badge + (st.pause_reason ? ' · ' + st.pause_reason : ''));
    }
    if (sub === 'older') {
      busy('loading older encrypted chat page');
      const r = await sync.loadOlderPage();
      busy('');
      return notify(r.ok ? 'loaded ' + r.messages.length + ' older message(s)' : (r.reason || 'no older pages'));
    }
    if (sub === 'cap') {
      const raw = tail || await ask('new spending cap in OCT', 'for example 0.1', { value: formatOctRaw(sync.getStatus().max_budget_ou) });
      const capOu = Number(parseOctRaw(raw));
      sync.setBudgetCap(capOu, { resume: true });
      return notify('chat sync cap set to ' + formatOctRaw(capOu) + ' OCT');
    }

    const st = sync.getStatus();
    if (sub === 'status') {
      return info('chat sync / ' + st.badge, st.pause_reason || 'send locally first, eligible turns sync encrypted in the background.', [
        ['mode', st.mode],
        ['status', st.badge],
        ['generation', st.gen || '(unverified)'],
        ['head rev', String(st.head_rev)],
        ['queued', String(st.queued)],
        ['spent / cap', `${formatOctRaw(st.spent_ou)} / ${formatOctRaw(st.max_budget_ou)} OCT`],
        st.inflight?.tx_hash ? ['in-flight tx', st.inflight.tx_hash] : null,
        ['older pages', st.has_older_pages ? 'available (scroll up or /chat sync older)' : 'none']
      ].filter(Boolean));
    }
    if (st.mode !== 'sync' && !sub) {
      return optInConsent();
    }
    const choice = await pick('chat sync · ' + st.badge, [
      opt('now', 'sync now (pull and flush)', `queued: ${st.queued} · rev ${st.head_rev}`),
      st.paused ? opt('resume', 'resume / retry sync', st.pause_reason || 'clear pause and retry') : opt('pause', 'pause sync', 'keep messages queued locally'),
      opt('cap', 'change spending cap', `spent ${formatOctRaw(st.spent_ou)} / ${formatOctRaw(st.max_budget_ou)} OCT`),
      st.has_older_pages && opt('older', 'load older encrypted page', 'fetch previous digest-verified page'),
      opt('status', 'view sync details', 'generation, receipts, and budget'),
      opt('mode', 'switch persistence mode', 'encrypted circle sync, device-only, or memory-only')
    ], st.pause_reason || `spent ${formatOctRaw(st.spent_ou)} of ${formatOctRaw(st.max_budget_ou)} OCT cap.`);
    return chatSyncMenu(choice);
  }

  async function recoveryMenu() {
    if (app.demo) return previewOnly('recovery file');
    const cfg = loadLocalConfig();
    const circleId = app.status?.circle_id || client?.circleId || cfg.circle_id || '';
    const netId = app.network || client?.network || cfg.network || 'devnet';
    const priv = app.privacyClass || client?.privacyClass || cfg.privacy_class || (netId === 'mainnet' ? 'public' : 'scoped');
    const choice = await pick('recovery file (.octra.json)', [
      opt('export', 'export / refresh recovery file', 'saves network, circle ID, handle, and encrypted vault (no password)'),
      opt('verify', 'verify a recovery file (read-only)', 'tests recovery file + password without switching workspaces'),
      ...(process.platform === 'darwin' && CIRCLE_RE.test(circleId)
        ? [opt('keychain', 'save circle ID + password to macOS keychain', 'locked by macOS auth under service octra-cli')]
        : []),
      opt('copy_circle', 'copy circle ID only', 'single field to system clipboard')
    ], 'octra cannot recover your circle ID or password. keep your recovery file separate from your workspace password.');
    if (choice === 'copy_circle') {
      const r = copySingleFieldToClipboard(circleId);
      notify(r.ok ? 'circle ID copied (' + r.method + ')' : 'clipboard unavailable: ' + r.error, !r.ok);
      return;
    }
    const loadVaultV2 = async () => {
      let v2 = cfg.circle_id === circleId ? (cfg.vault_v2 || '') : '';
      if (!v2 && typeof client?.rpc?.viewJson === 'function') {
        for (const query of [owner, client?.signer?.address].filter(Boolean)) {
          try {
            const v = await client.rpc.viewJson(circleId, 'get_vault', [query], client.signer);
            if (v?.exists && v.vault) { v2 = v.vault; break; }
          } catch {}
        }
      }
      return v2;
    };
    if (choice === 'keychain') {
      const pw = await ask('workspace password to save', 'input is hidden', {
        mask: true,
        validate: s => s.length < 12 ? 'use at least 12 characters' : ''
      });
      const vaultV2 = await loadVaultV2();
      if (!vaultV2) {
        throw new Error('could not verify password against workspace vault. nothing saved to keychain.');
      }
      try { openVaultV2(vaultV2, pw); }
      catch { throw new Error('password did not unlock this workspace vault. nothing saved to keychain.'); }
      const saveFn = ui.saveKeychain || savePasswordToKeychain;
      const kc = saveFn({ network: netId, circleId, password: pw, label: 'octra-' + netId });
      if (!kc.ok) throw new Error(kc.error || 'macOS keychain save failed');
      return info('saved to macOS keychain', 'both your circle ID and workspace password are stored under macOS auth lock.', [
        ['service', kc.service],
        ['account', kc.account],
        ['label', kc.label]
      ]);
    }
    if (choice === 'export') {
      busy('reading encrypted vault from circle');
      const vaultV2 = await loadVaultV2();
      const defPath = defaultRecoveryPath(netId, circleId);
      const outPath = await ask('recovery file path', defPath, { value: defPath });
      const expanded = outPath.startsWith('~/') ? path.join(os.homedir(), outPath.slice(2)) : outPath;
      const rec = buildRecoveryRecord({
        network: netId,
        circleId,
        handle: owner,
        owner: app.status?.address || client?.signer?.address || cfg.owner || '',
        privacyClass: priv,
        vaultV2
      });
      const written = writeRecoveryFile(expanded, rec);
      return info('recovery file saved', 'store this file separately from your workspace password and test both with /recovery -> verify before leaving this device.', [
        ['file', written],
        ['network', netId],
        ['circle ID', circleId],
        ['public handle', owner],
        ['privacy', priv],
        ['password inside', 'no (password is never saved in this file)']
      ]);
    }
    if (choice === 'verify') {
      const defPath = defaultRecoveryPath(netId, circleId);
      const rawPath = await ask('recovery file to verify', defPath, { value: defPath });
      const expanded = rawPath.startsWith('~/') ? path.join(os.homedir(), rawPath.slice(2)) : rawPath;
      const rec = readRecoveryFile(expanded);
      const pw = await ask('workspace password for verification', 'input is hidden', { mask: true });
      busy('verifying recovery file on ' + rec.network);
      const res = await verifyRecoveryRestore({ recovery: rec, password: pw, rpcUrl: rec.network === netId ? client?.rpcUrl || '' : '' });
      return info('recovery verified', 'read-only restore check passed. active workspace was not changed.', [
        ['network', res.network],
        ['circle ID', res.circle_id],
        ['owner', res.owner],
        ['handle', res.handle],
        ['key epoch', String(res.key_epoch)]
      ]);
    }
  }

  async function addCustomAgent() {
    const choice = await pick('add your own agent (advanced)', [
      opt('cli', 'add custom CLI harness', 'any terminal binary + args + optional menu actions'),
      opt('openai', 'add custom openai endpoint', 'compatible /v1 chat completions API'),
      opt('init', 'self-setup init prompt', 'paste into any agent so it registers itself locally'),
      ...((app.customAgents || []).length ? [opt('remove', 'remove custom agent', String(app.customAgents.length) + ' configured', true)] : [])
    ], 'add any external runtime to the agents tab and address it with @<id>. manifests live in ~/.octra/agents/<id>.json.');
    if (choice === 'init') {
      return info('self-setup prompt for any harness', buildCustomAgentInitPrompt({ cliPath: cloudCliPath || 'octra' }));
    }
    if (app.demo) return previewOnly('custom agents');
    if (choice === 'remove') {
      const target = await pick('remove custom agent', app.customAgents.map(a => opt(a.id, a.label || a.id, a.bin || '')));
      if (!await confirm('remove custom agent', [['id', target]], 'remove')) return;
      removeCustomAgent(target);
      app.customAgents = loadCustomAgents().map(inspectCustomAgent);
      if (app.activeAgent === target) rememberActiveAgent('');
      notify('removed @' + target);
      return;
    }
    const id = (await ask('custom agent / id', 'lowercase handle, e.g. aider or opencode', {
      validate: v => /^[a-z][a-z0-9_-]{1,23}$/.test(v.toLowerCase()) ? '' : '2-24 lowercase letters, digits, - or _'
    })).toLowerCase();
    const name = await ask('custom agent / display name', 'e.g. opencode', { value: id });
    let manifest;
    if (choice === 'cli') {
      const command = await ask('custom agent / CLI binary', 'binary name or absolute path, e.g. opencode');
      const rawArgs = await ask('custom agent / print args', 'space-separated args with {{prompt}}', { value: '-p {{prompt}}' });
      const modelFlag = await ask('custom agent / model flag (optional)', 'e.g. --model or -m', { value: '--model', optional: true });
      const defaultModel = await ask('custom agent / default model (optional)', 'fastest model id', { optional: true });
      const actLabel = await ask('custom agent / menu action label (optional)', 'e.g. sweep open handoffs', { optional: true });
      const actPrompt = actLabel ? await ask('custom agent / menu action prompt', 'prompt to run when selected') : '';
      manifest = {
        id,
        name,
        type: 'cli',
        command,
        args: rawArgs.split(/\s+/).filter(Boolean),
        model_flag: modelFlag,
        default_model: defaultModel,
        menu_actions: actLabel && actPrompt ? [{ label: actLabel, prompt: actPrompt }] : []
      };
    } else {
      const url = await ask('custom agent / base URL', 'https://.../v1 or http://127.0.0.1:.../v1');
      const defaultModel = await ask('custom agent / model id', 'model name');
      manifest = { id, name, type: 'openai', url, default_model: defaultModel };
    }
    const saved = saveCustomAgent(manifest);
    app.customAgents = loadCustomAgents().map(inspectCustomAgent);
    open('agents', saved.manifest.id);
    notify('added custom agent @' + saved.manifest.id);
  }

  async function cronMenu(rest = '') {
    const trimmed = String(rest || '').trim();
    if (trimmed.startsWith('run ')) {
      const targetId = trimmed.slice(4).trim();
      const job = (app.routines || []).find(r => r.id === targetId || r.name.toLowerCase() === targetId.toLowerCase());
      if (!job) throw new Error('routine "' + targetId + '" not found. run /cron to view routines.');
      return runRoutineNow(job);
    }
    const list = app.routines || [];
    const runner = app.demo ? app.runnerStatus : (app.runnerStatus = checkLocalRunnerStatus(list));
    const choices = [
      opt('template', '+ add routine from template', 'handoff sweeper, balance watch, or digest'),
      opt('custom', '+ add custom cron routine', 'any 5-field cron schedule + agent + task'),
      ...list.map(r => opt(
        'job:' + r.id,
        r.name + (r.enabled ? '' : ' (paused)'),
        r.schedule + ' -> @' + r.agent + (r.last_run ? ' · ' + (r.last_status || 'last run') + ' ' + r.last_run.slice(0, 16) : ' · never confirmed')
      )),
      ...(list.length ? [opt('install', 'install enabled routines to local crontab', 'runs while this device is awake')] : [])
    ];
    const choice = await pick('routines / cron schedules', choices,
      `runner: ${runner.label}. ${runner.detail}` + (list.length
        ? `\n${list.length} encrypted routine(s) stored in circle slot routines/schedule.`
        : '\nsaved routines do not execute by themselves until a runner is connected.'));
    if (choice === 'template' || choice === 'custom') {
      if (app.demo) return previewOnly('routines');
      let name = '', schedule = '*/15 * * * *', task = '';
      if (choice === 'template') {
        const tpl = await pick('choose routine template', ROUTINE_TEMPLATES.map(t => opt(t, t.name, t.schedule)));
        name = tpl.name;
        schedule = await ask('cron schedule (5 fields)', 'min hour dom mon dow', { value: tpl.schedule, validate: v => { try { validateCronExpr(v); return ''; } catch (e) { return e.message; } } });
        task = await ask('routine task prompt', 'instruction sent to agent', { value: tpl.task, multiline: true });
      } else {
        name = await ask('routine name', 'e.g. handoff sweeper');
        schedule = await ask('cron schedule (5 fields)', 'e.g. */15 * * * * or 0 9 * * *', { value: '*/15 * * * *', validate: v => { try { validateCronExpr(v); return ''; } catch (e) { return e.message; } } });
        task = await ask('routine task prompt', 'what the agent should execute', { multiline: true });
      }
      const agent = await pick('routine / choose agent', agents(app));
      const rec = createRoutineRecord({ name, schedule, agent, task });
      if (!await confirm('save routine to circle', [['name', rec.name], ['schedule', rec.schedule], ['agent', '@' + rec.agent], ['task', rec.task]], 'save')) return;
      busy('saving routine to circle');
      const cur = await loadRoutines(client);
      const next = [...cur.routines, rec];
      await saveRoutines(client, next, cur.rev, owner);
      app.routines = next;
      await refresh(false, false);
      notify('saved routine ' + rec.name);
      return;
    }
    if (choice === 'install') {
      if (app.demo) return previewOnly('crontab install');
      const active = list.filter(r => r.enabled);
      const previewLines = active.map(r => formatCrontabLine(r, { cliPath: cloudCliPath }));
      const rows = [
        ['active routines', String(active.length)],
        ...previewLines.map((line, i) => ['crontab #' + (i + 1), line]),
        ['note', 'runs only while this machine is awake, use export guide for VPS / cloud routines']
      ];
      if (!await confirm('install local crontab', rows, 'install', '', { review: true })) return;
      const res = installLocalCrontab(list, { cliPath: cloudCliPath });
      app.runnerStatus = checkLocalRunnerStatus(list);
      notify('installed ' + res.installed + ' routine(s) to crontab');
      return;
    }
    if (String(choice).startsWith('job:')) {
      const id = choice.slice(4);
      const job = list.find(r => r.id === id);
      if (!job) return;
      const act = await pick(job.name, [
        ...(job.enabled ? [opt('run', 'run now in home chat', '@' + job.agent)] : []),
        opt('guide', 'VPS & cloud routine export guide', 'crontab + claude/codex/AGY cloud setup'),
        opt('toggle', job.enabled ? 'pause routine' : 'resume routine', job.schedule),
        opt('delete', 'delete routine', '', true)
      ], [job.id + '  ' + job.schedule + ' -> @' + job.agent, job.task, job.last_run && 'last ' + (job.last_status || 'run') + ' ' + job.last_run].filter(Boolean).join('\n'));
      if (act === 'run') return runRoutineNow(job);
      if (act === 'guide') {
        return info('routine export / ' + job.name, buildCloudRoutineGuide(job, {
          circleId: app.status?.circle_id || client?.circleId || '',
          network: app.network || 'devnet'
        }));
      }
      if (app.demo) return previewOnly('edit routine');
      if (act !== 'toggle' && act !== 'delete') return;
      if (act === 'delete' && !await confirm('delete routine', [['name', job.name], ['schedule', job.schedule]], 'delete')) return;
      busy('updating routines in circle');
      const cur = await loadRoutines(client);
      const fresh = cur.routines.find(r => r.id === id);
      if (!sameRoutine(job, fresh) || job.enabled !== fresh.enabled) {
        app.routines = cur.routines;
        return notify('routine changed. open /cron to review the latest schedule.', true);
      }
      const next = act === 'delete'
        ? cur.routines.filter(r => r.id !== id)
        : cur.routines.map(r => r.id === id ? { ...r, enabled: !r.enabled } : r);
      await saveRoutines(client, next, cur.rev, owner);
      app.routines = next;
      await refresh(false, false);
      notify(act === 'delete' ? 'deleted routine ' + job.name : (job.enabled ? 'paused ' : 'resumed ') + job.name);
    }
  }

  async function runRoutineNow(selected) {
    if (app.demo) return previewOnly('run routine');
    const { routines } = await loadRoutines(client);
    app.routines = routines;
    const job = routines.find(r => r.id === selected.id);
    if (!sameRoutine(job, selected)) return notify('routine changed. open /cron and review it before running.', true);
    if (!job.enabled) return notify(job.name + ' is paused. resume it in /cron before running.');
    return runAgent(job.agent, '[routine: ' + job.name + '] ' + job.task, null, { routine: job });
  }

  async function runComputePrompt(promptText) {
    if (app.demo) return previewOnly('octra private');
    if (!app.computeModel) {
      return info(
        'octra private onchain (coming soon)',
        'private onchain models are coming soon. use /model local to set up a model on this device. the devnet resource compute preview is under /model -> octra private onchain.'
      );
    }
    const paramsJson = buildModelPromptParams(promptText, app.computeModel.params_template || '');
    const spec = validateComputeSpec({ ...app.computeModel, params_json: paramsJson });
    const pm = client.primaryOctraWalletMeta();
    const proposal = { kind: 'compute', agent: owner, wallet: 'octra', chain: pm.chain, address: pm.address, prepared: spec };
    if (!await confirm('review compute quote', reviewFields(proposal), 'sign quote and run',
      'signs a metered resource compute quote (up to fee_cap) and verifies the validator quorum certificate.', { review: true })) {
      return;
    }
    rememberActiveAgent('onchain');
    open('home');
    feed('you / octra compute', promptText);
    busy('submitting resource compute intent');
    const res = await client.executeResourceCompute(spec, {
      onStatus: s => s?.detail && busy(s.detail)
    });
    const footer = `[verified quorum ${res.certificate.signer_count}/${res.certificate.selected_count} | quote used ${res.quote.used}/${res.quote.fee_cap}]`;
    feed('octra compute', (res.text || res.output_json) + '\n' + footer);
    notify('compute certificate verified');
  }

  async function computeForm(initialPrompt = '') {
    if (app.demo) return previewOnly('resource compute');
    if (initialPrompt && app.computeModel) return runComputePrompt(initialPrompt);
    const cur = app.computeModel;
    const circleId = await ask('compute / circle ID', 'oct...', { value: cur?.circle_id || '' });
    const methodName = await ask('compute / method name', 'method name', { value: cur?.method_name || 'infer' });
    const rawParams = await ask('compute / params JSON', 'JSON array or object', {
      value: initialPrompt ? JSON.stringify([initialPrompt]) : '[]'
    });
    JSON.parse(rawParams);
    const graphRoot = await ask('compute / graph_root', '64-char lowercase hex', { value: cur?.graph_root || '' });
    const modelRoot = await ask('compute / model_root', '64-char lowercase hex', { value: cur?.model_root || '' });
    const programRoot = await ask('compute / program_root', '64-char lowercase hex', { value: cur?.program_root || '' });
    const executorRoot = await ask('compute / executor_root', '64-char lowercase hex', { value: cur?.executor_root || '' });
    const unitPrice = await ask('compute / unit_price', 'decimal integer', { value: String(cur?.unit_price || DEFAULT_COMPUTE_LIMITS.unit_price) });
    const feeCap = await ask('compute / fee_cap', 'decimal integer', { value: String(cur?.fee_cap || DEFAULT_COMPUTE_LIMITS.fee_cap) });
    const validatorSetHash = await ask('compute / validator_set_hash', '64-char trusted validator set hash', { value: cur?.expected_validator_set_hash || '' });
    const spec = validateComputeSpec({
      circle_id: circleId, method_name: methodName, params_json: rawParams,
      graph_root: graphRoot, model_root: modelRoot, program_root: programRoot, executor_root: executorRoot,
      unit_price: unitPrice, fee_cap: feeCap, expected_validator_set_hash: validatorSetHash
    });
    const pm = client.primaryOctraWalletMeta();
    return wallet.review({ kind: 'compute', wallet: 'octra', chain: pm.chain, address: pm.address, prepared: spec });
  }
  async function runAgent(id, prompt = '', handoff = null, { approved = false, routine = null, draft = prompt } = {}) {
    let targetId = id;
    const label0 = agentName(targetId, app.customAgents);
    if (app.demo) return previewOnly(label0);
    const preserveDraft = !handoff && !routine ? draft : '';
    let gate;
    try {
      gate = await ensureDispatchAccess(targetId, { preserveDraft });
    } catch (err) {
      if (preserveDraft) ui.restoreInput?.(preserveDraft);
      throw err;
    }
    if (!gate) return;
    targetId = gate.agentId;
    const access = gate.access;
    const custom = (app.customAgents || []).find(a => a.id === targetId);
    const label = agentName(targetId, app.customAgents);
    const target = custom || app.agents.find(a => a.id === targetId);
    if (targetId === 'local') {
      if (!app.localModel) return localMenu();
    } else {
      if (!target) throw new Error('choose an agent in the agents tab');
      if (!target.authenticated) { open('agents', targetId); notify(agentState(target), true); return; }
    }
    if (app.runs.has(targetId)) throw new Error(label + ' is working. stop the prompt in the agents tab or wait for a reply.');
    if (!handoff && !await maybeWarnFileDerived(targetId)) return;
    const claim = Boolean(handoff && (handoff.status === 'open' || handoff.lease_expired));
    if (claim && !approved && !await confirm('run ' + label, [['handoff', '#' + handoff.hid + ' ' + handoff.title]], 'claim and run')) return;
    if (handoff) app.focusHandoff = handoff.hid;
    if (targetId === 'local') return runLocalPrompt(prompt || (handoff ? handoffWorkPrompt(handoff) : 'summarize workspace status.'), handoff, claim, routine);
    if (custom?.manifest?.type === 'openai') {
      return runCustomOpenAiPrompt(custom, prompt || (handoff ? handoffWorkPrompt(handoff) : 'summarize workspace status.'), handoff, claim, routine);
    }
    const grantSnapshot = access.grant ? { ...access.grant } : null;
    const args = {
      client,
      cloudCliPath,
      handoffId: handoff?.hid,
      claim,
      printMode: !!prompt,
      folderGrant: grantSnapshot,
      allowUnrestricted: app.unrestrictedAgents?.has(targetId)
    };
    if (prompt) {
      const launch = ui.launch || launchAgent;
      return startChatTurn(targetId, label, prompt, routine, turn => launch(targetId, { ...args, ...turn }), { handoff, grantSnapshot });
    }
    if (!await confirm('open ' + label, [['context', handoff ? 'handoff #' + handoff.hid : 'recent eligible chat']],
      'open session', 'this opens the agent CLI here. exit that session to return to octra.')) return;
    rememberActiveAgent(targetId);
    args.recentChat = handoff ? [] : app.feed.slice(-20);
    const res = await subprocess(() => launchAgent(targetId, args));
    if (res.code) notify(label + ' exited with code ' + res.code, true);
    await refresh(false, false);
  }

  async function agentMenu(a) {
    if (a.id === 'local') return localMenu();
    if (a.id === 'onchain') return computeModelMenu();
    if (a.custom) {
      const label = a.label || a.id;
      const curModel = shortModelName(a.id, getAgentModel(a.id, app));
      const customActs = (a.manifest?.menu_actions || []).map((ma, i) => opt('custom:' + i, ma.label, 'custom action'));
      const choice = await pick(label + ' (custom)', [
        app.runs.has(a.id) && opt('stop', 'stop current prompt', 'cancel process', true),
        !app.runs.has(a.id) && a.authenticated && opt('prompt', 'send one prompt', '@' + a.id),
        a.authenticated && opt('default', 'use for chat', 'remember for this circle'),
        opt('model', 'change model', curModel || 'default'),
        ...customActs,
        opt('manifest', 'view manifest', a.manifest?.type + ' / ' + (a.manifest?.command || a.manifest?.url || '')),
        opt('remove', 'remove custom agent', 'delete ~/.octra/agents/' + a.id + '.json', true)
      ], agentState(a));
      if (choice === 'stop') return stopPrompt(a.id);
      if (choice === 'prompt') { const prompt = await ask('ask ' + label, 'send a prompt with circle context'); return runAgent(a.id, prompt); }
      if (choice === 'default') { open('home'); return setDefault(a.id); }
      if (choice === 'model') return pickProviderModel(a.id);
      if (String(choice).startsWith('custom:')) {
        const ma = a.manifest.menu_actions[Number(choice.slice(7))];
        if (ma) return runAgent(a.id, ma.prompt);
      }
      if (choice === 'manifest') return info(label + ' / manifest', JSON.stringify(a.manifest, null, 2));
      if (choice === 'remove') {
        if (app.demo) return previewOnly('remove custom agent');
        if (!await confirm('remove ' + label, [['id', a.id]], 'remove')) return;
        removeCustomAgent(a.id);
        app.customAgents = loadCustomAgents().map(inspectCustomAgent);
        if (app.activeAgent === a.id) rememberActiveAgent('');
        notify('removed @' + a.id);
      }
      return;
    }
    if (a.checking) return notify('still checking this agent');
    const assigned = openWork(app).filter(h => !isLocalOnlyHandoff(h) && (h.to_agent === a.id || h.to_agent === 'any'));
    const label = agentName(a.id);
    const curModel = shortModelName(a.id, getAgentModel(a.id, app));
    const choice = await pick(label, [
      app.runs.has(a.id) && opt('stop', 'stop current prompt', 'cancel local process', true),
      !app.runs.has(a.id) && a.authenticated && opt('prompt', 'send one prompt', '@' + handle(a.id)),
      a.authenticated && opt('launch', 'open agent CLI', 'return to octra on exit'),
      a.authenticated && opt('default', 'use for chat', 'remember for this circle'),
      opt('model', 'change model', curModel || 'default'),
      assigned.length && a.authenticated && opt('work', 'run an open handoff', String(assigned.length)),
      opt('assign', 'create a handoff', 'assign to ' + label),
      a.installed && opt('connect', connected(a) ? 'reconnect' : 'connect', a.id === 'kimi' ? 'skill + CLI' : 'MCP'),
      !a.installed && opt('setup', 'how to connect'),
      a.wired && opt('disconnect', 'disconnect', 'remove integration', true)
    ], agentState(a));
    if (choice === 'stop') return stopPrompt(a.id);
    if (choice === 'prompt') { const prompt = await ask('ask ' + label, 'send a prompt with circle context'); return runAgent(a.id, prompt); }
    if (choice === 'default') { open('home'); return setDefault(a.id); }
    if (choice === 'model') return pickProviderModel(a.id);
    if (choice === 'launch') return runAgent(a.id);
    if (choice === 'assign') return handoffForm(a.id);
    if (choice === 'work') {
      const h = await pick('open work / ' + label, assigned.map(h => opt(h, h.title, '#' + h.hid)));
      return executeHandoffInChat(h, a.id);
    }
    if (choice === 'setup') return info('connect ' + label, 'install the ' + label + ' CLI, then run octra connect ' + handle(a.id) + '.');
    if (app.demo) return previewOnly(label);
    if (choice === 'connect') {
      const login = !a.authenticated;
      if (login && !await confirm('sign in to ' + label, [], 'sign in',
        'this opens the provider sign-in flow and connects octra tools on this device.')) return;
      busy(login ? 'opening sign-in' : 'connecting ' + label);
      const connect = () => connectAgent(a.id, { cloudCliPath, skipLogin: !login });
      const res = login ? await subprocess(connect) : await connect();
      if (!res.ok) throw new Error(res.error);
    } else {
      if (!await confirm('disconnect ' + label, [], 'disconnect', 'remove the octra integration on this machine?')) return;
      unwireAgentIntegration(a.id);
    }
    await refresh(false, true);
    const now = app.agents.find(x => x.id === a.id);
    if (now) notify(label + ' / ' + agentState(now));
  }

  async function lock() {
    app.folderGrant = null;
    app.unrestrictedAgents.clear();
    if (!app.demo) {
      await poll();
      if (app.session) await sessionCall('lock', { session_id: app.session.session_id, owner_token: ui.ownerToken });
      else if (/another workspace/i.test(app.errors.approvals || '')) throw new Error(app.errors.approvals);
    }
    quit();
  }
  async function upgradeCircle() {
    if (app.demo) return previewOnly('upgrade circle');
    busy('checking circle program version');
    const st = typeof client?.getStatus === 'function' ? await client.getStatus() : app.status;
    if (st) app.status = st;
    const meta = st?.meta || {};
    const isOwner = Boolean(client?.signer?.address && meta.owner === client.signer.address);
    if (!isOwner) throw new Error('only the circle owner can upgrade the circle program');
    const currentVersion = String(meta.version || '').trim();
    if (!currentVersion || !/^octracloud-wasm\/\d+\.\d+$/.test(currentVersion)) {
      return info('circle program / version unknown', 'could not determine the deployed circle program version. refresh or check circle status before upgrading.', [
        ['circle', client.circleId],
        ['version', currentVersion || 'unknown'],
        ['network', app.network || client.network]
      ]);
    }
    if (!isOutdatedCircleVersion(currentVersion)) {
      return info('circle program / up to date', 'your circle is already running ' + currentVersion + '.', [
        ['circle', client.circleId],
        ['version', currentVersion],
        ['network', app.network || client.network]
      ]);
    }
    const defaultWasm = fileURLToPath(new URL('../dist/agent-cloud.wasm', import.meta.url));
    const wasmPath = ui.wasmPath || defaultWasm;
    const isCustomWasm = path.resolve(wasmPath) !== path.resolve(defaultWasm);
    const wasmPayload = readWasmUpgradePayload(wasmPath);
    if (!wasmPayload.version) {
      throw new Error(`candidate WASM does not carry an octracloud-wasm version tag (${wasmPath})`);
    }
    const targetVersion = wasmPayload.version;
    let feeOu = String(wasmPayload.fallbackOu);
    try {
      if (typeof client.rpc?.resolveFee === 'function') {
        feeOu = await client.rpc.resolveFee('circle_program_update', wasmPayload.fallbackOu);
      }
    } catch {}
    busy('');
    const okConfirm = await confirm(
      'upgrade circle program',
      [
        ['circle', client.circleId],
        ['network', app.network || client.network],
        ['current version', currentVersion],
        ['target version', targetVersion],
        ...(isCustomWasm ? [['wasm file', wasmPath]] : []),
        ['wasm sha256', wasmPayload.sha256.slice(0, 16) + '...'],
        ['estimated fee', '~' + formatOctRaw(feeOu) + ' OCT']
      ],
      'upgrade program',
      'upgrades the circle WASM program in place. your circle ID, notes, handoffs, and wallets stay intact.',
      { review: true }
    );
    if (!okConfirm) return;
    busy('upgrading circle program to ' + targetVersion);
    const res = await client.upgradeProgram(wasmPayload);
    await refresh(false, false);
    let verifiedVersion = String(app.status?.meta?.version || '').trim();
    if (verifiedVersion !== targetVersion && typeof client?.getStatus === 'function') {
      try {
        const latest = await client.getStatus();
        if (latest) {
          app.status = latest;
          verifiedVersion = String(latest.meta?.version || '').trim();
        }
      } catch {}
    }
    if (verifiedVersion !== targetVersion) {
      feed('octra', `submitted circle upgrade to ${targetVersion}${res?.tx_hash ? ' · tx ' + res.tx_hash : ''} (pending confirmation)`);
      return info('circle program upgrade / pending verification', 'upgrade transaction was submitted, but refreshed circle metadata does not yet report ' + targetVersion + '. run /refresh in a moment to confirm.', [
        ['circle', client.circleId],
        ['reported version', verifiedVersion || currentVersion],
        ['target version', targetVersion],
        ['receipt', res?.tx_hash || ''],
        ['epoch', res?.epoch != null ? String(res.epoch) : '']
      ]);
    }
    feed('octra', `upgraded circle program to ${EXPECTED_WASM_VERSION}${res?.tx_hash ? ' · tx ' + res.tx_hash : ''}`);
    const legacyCount = app.wallets.filter(x => x.locked).length + app.secrets.filter(x => x.locked).length;
    const nextMsg = legacyCount
      ? `upgraded to ${EXPECTED_WASM_VERSION}. open wallets (tab 2) or secrets (tab 6) and press enter on any locked legacy record to migrate it (archived legacy entries remain available via octra secret get --legacy-recovery).`
      : `your circle is now running ${EXPECTED_WASM_VERSION}.`;
    return info('circle program upgraded', nextMsg, [
      ['circle', client.circleId],
      ['version', verifiedVersion],
      ['receipt', res?.tx_hash || ''],
      ['epoch', res?.epoch != null ? String(res.epoch) : '']
    ]);
  }

  async function settings() {
    const outdated = isOutdatedCircleVersion(app.status?.meta?.version);
    const item = await pick('workspace settings', [
      opt('recovery', 'recovery file (.octra.json)', 'export or verify read-only restore'),
      opt('upgrade', 'upgrade circle program', outdated ? (app.status.meta.version + ' -> ' + EXPECTED_WASM_VERSION) : 'check WASM version'),
      opt('members', 'circle members'), opt('withdraw', 'send from primary wallet', 'OCT'),
      opt('password', 'change workspace password'), opt('rotate', 'rotate workspace key', 'optionally revoke a member', true),
      opt('reset_devices', 'reset chat on all devices', 'writes circle reset marker (~0.001 OCT)'),
      opt('lock', 'lock session and quit', '', true)
    ], app.status?.circle_id);
    if (item === 'recovery') return recoveryMenu();
    if (item === 'upgrade') return upgradeCircle();
    if (item === 'reset_devices') return resetAllDevicesChat();
    if (app.demo) return previewOnly('settings');
    if (item === 'lock') return lock();
    if (item === 'members') {
      const { members } = await client.listAllMembers();
      return info('circle members', '', members.map(m => [m.allowed ? m.role || 'member' : 'revoked', m.addr]));
    }
    if (item === 'withdraw') return wallet.send(app.wallets.find(w => w.is_primary));
    if (item === 'password') {
      const pw = await ask('new workspace password', 'at least 12 characters', { mask: true, validate: s => s.length < 12 ? 'use at least 12 characters' : '' });
      if (pw !== await ask('repeat password', 'input is hidden', { mask: true })) throw new Error('passwords do not match');
      busy('updating workspace password');
      const res = await client.changePassword(pw);
      if (res?.vault_v2) updateWorkspaceVault(client.circleId, res.vault_v2);
      notify('workspace password changed · refresh your recovery file with /recovery');
    } else {
      const address = await ask('rotate workspace key', 'optional address to revoke', { optional: true });
      if (!await confirm('rotate workspace key', [['revoke', address || 'no one']], 'rotate key')) return;
      busy('rotating workspace key');
      const res = await client.rotateKeyEpoch({ revokeAddr: address });
      let syncWarning = '';
      if (app.session && ui.ownerToken) {
        const nextKey = client.keysByEpoch?.get?.(res.key_epoch);
        try {
          await sessionCall('sync_keys', {
            session_id: app.session.session_id,
            owner_token: ui.ownerToken,
            ...(nextKey ? { epoch: res.key_epoch, enc_key_b64: Buffer.from(nextKey).toString('base64') } : {})
          });
        } catch (syncErr) {
          syncWarning = 'local session sync failed (' + (syncErr?.message || syncErr) + '). run octra lock and reopen';
        }
      }
      await refresh(false, false);
      if (syncWarning) {
        const detail = ['workspace key rotated to epoch ' + res.key_epoch, syncWarning, ...(res.warning ? [res.warning] : [])].join('\n');
        feed('error', detail);
        notify('session sync failed: run octra lock and reopen · epoch ' + res.key_epoch, true);
      } else {
        notify('workspace key rotated to epoch ' + res.key_epoch + (res.warning ? ' · ' + res.warning : ''));
      }
    }
  }

  async function newItem(tab) {
    if (tab === 'wallets') return wallet.addWallet();
    if (tab === 'agents') return addCustomAgent();
    if (tab === 'secrets') return wallet.saveSecret();
    if (tab === 'memory') return noteForm();
    if (tab === 'handoffs') return handoffForm();
  }
  async function activate() {
    const o = current(app);
    if (!o) return notify('this item is unavailable', true);
    if (o.locked) {
      if (['wallets', 'secrets'].includes(app.tab)) return wallet.legacyRecordMenu(o, upgradeCircle);
      return notify('this item is unavailable', true);
    }
    if (app.tab === 'agents') return agentMenu(o);
    if (app.tab === 'wallets') return wallet.walletMenu(o);
    if (app.tab === 'secrets') return wallet.secretMenu(o);
    if (app.tab === 'approvals') return wallet.review(o);
    if (app.tab === 'memory') return noteMenu(o);
    if (app.tab === 'handoffs') {
      if (!['open', 'claimed', 'done'].includes(o.status) && !o.ctx_slots?.length) return info(o.title, o.result?.summary || o.summary || o.status);
      return handoffMenu(o);
    }
  }

  async function slash(line) {
    const [, raw, rest = ''] = line.match(/^\/(\S+)(?:\s+([\s\S]*))?$/) || [];
    const cmd = raw?.toLowerCase();
    const aliases = { vault: 'wallets', wallet: 'wallets', handoff: 'handoffs', ctx: 'memory' };
    const tab = aliases[cmd] || cmd;
    if (sections.includes(tab) && !rest) return open(tab);
    if (tab === 'wallets' && ['new', 'watch', 'import'].includes(rest)) return wallet.addWallet(rest);
    if (rest === 'new' && ['memory', 'handoffs', 'secrets'].includes(tab)) return newItem(tab);
    if (cmd === 'secret' && rest === 'env') return wallet.saveSecret(null, false, 'env');
    if (cmd === 'agent') {
      const customMatch = rest ? (app.customAgents || []).find(a => a.id === rest.toLowerCase()) : null;
      const id = rest
        ? (rest.toLowerCase() === 'onchain' ? 'onchain' : customMatch ? customMatch.id : resolveAgentId(rest))
        : await pick('active agent', [
            opt('local', 'local model', app.localModel ? (app.localModel.label || app.localModel.model) : 'configure with /model local'),
            ...app.agents.map(a => opt(a.id, agentName(a.id), agentState(a))),
            ...(app.customAgents || []).map(a => opt(a.id, a.label || a.id, agentState(a))),
            opt('onchain', 'octra private onchain', app.computeModel ? 'coming soon (preview set)' : 'coming soon')
          ]);
      if (id === 'local' && !app.localModel) return localMenu();
      if (id === 'onchain' && !app.computeModel) return computeModelMenu();
      return setDefault(id);
    }
    if (cmd === 'local') return rest ? runLocalPrompt(rest) : localMenu();
    if (['encrypt', 'decrypt', 'stealth', 'claim'].includes(cmd)) return wallet.privacyAction(cmd, rest);
    if (cmd === 'dir') return dirMenu(rest);
    if (cmd === 'decision') return logDecision(rest);
    if (cmd === 'records') return records.menu(rest);
    if (cmd === 'checkout') return records.checkout();
    if (cmd === 'capacity') return records.capacity();
    if (tab === 'handoffs' && rest === 'import') return records.importFile();
    if (cmd === 'activity' || cmd === 'dashboard') return records.browse(cmd, rest);
    if (cmd === 'deep-reflect') return records.browse('history', rest);
    if (['reflect', 'ask', 'quest', 'todo'].includes(cmd)) return records.entry(cmd === 'ask' ? 'question' : cmd, rest);
    if (cmd === 'make') return makeHandoffFromReply();
    if (cmd === 'resume') return resumeWorkMenu();
    if (cmd === 'recovery') return recoveryMenu();
    if (cmd === 'upgrade') return upgradeCircle();
    if (cmd === 'reset-devices') return resetAllDevicesChat();
    if (cmd === 'cron') return cronMenu(rest);
    if (['receive', 'fund', 'history', 'txs'].includes(cmd)) {
      const w = rest ? findWallet(app.wallets, normalizeSlotName(rest)) : null;
      if (rest && !w) throw new Error('wallet "' + rest + '" not found');
      return cmd === 'history' || cmd === 'txs' ? wallet.showHistory(w) : wallet.receive(w);
    }
    if (cmd === 'send') return wallet.send(null, false, guidedSend(rest));
    if (cmd === 'sign') {
      if (app.demo) return previewOnly('sign message');
      const m = rest.match(/^(?:(?:with|using)\s+)?([a-zA-Z0-9_./-]+)\s*:\s*([\s\S]+)$/);
      const w = m ? findWallet(app.wallets, normalizeSlotName(m[1])) : app.wallets.find(x => x.is_primary);
      if (!w || w.has_signer === false) throw new Error('choose a signing wallet from /wallets');
      const message = m ? m[2].trim() : (rest.trim() || await ask('sign with ' + w.name, 'message', { exact: true, multiline: true }));
      return wallet.review({ kind: 'sign', wallet: w.name, message, chain: w.chain, address: w.address });
    }
    if (cmd === 'approve' || cmd === 'reject') {
      const m = rest.match(/^#?(\d+)(?:\s+([\s\S]+))?$/);
      if (!m) { open('approvals'); return; }
      const p = app.approvals.find(x => x.id === Number(m[1]));
      if (!p) throw new Error('request #' + m[1] + ' not found. open approvals (tab 7) to see the queue.');
      open('approvals', p.id);
      return wallet.review(p, cmd === 'reject' ? 'reject' : 'review', m[2]?.trim() || 'rejected by owner');
    }
    if (cmd === 'chat' && /^sync(?:\s|$)/i.test(rest)) return chatSyncMenu(rest.replace(/^sync\s*/i, ''));
    if (cmd === 'model') return modelMenu(rest);
    if (cmd === 'compute') return computeForm(rest);
    if (cmd === 'copy') {
      const mode = rest.trim().toLowerCase();
      const copyFn = ui.copyText || copyTextToClipboard;
      if (!app.feed.length) return notify('no chat messages to copy', true);
      if (mode === 'all') {
        const transcript = app.feed.map(m => `${m.kind}: ${clean(m.text, true)}`).join('\n\n');
        const res = copyFn(transcript);
        if (!res.ok) return notify(res.error || 'could not copy chat', true);
        return notify(`copied ${app.feed.length} chat messages to clipboard`);
      }
      const reply = [...app.feed].reverse().find(m => {
        const k = String(m?.kind || '').trim().toLowerCase();
        return m && m.text && !k.startsWith('you') && k !== 'error' && k !== 'octra';
      });
      const text = clean(reply?.text || '', true).trim();
      if (!text) return notify('no reply to copy (use /copy all for full chat)', true);
      const res = copyFn(text);
      if (!res.ok) return notify(res.error || 'could not copy reply', true);
      return notify('copied last reply to clipboard');
    }
    if (cmd === 'docs') return docsMenu(rest);
    if (cmd === 'playbook') {
      const existing = app.memory.find(n => n.slot === AGENTS_PLAYBOOK_SLOT);
      const cfg = loadLocalConfig();
      const targetCircle = app.status?.circle_id || client?.circleId || '';
      const sameCfg = Boolean(targetCircle && cfg.circle_id === targetCircle);
      const body = buildAgentsPlaybook({
        cloudName: app.workspace || app.status?.info?.name || 'octra workspace',
        networkId: app.network || cfg.network || 'devnet',
        rpcUrl: client?.rpcUrl || cfg.rpc_url || '',
        circleId: targetCircle,
        handle: owner,
        owner: app.status?.address || client?.signer?.address || '',
        privacyClass: client?.privacyClass || (sameCfg ? cfg.privacy_class || '' : '')
      });
      const choice = await pick('agents.md playbook', [
        existing && opt('open', 'open stored agents.md', 'rev ' + existing.rev),
        opt('preview', 'preview default playbook', 'short request -> act -> done stack playbook'),
        opt('sync', existing ? 'update agents.md onchain' : 'install agents.md into circle', 'pinned for all agents')
      ], existing ? 'pinned in memory and shared with all connected agents.' : 'not yet stored in this circle (agents receive built-in defaults until synced).');
      if (choice === 'open') return open('memory', AGENTS_PLAYBOOK_SLOT);
      if (choice === 'preview') return info('agents.md', body);
      if (app.demo) return previewOnly('sync agents.md');
      if (!await confirm(existing ? 'update agents.md' : 'install agents.md', [['slot', AGENTS_PLAYBOOK_SLOT], ['pinned', 'yes']], 'save')) return;
      return writeNote({
        ...existing,
        slot: AGENTS_PLAYBOOK_SLOT,
        title: 'agents.md workspace playbook',
        tags: ['agents', 'playbook', 'pinned'],
        pinned: true,
        body
      }, existing);
    }
    if (cmd === 'onchain' || (app.customAgents || []).some(a => a.id === cmd)) {
      throw new Error('use @' + cmd + ' to talk to an agent (/ is for octra commands only)');
    }
    const agentSlash = resolveAgentId(cmd, false);
    if (AGENT_IDS.includes(agentSlash)) {
      throw new Error('use @' + handle(agentSlash) + ' to talk to ' + agentName(agentSlash) + ' (/ is for octra commands only)');
    }
    if (rest) throw new Error('unexpected arguments. open /help or choose a command with /');
    if (cmd === 'balances') return wallet.checkBalances();
    if (cmd === 'chat') return ui.previewChat?.();
    if (cmd === 'secret') return wallet.saveSecret();
    if (cmd === 'settings') return settings();
    if (cmd === 'refresh') return refresh(true);
    if (cmd === 'clear') return clearChat({ quick: false });
    if (cmd === 'new') return clearChat({ quick: true });
    if (cmd === 'help') return info('octra cli / guide', 'use @ for agents and / for octra commands.', guidance);
    if (cmd === 'lock') return lock();
    if (cmd === 'exit' || cmd === 'quit' || cmd === 'q') return quit();
    throw new Error('unknown command. type / to browse commands');
  }
  async function docsMenu(argStr = '') {
    const raw = String(argStr || '').trim();
    const parts = raw ? raw.split(/\s+/) : [];
    const sub = (parts[0] || '').toLowerCase();
    const tail = parts.slice(1).join(' ').trim();
    const netId = app.network || 'mainnet';
    const rpcUrl = client?.rpcUrl || '';
    const showPage = (pageRef) => {
      const res = queryDocsCache({ action: 'get', page: pageRef, networkId: netId });
      const meta = [
        ['source', res.source + (res.circle_id ? ' (' + res.circle_id + ')' : '')],
        ['route', res.route],
        res.commit ? ['commit', res.commit.slice(0, 12)] : null,
        ['url', res.url]
      ].filter(Boolean);
      return info('octra docs / ' + res.title, res.body, meta);
    };
    const runSync = async (force = true) => {
      busy('syncing octra docs diff');
      const res = await syncOctraDocs({ rpcUrl, force, minIntervalMs: 0 });
      busy('');
      if (!res.ok) {
        notify('docs sync failed: ' + (res.error || 'offline'), true);
        return;
      }
      const msg = res.fetched || res.removed
        ? `docs synced via ${res.source}: ${res.fetched} updated, ${res.unchanged} unchanged` + (res.removed ? `, ${res.removed} removed` : '')
        : `docs up to date via ${res.source} (${res.total_pages} pages, 0 diffs)`;
      notify(msg);
      return info('octra docs / sync', msg, [
        ['source', res.source + (res.circle_id ? ' (' + res.circle_id + ')' : '')],
        ['commit', res.commit || '(none)'],
        ['pages', String(res.total_pages)],
        ['fetched', String(res.fetched)],
        ['unchanged', String(res.unchanged)],
        ['removed', String(res.removed)]
      ]);
    };
    if (sub === 'sync' || sub === 'refresh') return runSync(true);
    if (sub === 'status') {
      const st = getDocsCacheStatus();
      return info('octra docs / status', st.synced ? 'local diff cache is active and readable by all agents via cloud_docs.' : 'using bundled baseline. run /docs sync to pull live diff updates.', [
        ['status', st.synced ? 'synced' : 'bundled baseline'],
        ['source', st.source + (st.circle_id ? ' (' + st.circle_id + ')' : '')],
        ['docs circle', st.configured_docs_circle || '(not set, using docs.octra.org)'],
        ['pages', String(st.total_pages)],
        ['commit', st.commit || '(none)'],
        ['synced at', st.synced_at || '(never)']
      ]);
    }
    if (sub === 'search' || sub === 'find') {
      const q = tail || await ask('search octra docs', 'for example bridging wOCT or stealth claim');
      const res = queryDocsCache({ action: 'search', query: q, limit: 8, networkId: netId });
      if (!res.matches?.length) return info('octra docs / search', 'no matching doc pages found for "' + q + '".');
      const chosen = await pick('octra docs / ' + q, res.matches.map(m => opt(m.slug, m.title, m.route)), `${res.matches.length} matches (${res.source}).`);
      return showPage(chosen);
    }
    if (sub === 'get' || sub === 'read') {
      const ref = tail || await ask('open doc page', 'route, slug, or title (for example bridging)');
      return showPage(ref);
    }
    if (sub === 'ls' || sub === 'list') {
      const list = listCachedDocs({ networkId: netId });
      const chosen = await pick('octra docs / pages', list.pages.map(p => opt(p.slug, p.title, p.route)), `${list.pages.length} pages (${list.source}).`);
      return showPage(chosen);
    }
    if (sub === 'circle') {
      const target = tail || await ask('official docs circle ID', 'oct... (or "clear" to use docs.octra.org)');
      const cfg = loadLocalConfig();
      if (target.toLowerCase() === 'clear' || target.toLowerCase() === 'none') {
        delete cfg.docs_circle_id;
        saveLocalConfig(cfg);
        notify('cleared docs circle, using docs.octra.org');
        return;
      }
      if (!CIRCLE_RE.test(target)) throw new Error('enter a valid 47-character oct... circle ID or "clear"');
      cfg.docs_circle_id = target;
      saveLocalConfig(cfg);
      notify('saved docs circle ' + target);
      return;
    }
    const st = getDocsCacheStatus();
    const action = await pick('octra docs', [
      opt('sync', 'sync docs diff now', st.synced ? `${st.total_pages} pages · ${st.source}` : 'pull live docs.octra.org / docs circle'),
      opt('search', 'search docs', 'keyword search across cached pages'),
      opt('browse', 'browse pages', st.synced ? `${st.total_pages} cached pages` : 'bundled sections'),
      opt('ref', 'quick protocol & bridge reference', 'always in agent context'),
      opt('circle', 'set docs circle ID', st.configured_docs_circle || 'optional onchain docs circle')
    ], st.synced ? `cached via ${st.source}${st.commit ? ' (' + st.commit.slice(0, 8) + ')' : ''}. agents query this cache via cloud_docs.` : 'bundled baseline active. sync once to cache all live docs.octra.org pages.');
    if (action === 'sync') return runSync(true);
    if (action === 'search') return docsMenu('search');
    if (action === 'browse') return docsMenu('ls');
    if (action === 'circle') return docsMenu('circle');
    return info('octra protocol & docs reference', buildOctraDocsReference({ networkId: netId, rpcUrl, cacheStatus: st }));
  }
  async function submit(line) {
    if (line.startsWith('/')) return slash(line);
    if (line.startsWith('@')) {
      const [, name, prompt = ''] = line.match(/^@(\S+)(?:\s+([\s\S]+))?$/) || [];
      const low = (name || '').toLowerCase();
      if (low === 'onchain') {
        if (!prompt) return app.computeModel ? setDefault('onchain') : computeModelMenu();
        return runComputePrompt(prompt);
      }
      if (low === 'local' || low === 'private' || low === 'ollama') {
        if (!prompt) return app.localModel ? setDefault('local') : localMenu();
        return runLocalPrompt(prompt);
      }
      const custom = (app.customAgents || []).find(a => a.id === low);
      if (custom) {
        if (!prompt) {
          if (!custom.authenticated) { open('agents', custom.id); notify(agentState(custom), true); return; }
          setDefault(custom.id);
          return open('home');
        }
        return runAgent(custom.id, prompt, null, { draft: line });
      }
      const id = resolveAgentId(name);
      if (!prompt) {
        const target = app.agents.find(a => a.id === id);
        if (!target?.authenticated) { open('agents', id); notify(target ? agentState(target) : 'choose an agent in the agents tab', true); return; }
        setDefault(id);
        return open('home');
      }
      return runAgent(id, prompt, null, { draft: line });
    }
    if (/\b(secret|password|private[ _-]?key|seed phrase|api[ _-]?key)\b/i.test(line)) {
      throw new Error('use /secret for private values. nothing was sent.');
    }
    if (app.activeAgent === 'local') return runLocalPrompt(line);
    if (app.activeAgent === 'onchain') return runComputePrompt(line);
    if (!app.activeAgent) {
      if (app.localModel) return runLocalPrompt(line);
      if (app.computeModel) return runComputePrompt(line);
      open('agents');
      return notify('choose an agent in the agents tab or set up a model with /model local', true);
    }
    return runAgent(app.activeAgent, line);
  }
  return { ...data, activate, cycleAgent, homeChatAction, newItem, setDefault, submit };
}
