import { errorMessage, ProtocolError } from './errors.js';
import { loadGraduationJournal } from './local-graduate-journal.js';
import { portalInput, portalSelect } from './portal.js';
import { clearWorkspaceConfig, loadLocalConfig, pingSession, saveWorkspaceConfig } from './session.js';
import { option } from './ui-helpers.js';
import {
  deleteLocalStoreSafely,
  deleteWorkspaceEntry,
  listWorkspaces,
  releaseRegistrySlot,
  workspacePointerFromEntry
} from './workspace-registry.js';
export function buildDeleteLocalPrompt(entry, pausedGrad, gradErr = '') {
  const fields = [
    ['workspace', entry.workspace_name],
    ['mode', entry.workspace_mode],
    ['network', entry.network],
    ['id', entry.workspace_id]
  ];
  if (!pausedGrad && !gradErr) {
    return {
      hasPaused: false,
      subtitle: 'deleting the local store permanently removes its encrypted keys and primary wallet on this device',
      fields
    };
  }
  const status = gradErr
    ? 'unreadable backup record (' + gradErr + ')'
    : pausedGrad.cutover_committed
      ? 'completed backup record on disk'
      : 'paused (' + (pausedGrad.stage || 'incomplete') + ')';
  const extra = [
    ['backup status', status],
    ['wallet', entry.owner || 'unknown'],
    ['deployed circle', pausedGrad?.circle_id || 'not deployed yet']
  ];
  const subtitle =
    'warning: a paused circle backup exists for this workspace. deleting removes the local store and primary wallet on this device, while any deployed circle stays onchain.';
  return { hasPaused: true, subtitle, fields: [...fields, ...extra] };
}
function orderedWorkspaces() {
  const [all, cfg] = [listWorkspaces().filter(w => !w.migrated_circle_id), loadLocalConfig()];
  const activeId = cfg.workspace_mode === 'local' ? cfg.workspace_id : cfg.circle_id || cfg.workspace_id || '';
  const sorted = [...all].sort((a, b) => {
    if (a.workspace_id === activeId) return -1;
    if (b.workspace_id === activeId) return 1;
    return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
  });
  return { ordered: sorted, activeId };
}
export function workspaceLauncherChoices(ordered, activeId) {
  const wsOpts = ordered.map(w => {
    const tag = w.workspace_mode === 'local' ? 'local only, ' + w.network : 'encrypted circle, ' + w.network;
    const label = w.workspace_name + (w.workspace_id === activeId ? ' (active)' : '');
    return option('open:' + w.workspace_id, label, tag);
  });
  return [
    ...wsOpts,
    option('new_local', '+ create local workspace', 'free, instant, encrypted on this device'),
    option('new_circle', '+ create encrypted circle', 'encrypted cloud backup, multi-device, teams'),
    option('join', '+ restore or join workspace', 'encrypted backup file or circle password'),
    option('delete', 'delete a workspace', 'remove from list or delete local store', true),
    option('demo', 'explore offline', 'sample workspace, nothing saved'),
    option('exit', 'exit')
  ];
}
async function deleteWorkspaceFlow({ version, ordered, activeId }) {
  const pickList = [
    ...ordered.map(w =>
      option(w.workspace_id, w.workspace_name, w.workspace_mode === 'local' ? 'local only, ' + w.network : 'circle, ' + w.network)
    ),
    option('back', 'back to workspaces')
  ];
  const targetId = await portalSelect({
    version,
    title: 'delete a workspace',
    subtitle: 'choose a workspace to remove from this device',
    choices: pickList,
    escapeValue: 'back'
  });
  if (!targetId || targetId === 'back') return;
  const entry = ordered.find(w => w.workspace_id === targetId);
  if (!entry) return;
  let live = null;
  try {
    live = await pingSession();
  } catch (err) {
    if (err instanceof ProtocolError) live = { workspace_id: entry.workspace_id };
    else throw err;
  }
  if (live && (live.workspace_id || live.circle_id) === entry.workspace_id) {
    await portalSelect({
      version,
      title: 'workspace is currently unlocked',
      subtitle: 'run "octra lock" first, or open it and lock from 8 settings',
      fields: [['workspace', entry.workspace_name]],
      choices: [option('back', 'back to workspaces')],
      escapeValue: 'back'
    });
    return;
  }
  const fields = [
    ['workspace', entry.workspace_name],
    ['mode', entry.workspace_mode],
    ['network', entry.network],
    ['id', entry.workspace_id]
  ];
  if (entry.workspace_mode === 'local') {
    let [pausedGrad, gradErr] = [null, ''];
    try {
      pausedGrad = loadGraduationJournal(entry.workspace_id);
    } catch (err) {
      gradErr = errorMessage(err);
    }
    const prompt = buildDeleteLocalPrompt(entry, pausedGrad, gradErr);
    const mode = await portalSelect({
      version,
      title: 'delete local workspace',
      subtitle: prompt.subtitle,
      fields: prompt.fields,
      choices: [
        option('delete_store', 'delete local store and remove from list', 'permanent, requires typing workspace name', true),
        option('remove_only', 'remove from list only', 'keeps encrypted store file on disk'),
        option('back', 'cancel')
      ],
      escapeValue: 'back'
    });
    if (!mode || mode === 'back') return;
    if (mode === 'delete_store') {
      const typed = await portalInput({
        version,
        title: 'confirm permanent deletion',
        subtitle: `type "${entry.workspace_name}" to permanently delete its local store`,
        label: 'workspace name',
        fields: prompt.fields,
        backToMenu: true,
        validate: v => (v === entry.workspace_name ? '' : `type "${entry.workspace_name}" exactly or press esc to cancel`)
      });
      if (typed !== entry.workspace_name) return;
      await deleteLocalStoreSafely({ workspaceId: entry.workspace_id, confirmed: true, allowPausedGraduation: prompt.hasPaused });
      releaseRegistrySlot(entry.workspace_id);
    }
  } else {
    const ok = await portalSelect({
      version,
      title: 'remove circle from this device?',
      subtitle: 'your onchain circle and encrypted records remain untouched on octra',
      fields,
      choices: [option('remove', 'remove from list', '', true), option('back', 'cancel')],
      escapeValue: 'back'
    });
    if (ok !== 'remove') return;
  }
  deleteWorkspaceEntry(entry.workspace_id);
  if (entry.workspace_id === activeId) {
    const remaining = listWorkspaces().filter(w => !w.migrated_circle_id);
    if (remaining.length) saveWorkspaceConfig(workspacePointerFromEntry(remaining[0]));
    else clearWorkspaceConfig();
  }
}
export async function runWorkspaceLauncher({ version = '' } = {}) {
  for (;;) {
    const { ordered, activeId } = orderedWorkspaces();
    if (!ordered.length) return { action: 'setup' };
    const subtitle = 'select a workspace, create a new one, or remove an old one';
    const choice = await portalSelect({
      version,
      title: 'octra workspaces',
      subtitle,
      choices: workspaceLauncherChoices(ordered, activeId),
      escapeValue: 'exit'
    });
    if (!choice || choice === 'exit') return { action: 'exit' };
    if (choice === 'demo') return { action: 'demo' };
    if (choice === 'new_local') return { action: 'wizard', mode: 'local' };
    if (choice === 'new_circle') return { action: 'wizard', mode: 'circle' };
    if (choice === 'join') return { action: 'wizard', mode: 'join' };
    if (choice === 'delete') {
      try {
        await deleteWorkspaceFlow({ version, ordered, activeId });
      } catch (err) {
        if (err?.code === 'ERR_CANCELLED') continue;
        await portalSelect({
          version,
          title: 'could not delete workspace',
          body: [errorMessage(err)],
          choices: [option('back', 'back to workspaces')],
          escapeValue: 'back'
        });
      }
      continue;
    }
    if (choice.startsWith('open:')) {
      const entry = ordered.find(w => w.workspace_id === choice.slice(5));
      if (entry) return { action: 'open', entry };
    }
  }
}
