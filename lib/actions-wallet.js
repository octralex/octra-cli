import { invalid, exclusive, computeReceipt, isPresent, reviewTitle, option as prop } from './ui-helpers.js';
import {
  balance,
  chainName,
  claimBalanceReq,
  commitWalletBalance,
  getWalletCache,
  invalidateWalletCaches,
  reviewFields,
  setWalletCache,
  walletNetwork
} from './workspace.js';
import { walletOps } from './actions-wallet-ops.js';
import { explorerAddressUrl, normalizeChain, validateRecipientSyntax } from './wallets.js';
import { sessionCall } from './session.js';
import { historyDetails } from './history.js';
import { NETWORKS } from './networks.js';
import { fetchOctPrice } from './octra-price.js';
import { transferWallets } from './intents.js';
import { copySingleFieldToClipboard } from './recovery.js';
import { clean } from './terminal.js';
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
    const failures = [];
    if (!app.demo) {
      busy(only ? 'checking ' + only.name : 'checking wallet balances');
      const queue = wallets.map(w => ({ w, req: claimBalanceReq(app, w) }));
      const worker = async () => {
        while (queue.length) {
          const { w, req } = queue.shift();
          const result = await client.getWalletBalance(w.name).catch(err => ({ error: errorMessage(err) }));
          if (result.error) failures.push([w.name, result.error]);
          commitWalletBalance(app, w, result, req);
        }
      };
      const tasks = wallets.slice(0, 4).map(worker);
      if ((app.network || client?.network) === 'mainnet') {
        tasks.push(
          fetchOctPrice({ network: 'mainnet', rpc: client?.rpc, rpcUrl: client?.rpcUrl || '' }).then(q => {
            if (q?.priceUsd) app.octPriceUsd = q.priceUsd;
          })
        );
      }
      await Promise.all(tasks);
    }
    open('wallets', only?.name);
    if (failures.length) return info('balance unavailable', '', failures);
    notify(app.demo ? 'sample balances' : 'balances updated');
  }
  async function receipt(title, res) {
    if (res?.verified && res.certificate) return info(title, res.text || '', computeReceipt(res));
    const receipt = res?.tx_hash || res?.signature || res?.signature_b58;
    const extra = {
      ...(res?.op && { operation: res.op }),
      ...(res?.amount && { amount: res.amount + ' ' + (res.unit || 'OCT') }),
      ...(res?.key_switch_tx && { 'key switch': res.key_switch_tx }),
      ...(Array.isArray(res?.claimed) && { claimed: String(res.claimed.length) })
    };
    return info(title, '', Object.entries({ wallet: res?.wallet, ...extra, receipt, epoch: res?.epoch }));
  }
  const review = exclusive(approve, undefined, () => busy(''));
  async function approve(p, decision, reason = 'rejected by owner', fromRetry = false) {
    const [request, isSign, isCompute, isPrivacy] = [
      isPresent(p.id),
      p.kind === 'sign',
      p.kind === 'compute',
      p.kind === 'privacy'
    ];
    const [label, rows] = [request ? 'request #' + p.id : reviewTitle(p.kind), reviewFields(p)];
    if (request && p.status !== 'pending') return info(label + ' · ' + p.status, '', rows);
    const sessionId = app.session?.session_id;
    const choices = [prop('review', 'review details'), prop('reject', 'reject request', 'send rejection to agent', true)];
    let reject = request && (decision || (await pick(label, choices))) === 'reject';
    const checkBlocked =
      !isSign &&
      !isCompute &&
      !isPrivacy &&
      !reject &&
      (p.prepared?.simulation_ok === false || (fromRetry && p.prepared?.simulation_ok !== true));
    if (checkBlocked) {
      const failed = p.prepared?.simulation_ok === false;
      const failReason = clean(
        p.prepared?.simulation_output || (failed ? 'simulation failed' : 'simulation verdict unavailable')
      );
      const canRecheck = !app.demo && typeof client?.prepareWalletTx === 'function' && Boolean(p.prepared?.to);
      const failOpts = [
        prop('back', 'go back', 'do not sign or send'),
        canRecheck && prop('recheck', 'check again', 're-run transaction check'),
        request && prop('reject', 'reject request', 'send rejection to agent', true)
      ].filter(Boolean);
      const heading = failed ? 'transaction check failed' : 'transaction check unavailable';
      const failDesc = heading + ': ' + failReason + '. signing is disabled until the check passes.';
      const act = await pick(heading + ' · ' + label, failOpts, failDesc, 0, { fields: rows });
      if (act === 'reject') reject = true;
      else if (act === 'recheck') {
        busy('checking transaction again');
        const kept = request
          ? {
              ...(isPresent(p.prepared.ou) && { ou: p.prepared.ou }),
              ...(isPresent(p.prepared.gas_limit) && { gasLimit: p.prepared.gas_limit }),
              ...(isPresent(p.prepared.max_fee_wei) && { maxFeeWei: p.prepared.max_fee_wei }),
              ...(isPresent(p.prepared.max_priority_fee_wei) && { maxPriorityWei: p.prepared.max_priority_fee_wei })
            }
          : {};
        const re = await client.prepareWalletTx({
          name: p.wallet,
          to: p.prepared.to,
          amount: p.prepared.amount,
          method: p.prepared.method,
          params: p.prepared.params,
          data: p.prepared.data,
          ...kept
        });
        busy('');
        const rePrep = re.prepared || re;
        const simOk = rePrep && Object.hasOwn(rePrep, 'simulation_ok') ? rePrep.simulation_ok : undefined;
        const simOut = rePrep && Object.hasOwn(rePrep, 'simulation_output') ? rePrep.simulation_output : undefined;
        const nextPrepared = request ? { ...p.prepared, simulation_ok: simOk, simulation_output: simOut } : rePrep;
        return approve({ ...p, prepared: nextPrepared }, decision, reason, true);
      } else return;
    }
    const verb = reject
      ? 'reject'
      : isSign
        ? 'sign message'
        : isCompute
          ? 'sign quote and run'
          : isPrivacy
            ? 'prove and submit'
            : 'sign and send';
    const metered = 'signs a metered compute quote (up to fee_cap) and verifies the validator quorum certificate.';
    const privNote = 'generates PVAC-HFHE zero-knowledge proof(s) locally (~20-30s) and submits onchain.';
    const risk = isCompute ? metered : isPrivacy ? privNote : '';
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
    const signal = ui.taskSignal?.() || null;
    let submittedEntry = null;
    const recordSubmitted = (tx_hash, status) => {
      if (!tx_hash) return;
      if (submittedEntry) {
        submittedEntry.status = status;
        submittedEntry.result.tx_hash = tx_hash;
        return;
      }
      const { amount, unit, method, to, op } = prepared || {};
      submittedEntry = { kind, status, wallet, chain, address, prepared: { op, amount, unit, method, to }, result: { tx_hash } };
      app.submitted.unshift(submittedEntry);
      if (app.submitted.length > 50) app.submitted.pop();
    };
    let result;
    if (isPrivacy) ui.setCancellable?.(true);
    try {
      if (request) {
        const owner_token = ui.sessionOwnerToken
          ? ui.sessionOwnerToken(app.session)
          : ui.ownerToken || process.env.OCTRA_OWNER_TOKEN;
        const params = { id: p.id, session_id: sessionId, owner_token, ...(reject ? { reason } : {}) };
        const timeoutMs = isPrivacy ? 300000 : 180000;
        const call = sessionCall(reject ? 'wallet_reject' : 'wallet_approve', params, undefined, timeoutMs, null, signal);
        result = (await call.finally(() => ui.poll())).proposal?.result;
        if (reject) {
          ui.feed?.('octra', 'rejected request #' + p.id);
          return notify('rejected #' + p.id);
        }
      } else if (isSign) result = await client.signWalletMessage(wallet, p.message);
      else if (isCompute) result = await client.executeResourceCompute(prepared, { onStatus: s => s?.detail && busy(s.detail) });
      else if (isPrivacy) {
        const onSigned = info => !info?.confirmed && recordSubmitted(info?.tx_hash, 'unknown');
        result = await client.executePrivacyAction(prepared, { onStatus: msg => msg && busy(msg), onSigned, signal });
        recordSubmitted(result?.tx_hash, result?.pending ? result.state || 'pending' : 'confirmed');
      } else {
        result = await client.executePreparedWalletTx(wallet, prepared, {
          onSigned: info => recordSubmitted(info?.tx_hash, 'unknown')
        });
        recordSubmitted(result?.tx_hash, result?.pending ? result.state || 'pending' : 'submitted');
      }
    } finally {
      if (isPrivacy) ui.setCancellable?.(false);
    }
    if (signal?.aborted && !result?.tx_hash) return;
    if (!isSign && !isCompute) {
      const wObj = app.wallets.find(x => x.name === wallet) || { name: wallet, chain, address };
      invalidateWalletCaches(app, wObj);
      await refresh(false, false);
    }
    const emptyClaim = isPrivacy && prepared?.op === 'claim' && Array.isArray(result?.claimed) && result.claimed.length === 0;
    const txTitle = result?.pending
      ? 'transaction pending'
      : emptyClaim
        ? 'no stealth outputs claimed'
        : isPrivacy
          ? (prepared?.op || 'privacy') + ' confirmed'
          : 'transaction submitted';
    const title = isSign ? 'message signed' : isCompute ? 'compute verified' : txTitle;
    const ref = result?.tx_hash || result?.signature || result?.signature_b58 || result?.request_id || '';
    const text = isCompute ? result.text || result.output_json || ref : [title, wallet, ref].filter(Boolean).join(' · ');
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
    if (app.demo)
      res = getWalletCache(app, app.txHistory, w) || { transactions: [], explorer_url: explorerAddressUrl(w.chain, w.address) };
    else {
      busy('loading transaction history for ' + w.name);
      res = await client.getWalletHistory(w.name, { limit: 15 });
      setWalletCache(app, app.txHistory, w, res);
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
    const [netInfo, network] = [isMain ? NETWORKS.mainnet : NETWORKS.devnet, walletNetwork(app, w)];
    const bal = balance(app, w);
    const balLabel = bal ? (app.demo ? bal + ' (sample)' : bal) : 'run /balances to check';
    const addrLabel = app.demo ? w.address + ' (sample)' : w.address;
    const rows = Object.entries({ network, address: addrLabel, balance: balLabel });
    if (ch.family === 'octra') {
      rows.push(['explorer', `${netInfo.explorer_url}/address.html?addr=${w.address}`]);
      if (isMain)
        rows.push(['send OCT', netInfo.docs.send], ['bridge app', netInfo.docs.bridge], ['bridge docs', netInfo.docs.bridging]);
    }
    const dev = ch.family === 'octra' && !isMain;
    const guide = app.demo
      ? 'offline preview sample address. do not send real funds.'
      : dev
        ? 'receive devnet test OCT only.'
        : 'choose ' + network + ' as the sending network.';
    if (w.is_primary) {
      return info('receive and fund / ' + w.name, guide, rows, 0, { copyValue: app.demo ? '' : w.address, copyLabel: network });
    }
    const choices = [
      prop('copy', 'copy ' + network + ' address', app.demo ? 'disabled in offline preview' : w.address),
      prop('close', 'close')
    ];
    const act = await pick('receive and fund / ' + w.name, choices, guide, 0, { fields: rows });
    if (act === 'copy') {
      if (app.demo) return notify('offline preview: sample ' + network + ' address not copied', true);
      const res = (ui.copyField || copySingleFieldToClipboard)(w.address);
      const tail = String(w.address || '').slice(-6);
      notify(res.ok ? `copied ${network} address ...${tail}` : res.error || 'clipboard unavailable', !res.ok);
    }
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
