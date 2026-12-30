import { saveEntry, searchRecords, shareNote } from './work-journal.mjs';
import { checkoutFiles } from './checkout-files.mjs';
import { gitHead, gitSegment, saveGitSegment } from './git-store.mjs';
import { circleCapacity } from './circle-storage.mjs';
import { formatOctRaw } from './networks.mjs';
import { importHandoffMarkdown, readHandoffMarkdown } from './records.mjs';

export async function workspaceOperation(client, req, onProgress = null) {
  let confirmed = 0;
  const receipt = (stage, part = 1, total = 1) => {
    try { onProgress?.({ confirmed: ++confirmed, stage, part, total }); } catch {}
  };
  switch (req.action) {
    case 'checkout-files':
      if (req.address) await gitHead(client, req.address);
      return checkoutFiles(client);
    case 'checkout-share':
      await gitHead(client, req.options.address);
      return shareNote(client, req.options, receipt);
    case 'records-write':
      return saveEntry(client, req.options, receipt);
    case 'records-find':
      return searchRecords(client, req.options);
    case 'git-head':
      return gitHead(client, req.address);
    case 'git-get':
      return gitSegment(client, req.address, req.hash);
    case 'git-estimate': {
      const count = req.max_writes;
      if (!Number.isSafeInteger(count) || count < 2 || count > 128) throw new Error('invalid git save size');
      const meta = await client.rpc.cachedMeta(client.circleId, client.signer);
      if (!meta?.initialized || meta.archived || meta.next_circle) throw new Error('fee estimate unavailable');
      const entries = Number(meta.kv_entries), bytes = Number(meta.kv_bytes);
      if (!Number.isSafeInteger(entries) || !Number.isSafeInteger(bytes)) throw new Error('missing circle usage');
      const budget = { kv_entries: entries + 2 * count, kv_bytes: bytes + 45056 * count };
      const rate = await client.rpc.resolveFee('circle_call', 10000, {
        method: 'put_blob', meta: budget, payloadBytes: 45056
      });
      if (!/^\d+$/.test(rate) || BigInt(rate) <= 0n) throw new Error('fee estimate unavailable');
      return { estimated_oct: formatOctRaw(BigInt(rate) * BigInt(count)) };
    }
    case 'git-put':
      return saveGitSegment(client, req.options, receipt);
    case 'handoff-import':
      return importHandoffMarkdown(client, req.source, req.options, receipt);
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
