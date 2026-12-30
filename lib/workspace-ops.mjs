import { saveEntry, searchRecords, shareNote } from './work-journal.mjs';
import { checkoutFiles } from './checkout-files.mjs';
import { gitHead, gitSegment, saveGitSegment } from './git-store.mjs';
import { circleCapacity } from './circle-storage.mjs';
import { importHandoffMarkdown, readHandoffMarkdown } from './records.mjs';

export async function workspaceOperation(client, req) {
  switch (req.action) {
    case 'checkout-files':
      if (req.address) await gitHead(client, req.address);
      return checkoutFiles(client);
    case 'checkout-share':
      await gitHead(client, req.options.address);
      return shareNote(client, req.options);
    case 'records-write':
      return saveEntry(client, req.options);
    case 'records-find':
      return searchRecords(client, req.options);
    case 'git-head':
      return gitHead(client, req.address);
    case 'git-get':
      return gitSegment(client, req.address, req.hash);
    case 'git-put':
      return saveGitSegment(client, req.options);
    case 'handoff-import':
      return importHandoffMarkdown(client, req.source, req.options);
    case 'handoff-export':
      return readHandoffMarkdown(client, req.id, req.options);
    case 'capacity': {
      const state = await circleCapacity(client);
      const history = [];
      for await (const part of client.workspaceHistory()) {
        history.push({ index: part.index, circle: part.circle, bytes: part.bytes, archived: part.archived });
      }
      return { ...state, root: history.at(-1).circle, history };
    }
    default:
      throw new Error('unknown workspace operation');
  }
}
