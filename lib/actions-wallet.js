import { invalid, exclusive, computeReceipt, isPresent, reviewTitle, option as prop } from './ui-helpers.js';
import { balance, chainName, reviewFields } from './workspace.js';
import { walletOps } from './actions-wallet-ops.js';
import { explorerAddressUrl, normalizeChain, validateRecipientSyntax } from './wallets.js';
import { sessionCall } from './session.js';
import { historyDetails } from './history.js';
import { NETWORKS } from './networks.js';
import { transferWallets } from './intents.js';
import { errorMessage, ProtocolError } from './errors.js';
export { signatureReview } from './intents.js';
export function walletActions(app, ui) {
  const { busy, client, open, info, notify, pick, ask, confirm, refresh } = ui;
  function chooseWallet(title, pool = app.wallets) {
    if (pool.length <= 1) return pool[0];
    const choices = pool.map(w => prop(w, w.name, [chainName(w.chain), balance(app, w)].filter(Boolean).join(' / ')));
    return pick(title + ' / choose wallet', choices);
  }
  async function revealSecret(o, legacy = false) {
    const warning = 'anyone viewing or recording this screen will see the value. press esc to hide it.';
    if (!(await confirm((legacy ? 'reveal legacy ' : 'reveal ') + o.name, [], 'reveal', warning))) return;
    busy(legacy ? 'opening legacy record' : 'opening secret');
    const full = legacy ? await client.recoverLegacySecret(o.sid) : await client.getSecret(o.name, { callerRole: 'owner' });
    if (!full || full.rev !== o.rev || (legacy ? full.sid !== o.sid : full.kind === 'wallet'))
      invalid('record changed. refresh first.', ProtocolError);
    const rows = (full.env ? Object.entries(full.env) : [['value', full.value]]).filter(([, v]) => isPresent(v) && v !== '');
    const title = legacy ? full.name + ' (legacy)' : o.name;
    return info(title + ' / hides after 20s', rows.length ? '' : 'empty value', rows, 20000);
  }
  async function checkBalances(only) {
    const wallets = only ? [only] : app.wallets;
    if (!app.demo) {
      busy(only ? 'checking ' + only.name : 'checking wallet balances');
      const queue = wallets.slice();
      const balance = async w => client.getWalletBalance(w.name);
      const worker = async () => {
        while (queue.length) {
          const w = queue.shift();
          const result = await balance(w).catch(err => ({ error: errorMessage(err) }));
          app.balances.set(w.name, result);
          if (w.is_primary && app.status) app.status.balance = result.balance ?? null;
        }
      };
      await Promise.all(wallets.slice(0, 4).map(worker));
    }
    open('wallets', only?.name);
    const failures = wallets.filter(w => app.balances.get(w.name)?.error).map(w => [w.name, app.balances.get(w.name).error]);
    if (failures.length) return info('balance unavailable', '', failures);
    notify(app.demo ? 'sample balances' : 'balances updated');
  }
  async function receipt(title, res) {
    if (res?.verified && res.certificate) return info(title, res.text || '', computeReceipt(res));
    const receipt = res?.tx_hash || res?.signature || res?.signature_b58;
    return info(title, '', Object.entries({ wallet: res?.wallet, receipt, epoch: res?.epoch }));
  }
  const review = exclusive(approve, undefined, () => busy(''));
  async function approve(p, decision, reason = 'rejected by owner') {
    const [request, isSign, isCompute] = [isPresent(p.id), p.kind === 'sign', p.kind === 'compute'];
    const [label, rows] = [request ? 'request #' + p.id : reviewTitle(p.kind), reviewFields(p)];
    if (request && p.status !== 'pending') return info(label + ' · ' + p.status, '', rows);
    const sessionId = app.session?.session_id;
    const choices = [prop('review', 'review details'), prop('reject', 'reject request', 'send rejection to agent', true)];
    let reject = request && (decision || (await pick(label, choices))) === 'reject';
    const verb = reject ? 'reject' : isSign ? 'sign message' : isCompute ? 'sign quote and run' : 'sign and send';
    const metered = 'signs a metered compute quote (up to fee_cap) and verifies the validator quorum certificate.';
    const failed = 'the transaction check failed. execution may still cost a fee.';
    const risk = isCompute ? metered : p.prepared?.simulation_ok === false ? failed : '';
    const warning = app.demo ? 'no signing. no transfers.' : reject ? '' : risk;
    const review = { review: !reject, rejectLabel: request && !reject ? 'reject' : undefined };
    const confirmAns = await confirm(reject ? 'reject ' + label : label, rows, verb, warning, review);
    if (!confirmAns) return;
    if (confirmAns === 'reject') reject = true;
    if (app.demo) {
      if (request) p.status = reject ? 'rejected' : 'executed';
      return notify(request ? 'preview updated locally' : 'preview complete. nothing was sent.');
    }
    busy(verb);
    const { wallet, chain, address, kind, prepared } = p;
    let result;
    if (request) {
      const owner_token = ui.sessionOwnerToken
        ? ui.sessionOwnerToken(app.session)
        : ui.ownerToken || process.env.OCTRA_OWNER_TOKEN;
      const params = { id: p.id, session_id: sessionId, owner_token, ...(reject ? { reason } : {}) };
      result = (await sessionCall(reject ? 'wallet_reject' : 'wallet_approve', params).finally(() => ui.poll())).proposal?.result;
      if (reject) {
        ui.feed?.('octra', 'rejected request #' + p.id);
        return notify('rejected #' + p.id);
      }
    } else if (isSign) result = await client.signWalletMessage(wallet, p.message);
    else if (isCompute) result = await client.executeResourceCompute(prepared, { onStatus: s => s?.detail && busy(s.detail) });
    else {
      let submittedEntry = null;
      const recordSubmitted = (tx_hash, status) => {
        if (!tx_hash) return;
        if (submittedEntry) {
          submittedEntry.status = status;
          submittedEntry.result.tx_hash = tx_hash;
          return;
        }
        const { amount, unit, method, to } = prepared;
        submittedEntry = { kind, status, wallet, chain, address, prepared: { amount, unit, method, to }, result: { tx_hash } };
        app.submitted.unshift(submittedEntry);
        if (app.submitted.length > 50) app.submitted.pop();
      };
      result = await client.executePreparedWalletTx(wallet, prepared, {
        onSigned: info => recordSubmitted(info?.tx_hash, 'unknown')
      });
      recordSubmitted(result?.tx_hash, result?.pending ? result.state || 'pending' : 'submitted');
    }
    if (!isSign && !isCompute) {
      app.balances.delete(wallet);
      app.tokens.delete(wallet);
      app.txHistory?.delete(wallet);
      await refresh(false, false);
    }
    const txTitle = result?.pending ? 'transaction pending' : 'transaction submitted';
    const title = isSign ? 'message signed' : isCompute ? 'compute verified' : txTitle;
    const ref = result?.tx_hash || result?.signature || result?.signature_b58 || result?.request_id;
    const text = isCompute ? result.text || result.output_json || ref : title + ' · ' + wallet + ' · ' + ref;
    ui.feed?.(isCompute ? 'octra compute' : 'octra', text);
    return receipt(title, result);
  }
  async function selectWallet(wallet, title) {
    const w = wallet || (await chooseWallet(title));
    if (!w) invalid('no wallet available');
    return w;
  }
  async function showHistory(wallet) {
    const w = await selectWallet(wallet, 'history');
    let res;
    if (app.demo) res = app.txHistory?.get(w.name) || { transactions: [], explorer_url: explorerAddressUrl(w.chain, w.address) };
    else {
      busy('loading transaction history for ' + w.name);
      res = await client.getWalletHistory(w.name, { limit: 15 });
      app.txHistory?.set(w.name, res);
    }
    return info('transaction history / ' + w.name, '', historyDetails(w, res, app));
  }
  function walletChain(wallet) {
    try {
      return normalizeChain(wallet.chain);
    } catch (err) {
      if (!/^unsupported chain/i.test(errorMessage(err))) throw err;
      return null;
    }
  }
  function addressHint(family) {
    if (family === 'octra') return 'oct... (47 chars), wallet name, or member handle';
    if (family === 'evm') return '0x... (40 hex chars), ENS (.eth), or wallet name';
    return family === 'solana' ? 'base58 solana address, SNS (.sol), or wallet name' : 'recipient address';
  }
  function recipientSuggestions(wallet, ch) {
    const [seen, out] = [new Set(), []];
    const add = (value, label, hint) => {
      const k = String(value || '').trim();
      if (!k || k === wallet.address || seen.has(k)) return;
      seen.add(k);
      out.push(prop(k, label, hint));
    };
    for (const p of app.approvals) {
      const to = p?.prepared?.to;
      if (!to || p.status !== 'executed' || p.kind !== 'tx' || p.prepared?.method) continue;
      if (p.prepared.data && p.prepared.data !== '0x') continue;
      if (p.wallet && p.wallet !== wallet.name) continue;
      if ((p.chain || p.prepared.chain) !== ch.id) continue;
      add(to, to.length > 26 ? to.slice(0, 12) + '...' + to.slice(-8) : to, 'recent transfer');
      if (out.length >= 4) break;
    }
    for (const w of app.wallets) {
      if (w.name === wallet.name || !w.address) continue;
      if (walletChain(w)?.id !== ch.id) continue;
      add(w.name, w.name, w.address.slice(0, 12) + '...' + w.address.slice(-6));
    }
    return out;
  }
  async function receive(wallet) {
    const w = await selectWallet(wallet, 'receive');
    const ch = normalizeChain(w.chain);
    const isMain = ch.family === 'octra' && ch.id === 'octra' && !(w.is_primary && app.network === 'devnet');
    const [netInfo, network] = [isMain ? NETWORKS.mainnet : NETWORKS.devnet, chainName(w.chain)];
    const rows = Object.entries({ network, address: w.address, balance: balance(app, w) || 'run /balances to check' });
    if (ch.family === 'octra') {
      rows.push(['explorer', `${netInfo.explorer_url}/address.html?addr=${w.address}`]);
      if (isMain)
        rows.push(['send OCT', netInfo.docs.send], ['bridge app', netInfo.docs.bridge], ['bridge docs', netInfo.docs.bridging]);
    }
    const dev = ch.family === 'octra' && !isMain;
    const guide = dev ? 'receive devnet test OCT only.' : 'choose ' + network + ' as the sending network.';
    return info('receive and fund / ' + w.name, guide, rows);
  }
  async function send(wallet, call = false, prefill = null) {
    const signers = app.wallets.filter(w => !w.locked && w.has_signer !== false);
    if (!wallet && !signers.length) invalid('choose a wallet with a signing key');
    let pool = signers;
    if (!wallet && prefill?.intent) pool = transferWallets(prefill.intent, app.wallets);
    else if (!wallet && prefill?.family) {
      pool = signers.filter(o => walletChain(o)?.family === prefill.family);
      if (!pool.length) invalid('no signing wallet found for ' + chainName(prefill.family));
    }
    const w = wallet || (await chooseWallet('send', pool));
    if (!w || w.locked || w.has_signer === false) invalid('choose a wallet with a signing key');
    const [title, ch] = [w.name + ' / ' + chainName(w.chain), normalizeChain(w.chain)];
    if (app.demo) {
      const amount = ch.unit === 'ETH' ? '0.01' : '2.5';
      const prepared = { to: 'sample recipient', amount, unit: ch.unit, estimated_fee: 'sample only' };
      return review({ kind: 'tx', wallet: w.name, chain: w.chain, address: w.address, prepared });
    }
    const knownWallets = app.wallets.filter(o => walletChain(o)?.family === ch.family);
    const validate = v =>
      call
        ? ch.validateAddress(v)
          ? ''
          : 'enter a valid oct... circle ID'
        : validateRecipientSyntax(v, ch.family, { knownWallets });
    let to = prefill?.to;
    const hint = call ? 'oct... circle ID' : addressHint(ch.family);
    const suggestions = to || call ? [] : recipientSuggestions(w, ch);
    if (suggestions.length) {
      const choices = [prop('__custom__', '+ enter address or name', hint), ...suggestions];
      to = await pick('send / recipient (' + ch.unit + ')', choices, title);
      if (to === '__custom__') to = '';
    }
    const input = { description: title, value: call ? client.circleId : '', validate };
    to ||= await ask(call ? 'choose circle' : 'send / recipient address', hint, input);
    const err = validate(to);
    if (err) invalid(err);
    const params = { name: w.name, to };
    if (!call && client?.resolveRecipientAddress && !ch.validateAddress(to)) {
      busy('resolving ' + to);
      const { address, resolved_from: source } = await client.resolveRecipientAddress(to, ch.family);
      params.to = address;
      if (source && source !== 'address') params.recipientResolved = to + ' -> ' + address + ' (' + source + ')';
      busy('');
    }
    if (call) {
      params.method = await ask('circle method', 'method name');
      params.params = JSON.parse(await ask('circle arguments', 'JSON array', { value: '[]' }));
      if (!Array.isArray(params.params)) invalid('arguments must be a JSON array');
    } else {
      const avail = balance(app, w);
      const amtHint = `${ch.unit === 'ETH' ? 'e.g. 0.01' : 'e.g. 0.1 or 1'} ${ch.unit}${avail ? ' (available: ' + avail + ')' : ''}`;
      const validAmt = v =>
        /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(v) && (ch.family === 'evm' || /[1-9]/.test(v))
          ? ''
          : 'enter a positive decimal amount in ' + ch.unit;
      const description = [title, 'to: ' + (params.recipientResolved || params.to), avail && 'available: ' + avail]
        .filter(Boolean)
        .join('\n');
      params.amount = prefill?.amount || (await ask('send / amount in ' + ch.unit, amtHint, { description, validate: validAmt }));
      const issue = validAmt(params.amount);
      if (issue) invalid(issue);
      if (params.amount.startsWith('.')) params.amount = '0' + params.amount;
      if (ch.family === 'evm') {
        const data =
          prefill?.data ?? (await ask('send / call data (optional)', '0x... or blank for a transfer', { optional: true }));
        params.data = data || '0x';
        if (params.data !== '0x' && !/^0x(?:[0-9a-fA-F]{2})+$/.test(params.data))
          invalid('invalid hex call data (expected 0x...)');
        if (params.data === '0x' && !/[1-9]/.test(params.amount)) invalid('enter an amount above zero for a transfer');
      }
    }
    busy('preparing transaction');
    return review({ kind: 'tx', ...(await client.prepareWalletTx(params)) });
  }
  const actions = { receive, send, checkBalances, receipt, review, showHistory };
  return { ...actions, ...walletOps(app, { ...ui, ...actions, chooseWallet, revealSecret }) };
}
