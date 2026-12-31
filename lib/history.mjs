import { explorerAddressUrl, explorerTxUrl } from './networks.mjs';
import { chainName } from './workspace.mjs';

export function transferLabel(tx) {
  const method = tx.op && tx.op !== 'standard' ? tx.op : tx.method;
  if (tx.amount == null || tx.amount === '') return method || '';
  if (String(tx.amount) === '0' && method) return method;
  return [tx.amount, tx.unit].filter(v => v != null && v !== '').join(' ');
}

function timestamp(seconds) {
  if (seconds == null) return '';
  const date = new Date(Number(seconds) * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '';
}

export function walletTransactions(wallet, history, app) {
  const indexed = history?.transactions || [];
  if (!app) return indexed;
  const key = hash => /^0x/i.test(hash) ? hash.toLowerCase() : hash;
  const seen = new Set(indexed.map(tx => key(tx.hash || '')));
  const recent = [];
  for (const p of [...(app.submitted || []), ...(app.approvals || [])]) {
    if (p.wallet !== wallet.name || p.chain !== wallet.chain || p.address !== wallet.address) continue;
    if (p.kind !== 'tx' || !['submitted', 'executed'].includes(p.status) || !p.result?.tx_hash) continue;
    const hash = String(p.result.tx_hash);
    if (seen.has(key(hash))) continue;
    seen.add(key(hash));
    const { amount, unit, method, to } = p.prepared || {};
    recent.push({ hash, amount, unit, method, to, direction: 'out', status: 'submitted', explorer_url: explorerTxUrl(wallet.chain, hash) });
  }
  return [...recent, ...indexed];
}

export function historyDetails(wallet, history, app) {
  const list = walletTransactions(wallet, history, app);
  const rows = [
    ['wallet', wallet.name], ['network', chainName(wallet.chain)], ['address', wallet.address],
    ['explorer', history.explorer_url || explorerAddressUrl(wallet.chain, wallet.address)]
  ];
  if (history.nonce != null) rows.push(['outbound txs', String(history.nonce)]);
  if (history.note) rows.push(['coverage', history.note]);
  for (const [index, tx] of list.entries()) {
    const location = tx.epoch != null ? 'epoch ' + tx.epoch : tx.block != null ? 'block ' + tx.block : tx.slot != null ? 'slot ' + tx.slot : '';
    const summary = [tx.direction || 'tx', transferLabel(tx), tx.status, location, timestamp(tx.timestamp)].filter(Boolean).join(' / ');
    const other = tx.direction === 'out' && tx.to ? 'to ' + tx.to : tx.direction === 'in' && tx.from ? 'from ' + tx.from : '';
    rows.push(['#' + (index + 1), [summary, other, tx.hash, tx.explorer_url].filter(Boolean).join('\n')]);
  }
  if (!list.length && !history.note) rows.push(['activity', 'no transactions yet']);
  return rows;
}
