import { evmAddressFromPriv, parsePrivHex32, parseSolanaSecret } from './chains.mjs';
import { EXPECTED_WASM_VERSION, isOutdatedCircleVersion } from './client.mjs';
import { CIRCLE_RE, normalizeSlotName, normalizeWallet } from './crypto.mjs';
import { historyDetails } from './history.mjs';
import { transferWallets } from './intents.mjs';
import { NETWORKS } from './networks.mjs';
import { pvacRequirementMessage } from './octra-privacy.mjs';
import { explorerAddressUrl, isPrimaryWalletAlias, normalizeChain, validateRecipientSyntax } from './wallets.mjs';
import { sessionCall } from './session.mjs';
import { balance, chainName, encryptedBalanceText, names, parseEnvValues, policies, reviewFields } from './workspace.mjs';

const prop = (value, label, hint, danger = false) => ({ value, label, hint, danger });
const exists = value => value != null && value !== '';
const walletKind = w => w.is_primary ? 'primary' : w.has_signer === false ? 'watch only' : 'signer';

function deriveLegacyWalletAddress(chainId, secretValue) {
  const raw = String(secretValue ?? '').trim();
  if (!raw) return '';
  const ch = normalizeChain(chainId);
  let parsed = null;
  if (raw.startsWith('{')) {
    try { parsed = JSON.parse(raw); } catch {}
  }
  if (ch.family === 'evm') {
    const keyInput = parsed ? (parsed.private_key_hex || parsed.private_key || '') : raw;
    return evmAddressFromPriv(parsePrivHex32(keyInput));
  }
  if (ch.family === 'solana') {
    const keyInput = parsed ? (parsed.keypair_b64 || parsed.private_key || '') : raw;
    return parseSolanaSecret(keyInput).address;
  }
  if (ch.family === 'octra') {
    const obj = parsed || { private_key: raw };
    return normalizeWallet(obj).address;
  }
  return '';
}

export function walletActions(app, ui) {
  const { ask, confirm, pick, info, client, refresh, open, busy, notify, previewOnly, poll } = ui;
  function rememberBalance(w, result) {
    app.balances.set(w.name, result);
    if (w.is_primary && app.status) app.status.balance = result.balance ?? null;
  }
  async function checkBalances(only) {
    if (!app.demo) {
      busy(only ? 'checking ' + only.name : 'checking wallet balances');
      const queue = only ? [only] : app.wallets.slice();
      await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
        while (queue.length) {
          const w = queue.shift();
          try { rememberBalance(w, await client.getWalletBalance(w.name)); }
          catch (err) { rememberBalance(w, { error: err.message }); }
        }
      }));
    }
    open('wallets', only?.name);
    const errors = (only ? [only] : app.wallets).filter(w => app.balances.get(w.name)?.error);
    if (errors.length) return info('balance unavailable', '', errors.map(w => [w.name, app.balances.get(w.name).error]));
    notify(app.demo ? 'sample balances' : 'balances updated');
  }
  async function receipt(title, res) {
    if (res?.verified && res?.certificate) {
      await info(title, res.text || '', [
        ['request ID', res.request_id],
        ['certificate', res.certificate.root],
        ['quorum', `${res.certificate.signer_count}/${res.certificate.selected_count} validators`],
        ['quote used', res.quote?.used],
        ['quote unused', res.quote?.unused]
      ]);
      return;
    }
    const ref = res?.tx_hash || res?.signature || res?.signature_b58;
    await info(title, '', [
      ...(res?.wallet ? [['wallet', res.wallet]] : []),
      ...(ref ? [['receipt', ref]] : []),
      ...(res?.epoch ? [['epoch', res.epoch]] : [])
    ]);
  }
  async function review(p, decision, reason = 'rejected by owner') {
    const request = p.id != null;
    const isSign = p.kind === 'sign';
    const isCompute = p.kind === 'compute';
    const label = request ? 'request #' + p.id : isSign ? 'review signature' : isCompute ? 'review compute quote' : 'review transaction';
    const rows = reviewFields(p);
    if (request && p.status !== 'pending') return info(label + ' / ' + p.status, '', rows);
    const sessionId = app.session?.session_id;
    let reject = false;
    if (request) {
      const choice = decision || await pick(label, [
        prop('review', 'review details', 'inspect the full request'),
        prop('reject', 'reject request', 'send a rejection to the agent', true)
      ]);
      reject = choice === 'reject';
    }
    const verb = reject ? 'reject' : isSign ? 'sign message' : isCompute ? 'sign quote and run' : 'sign and send';
    const warning = app.demo ? 'no signing. no transfers.' :
      !reject && isCompute ? 'signs a metered compute quote (up to fee_cap) and verifies the validator quorum certificate.' :
      !reject && p.prepared?.simulation_ok === false ? 'the transaction check failed. execution may still cost a fee.' : '';
    const confirmAns = await confirm(
      reject ? 'reject ' + label : label,
      rows,
      verb,
      warning,
      { review: !reject, rejectLabel: request && !reject ? 'reject' : undefined }
    );
    if (!confirmAns) return;
    if (confirmAns === 'reject') reject = true;
    if (app.demo) {
      if (request) p.status = reject ? 'rejected' : 'executed';
      notify(request ? 'preview updated locally' : 'preview complete. nothing was sent.');
      return;
    }
    busy(reject ? 'rejecting request' : isSign ? 'signing message' : isCompute ? 'running resource compute' : 'submitting transaction');
    if (request) {
      let res;
      const ownerToken = ui.ownerToken || process.env.OCTRA_OWNER_TOKEN || '';
      try {
        res = await sessionCall(reject ? 'wallet_reject' : 'wallet_approve', {
          id: p.id,
          session_id: sessionId,
          ...(ownerToken ? { owner_token: ownerToken } : {}),
          ...(reject ? { reason } : {})
        });
      } finally { await poll(); }
      if (reject) {
        ui.feed?.('octra', `rejected request #${p.id}`);
        notify('rejected #' + p.id);
        return;
      }
      if (!isSign && !isCompute) { app.balances.delete(p.wallet); app.tokens.delete(p.wallet); app.txHistory?.delete(p.wallet); await refresh(false, false); }
      const out = res.proposal.result;
      const ref = out?.tx_hash || out?.signature || out?.signature_b58 || out?.request_id || '';
      ui.feed?.('octra', `${isSign ? 'signed' : isCompute ? 'verified compute' : 'sent'} (#${p.id})${ref ? ' · ' + ref : ''}`);
      return receipt(isSign ? 'message signed' : isCompute ? 'compute verified' : 'transaction submitted', out);
    }
    if (isSign) {
      const out = await client.signWalletMessage(p.wallet, p.message);
      ui.feed?.('octra', `signed message with ${p.wallet} · ${out?.signature || out?.signature_b58 || ''}`);
      return receipt('message signed', out);
    }
    if (isCompute) {
      const res = await client.executeResourceCompute(p.prepared, { onStatus: s => s?.detail && busy(s.detail) });
      ui.feed?.('octra compute', res.text || res.output_json || res.request_id);
      return receipt('compute verified', res);
    }
    const res = await client.executePreparedWalletTx(p.wallet, p.prepared);
    if (res?.tx_hash) {
      const { amount, unit, method, to } = p.prepared;
      app.submitted.unshift({
        kind: 'tx', status: 'submitted', wallet: p.wallet, chain: p.chain, address: p.address,
        prepared: { amount, unit, method, to }, result: { tx_hash: res.tx_hash }
      });
      if (app.submitted.length > 50) app.submitted.pop();
    }
    app.balances.delete(p.wallet); app.tokens.delete(p.wallet); app.txHistory?.delete(p.wallet);
    await refresh(false, false);
    ui.feed?.('octra', `sent ${p.prepared?.amount || ''} ${p.prepared?.unit || ''} to ${p.prepared?.to || ''} · tx ${res?.tx_hash || ''}`.trim());
    return receipt('transaction submitted', res);
  }

  function addressHint(family) {
    if (family === 'octra') return 'oct... (47 chars), wallet name, or member handle';
    if (family === 'evm') return '0x... (40 hex chars), ENS (.eth), or wallet name';
    if (family === 'solana') return 'base58 solana address, SNS (.sol), or wallet name';
    return 'recipient address';
  }

  async function showHistory(wallet) {
    const w = wallet || (app.wallets.length <= 1
      ? app.wallets[0]
      : await pick('history / choose wallet', app.wallets.map(o =>
          prop(o, o.name, [chainName(o.chain), balance(app, o)].filter(Boolean).join(' / ')))));
    if (!w) throw new Error('no wallet available');
    let res;
    if (app.demo) {
      res = app.txHistory?.get(w.name) || { transactions: [], explorer_url: explorerAddressUrl(w.chain, w.address) };
    } else {
      busy('loading transaction history for ' + w.name);
      res = await client.getWalletHistory(w.name, { limit: 15 });
      app.txHistory?.set(w.name, res);
    }
    return info('transaction history / ' + w.name, '', historyDetails(w, res, app));
  }

  function recipientSuggestions(wallet, ch) {
    const seen = new Set();
    const out = [];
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
      try {
        if (normalizeChain(w.chain).id !== ch.id) continue;
      } catch { continue; }
      add(w.name, w.name, w.address.slice(0, 12) + '...' + w.address.slice(-6));
    }
    return out;
  }

  async function receive(wallet) {
    const w = wallet || (app.wallets.length <= 1
      ? app.wallets[0]
      : await pick('receive / choose wallet', app.wallets.map(o =>
          prop(o, o.name, [chainName(o.chain), balance(app, o)].filter(Boolean).join(' / ')))));
    if (!w) throw new Error('no wallet available');
    const ch = normalizeChain(w.chain);
    const isMain = ch.family === 'octra' ? (ch.id === 'octra' && !(w.is_primary && app.network === 'devnet')) : false;
    const netInfo = isMain ? NETWORKS.mainnet : NETWORKS.devnet;
    const rows = [
      ['network', chainName(w.chain)],
      ['address', w.address],
      ['balance', balance(app, w) || 'run /balances to check']
    ];
    if (ch.family === 'octra') {
      rows.push(['explorer', `${netInfo.explorer_url}/address.html?addr=${w.address}`]);
      if (isMain) rows.push(['send OCT', netInfo.docs.send], ['bridge app', netInfo.docs.bridge], ['bridge docs', netInfo.docs.bridging]);
    }
    const guide = ch.family === 'octra' && !isMain ? 'receive devnet test OCT only.'
      : 'choose ' + chainName(w.chain) + ' as the sending network.';
    return info('receive and fund / ' + w.name, guide, rows);
  }

  async function send(wallet, call = false, prefill = null) {
    const signers = app.wallets.filter(w => !w.locked && w.has_signer !== false);
    if (!wallet && !signers.length) throw new Error('choose a wallet with a signing key');
    let pool = signers;
    if (!wallet && prefill?.intent) {
      pool = transferWallets(prefill.intent, app.wallets);
    } else if (!wallet && prefill?.family) {
      pool = signers.filter(o => {
        try { return normalizeChain(o.chain).family === prefill.family; } catch { return false; }
      });
      if (!pool.length) throw new Error('no signing wallet found for ' + chainName(prefill.family));
    }
    const w = wallet || (pool.length === 1
      ? pool[0]
      : await pick('send / choose wallet', pool.map(o =>
          prop(o, o.name, [chainName(o.chain), balance(app, o)].filter(Boolean).join(' / ')))));
    if (!w || w.locked || w.has_signer === false) throw new Error('choose a wallet with a signing key');
    const title = w.name + ' / ' + chainName(w.chain);
    const ch = normalizeChain(w.chain);
    if (app.demo) {
      const prepared = { to: 'sample recipient', amount: ch.unit === 'ETH' ? '0.01' : '2.5', unit: ch.unit, estimated_fee: 'sample only' };
      return review({ kind: 'tx', wallet: w.name, chain: w.chain, address: w.address, prepared });
    }
    const sameFamilyWallets = app.wallets.filter(o => {
      try { return normalizeChain(o.chain).family === ch.family; } catch { return false; }
    });
    const validateTo = value => {
      if (call) return ch.validateAddress(value) ? '' : 'enter a valid oct... circle ID';
      return validateRecipientSyntax(value, ch.family, { knownWallets: sameFamilyWallets });
    };
    let to = prefill?.to || '';
    if (to) {
      const err = validateTo(to);
      if (err) throw new Error(err);
    }
    if (!to) {
      const suggestions = !call ? recipientSuggestions(w, ch) : [];
      if (suggestions.length) {
        const picked = await pick('send / recipient (' + ch.unit + ')', [
          prop('__custom__', '+ enter address or name', addressHint(ch.family)),
          ...suggestions
        ], title);
        to = picked === '__custom__' ? '' : picked;
      }
      if (!to) {
        to = await ask(call ? 'choose circle' : 'send / recipient address', call ? 'oct... circle ID' : addressHint(ch.family), {
          description: title,
          value: call ? client.circleId : '',
          validate: validateTo
        });
      }
    }
    let resolvedAddress = to;
    let resolvedNote = '';
    if (!call && typeof client?.resolveRecipientAddress === 'function' && !ch.validateAddress(to)) {
      busy('resolving ' + to);
      const resolved = await client.resolveRecipientAddress(to, ch.family);
      resolvedAddress = resolved.address;
      if (resolved.resolved_from && resolved.resolved_from !== 'address') {
        resolvedNote = `${to} -> ${resolvedAddress} (${resolved.resolved_from})`;
      }
      busy('');
    }
    const params = { name: w.name, to: resolvedAddress, ...(resolvedNote ? { recipientResolved: resolvedNote } : {}) };
    if (call) {
      params.method = await ask('circle method', 'method name');
      const raw = await ask('circle arguments', 'JSON array', { value: '[]' });
      params.params = JSON.parse(raw);
      if (!Array.isArray(params.params)) throw new Error('arguments must be a JSON array');
    } else {
      const avail = balance(app, w);
      const amtHint = (ch.unit === 'ETH' ? 'e.g. 0.01' : 'e.g. 0.1 or 1') + ' ' + ch.unit + (avail ? ' (available: ' + avail + ')' : '');
      const validAmt = v => /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(v) && (ch.family === 'evm' || /[1-9]/.test(v)) ? '' : 'enter a positive decimal amount in ' + ch.unit;
      if (prefill?.amount && validAmt(prefill.amount)) throw new Error(validAmt(prefill.amount));
      params.amount = prefill?.amount || await ask('send / amount in ' + ch.unit, amtHint, {
        description: [title, 'to: ' + (resolvedNote || resolvedAddress), avail ? 'available: ' + avail : ''].filter(Boolean).join('\n'),
        validate: validAmt
      });
      if (params.amount.startsWith('.')) params.amount = '0' + params.amount;
      if (ch.family === 'evm') {
        params.data = prefill?.data !== undefined ? (prefill.data || '0x') : (await ask('send / call data (optional)', 'leave blank for a transfer, or 0x...', { optional: true }) || '0x');
        if (params.data !== '0x' && !/^0x[0-9a-fA-F]+$/i.test(params.data)) throw new Error('invalid hex call data (expected 0x...)');
        if (params.data === '0x' && !/[1-9]/.test(params.amount)) throw new Error('enter an amount above zero for a transfer');
      }
    }
    busy('preparing transaction');
    return review({ kind: 'tx', ...await client.prepareWalletTx(params) });
  }

  async function addWallet(mode) {
    mode ||= await pick('add wallet', [
      prop('import', 'import a signing key', 'masked entry'),
      prop('new', 'generate a wallet', 'new signing key'),
      prop('watch', 'watch an address', 'view only')
    ]);
    const chain = await pick('add wallet / network', Object.keys(names)
      .filter(id => mode === 'watch' || id !== 'btc').map(id => prop(id, chainName(id), normalizeChain(id).unit)));
    if (app.demo) return previewOnly('add wallet');
    const name = normalizeSlotName(await ask('add wallet / name', 'a unique name', { description: chainName(chain) }));
    if (isPrimaryWalletAlias(name) || app.wallets.some(w => w.name === name) || app.secrets.some(s => s.name === name)) {
      throw new Error('name already in use. choose another name for this wallet.');
    }
    const data = { name, chain };
    if (mode === 'watch') data.address = await ask('address to watch', chainName(chain));
    if (mode === 'import') data.secretInput = await ask('import signing key', 'input is hidden', {
      mask: true, description: 'use the key for ' + chainName(chain) + '. it will be stored encrypted in this circle.'
    });
    if (!await confirm('add wallet', [['name', name], ['network', chainName(chain)], ['access', mode === 'watch' ? 'watch only' : 'signer'],
      ['address', data.address]], mode === 'import' ? 'import' : mode === 'watch' ? 'add address' : 'generate')) return;
    busy('saving wallet');
    const res = mode === 'watch' ? await client.addWatchWallet(data) : mode === 'new' ? await client.createWallet(data) : await client.importWallet(data);
    await refresh(false, false);
    open('wallets', res.name || name);
    notify('wallet added');
  }

  async function archive(o) {
    if (o.is_primary) return;
    if (app.demo) return previewOnly('archive');
    const signer = o.kind === 'wallet' && o.has_signer !== false;
    const warning = signer ? 'archiving removes the stored signing key. make sure you have an independent backup first.' :
      'archiving clears the stored value and removes it from this list.';
    if (!await confirm('archive ' + o.name, [['name', o.name], ['address', o.address]], 'archive', warning)) return;
    if (signer && await ask('confirm wallet name', o.name) !== o.name) throw new Error('name mismatch. no changes made.');
    busy('archiving ' + o.name);
    await client.putSecret({
      name: o.name, kind: o.kind, chain: o.chain, address: o.address, rpcUrl: o.rpc_url, policy: o.policy,
      value: '', expectedRev: o.rev, archive: true
    });
    app.balances.delete(o.name); app.tokens.delete(o.name); app.txHistory?.delete(o.name);
    await refresh(false, false);
    notify('archived ' + o.name);
  }

  async function privacyAction(op, rest = '') {
    const primary = app.wallets.find(w => w.is_primary);
    if (!primary) throw new Error('primary octra wallet unavailable');
    if (app.demo) return previewOnly(op);
    if (op === 'claim') {
      busy('scanning incoming stealth outputs');
      const scan = await client.scanStealthOutputs();
      app.stealthOutputs = scan.claimable || [];
      busy('');
      const rows = [
        ['scanned outputs', String(scan.scanned || 0)],
        ['claimable', String(app.stealthOutputs.length)],
        ...app.stealthOutputs.slice(0, 12).map(o => [
          `#${o.id}`,
          `${o.amount} OCT${o.epoch != null ? ' (ep ' + o.epoch + ')' : ''}${o.sender ? ' from ' + o.sender.slice(0, 12) + '...' : ''}`
        ])
      ];
      const msg = app.stealthOutputs.length
        ? pvacRequirementMessage('claim')
        : 'no unclaimed stealth transfers found for this address.';
      return info('stealth outputs / claim', msg, rows);
    }

    const args = String(rest || '').trim().split(/\s+/).filter(Boolean);
    let recipient = '';
    let amount = '';
    if (op === 'stealth') {
      if (args.length >= 2) {
        if (CIRCLE_RE.test(args[0])) { recipient = args[0]; amount = args[1]; }
        else if (CIRCLE_RE.test(args[1])) { amount = args[0]; recipient = args[1]; }
        else throw new Error('usage: /stealth <oct... recipient> <amount>');
      } else if (args.length === 1) {
        if (CIRCLE_RE.test(args[0])) recipient = args[0];
        else amount = args[0];
      }
      if (recipient && !CIRCLE_RE.test(recipient)) throw new Error('enter a valid 47-char oct... recipient address');
    } else if (args.length >= 1) {
      amount = args[0];
    }
    if (amount && !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(amount)) {
      throw new Error('enter a positive decimal OCT amount');
    }

    busy('checking public and encrypted OCT balances');
    let enc = null;
    if (typeof client.getEncryptedBalance === 'function') {
      enc = await client.getEncryptedBalance().catch(() => null);
      if (enc && app.status) {
        app.status.encrypted_balance = enc.encrypted_balance;
        app.status.encrypted_status = enc.status;
        app.status.has_pvac_pubkey = Boolean(enc.has_pvac_pubkey);
      }
    }
    busy('');

    const bridge = String(process.env.OCTRA_PVAC_URL || '').trim().replace(/\/+$/, '');
    if (bridge) {
      if (op === 'stealth' && !recipient) {
        recipient = await ask('stealth / recipient address', 'oct... (47 chars)', {
          validate: v => CIRCLE_RE.test(v) ? '' : 'enter a valid oct... address'
        });
      }
      if (!amount) {
        amount = await ask(op + ' / amount in OCT', 'e.g. 1.0', {
          validate: v => /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(v) && /[1-9]/.test(v) ? '' : 'enter a positive OCT amount'
        });
      }
      const rows = [
        ['operation', op],
        ['wallet', primary.address],
        ['public balance', balance(app, primary) || 'unknown'],
        ['encrypted balance', encryptedBalanceText(app)],
        ...(recipient ? [['recipient', recipient]] : []),
        ['amount', amount + ' OCT'],
        ['pvac engine', bridge]
      ];
      if (!await confirm('confirm ' + op, rows, 'submit ' + op, '', { review: true })) return;
      busy('submitting ' + op + ' via local PVAC engine');
      const r = await fetch(`${bridge}/api/${op}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: primary.address, amount, ...(recipient ? { to: recipient } : {}) }),
        signal: AbortSignal.timeout(60000)
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.error) throw new Error(j.error || `PVAC bridge error (${r.status})`);
      await refresh(false, false);
      ui.feed?.('octra', `${op} ${amount} OCT${recipient ? ' -> ' + recipient : ''}${j.tx_hash ? ' · tx ' + j.tx_hash : ''}`);
      return receipt(op + ' submitted', j);
    }

    const rows = [
      ['address', primary.address],
      ['public balance', balance(app, primary) || 'unknown'],
      ['encrypted balance', encryptedBalanceText(app)],
      ['PVAC key onchain', enc?.has_pvac_pubkey ? 'registered' : 'not registered'],
      ...(recipient ? [['recipient', recipient]] : []),
      ...(amount ? [['requested amount', amount + ' OCT']] : []),
      ['local PVAC bridge', 'unset (set OCTRA_PVAC_URL to connect)']
    ];
    return info('octra privacy / ' + op, pvacRequirementMessage(op), rows);
  }

  async function walletMenu(w) {
    const ch = normalizeChain(w.chain);
    const signer = w.has_signer !== false;
    const option = await pick(w.name + ' / ' + chainName(w.chain), [
      prop('address', 'receive / fund address', 'full address and funding guide'),
      prop('balance', 'check balance', ch.unit),
      prop('history', 'transaction history', 'recent onchain txs'),
      signer && prop('send', 'send ' + ch.unit, 'review before signing'),
      w.is_primary && prop('encrypt', 'encrypt OCT (PVAC)', 'shield public OCT into encrypted balance'),
      w.is_primary && prop('decrypt', 'decrypt OCT (PVAC)', 'unshield encrypted OCT to public balance'),
      w.is_primary && prop('stealth', 'stealth transfer', 'send private stealth OCT'),
      w.is_primary && prop('claim', 'claim stealth outputs', 'scan and decrypt incoming stealth transfers'),
      ['evm', 'solana'].includes(ch.family) && prop('tokens', 'check tokens', ch.family === 'solana' ? 'SPL' : 'ERC-20'),
      signer && prop('sign', 'sign a message', 'review the exact text'),
      signer && ch.family === 'octra' && prop('call', 'call a circle', 'method and arguments'),
      !w.is_primary && prop('archive', 'archive wallet', 'remove stored value', true)
    ].filter(Boolean), walletKind(w));
    if (option === 'address') return receive(w);
    if (option === 'balance') return checkBalances(w);
    if (option === 'history') return showHistory(w);
    if (option === 'send') return send(w);
    if (['encrypt', 'decrypt', 'stealth', 'claim'].includes(option)) return privacyAction(option);
    if (app.demo) return previewOnly(option);
    if (option === 'call') return send(w, true);
    if (option === 'sign') {
      const message = await ask('sign with ' + w.name, 'message', { exact: true, multiline: true });
      return review({ kind: 'sign', wallet: w.name, chain: w.chain, address: w.address, message });
    }
    if (option === 'tokens') {
      const list = ch.family === 'evm' ? (await ask('ERC-20 tokens', 'comma-separated contract addresses')).split(',').map(s => s.trim()).filter(Boolean) : [];
      busy('checking tokens');
      app.tokens.delete(w.name);
      const res = await client.getWalletTokens(w.name, list);
      app.tokens.set(w.name, res);
      if (res.unavailable_programs?.length) return info('partial token balances', 'one solana token program could not be queried. choose check tokens to retry.');
      notify(res.tokens.length + ' tokens returned');
    }
    if (option === 'archive') return archive(w);
  }

  async function saveSecret(existing, accessOnly = false, kind = existing?.kind || 'secret') {
    if (app.demo) return previewOnly('store a secret');
    const name = existing?.name || normalizeSlotName(await ask('new secret / name', 'for example deploy_token'));
    if (!existing && [...app.wallets, ...app.secrets].some(o => o.name === name)) {
      throw new Error('name already in use. select the existing item to edit it.');
    }
    const codes = Object.keys(policies);
    const policy = await pick('access / ' + name, codes.map(key => prop(key, key, policies[key])),
      '', Math.max(0, codes.indexOf(existing?.policy)));
    const value = accessOnly ? null : await ask('value / ' + name, 'input is hidden', {
      mask: true, multiline: true, description: kind === 'env' ? 'paste one NAME=value pair per line. ' + policies[policy] : policies[policy]
    });
    const env = kind === 'env' && !accessOnly ? parseEnvValues(value) : null;
    if (!await confirm(existing ? 'update secret' : 'new secret', [['name', name], ['access', policy], ['variables', env && Object.keys(env).join(', ')]],
      'save', policies[policy])) return;
    busy('saving encrypted value');
    const prior = existing && await client.getSecret(name, { callerRole: 'owner' });
    if (existing && (!prior || prior.kind === 'wallet' || prior.rev !== existing.rev)) throw new Error('record changed. refresh to review the latest version.');
    await client.putSecret({
      name, policy, value: accessOnly ? prior.value : value, expectedRev: existing?.rev ?? 0,
      kind, env: env || prior?.env, extra: prior?.extra, tags: prior?.tags, description: prior?.description
    });
    await refresh(false, false);
    open('secrets', name);
    notify('saved ' + name);
  }

  async function secretMenu(o) {
    const option = await pick(o.name, [
      prop('access', 'change access', o.policy),
      prop('replace', 'replace value', 'masked entry'),
      prop('reveal', 'reveal for 20 seconds', 'visible on this screen', true),
      prop('archive', 'archive secret', 'clear stored value', true)
    ], policies[o.policy]);
    if (app.demo) return previewOnly('secret values');
    if (option === 'archive') return archive(o);
    if (option === 'reveal') {
      if (!await confirm('reveal ' + o.name, [], 'reveal', 'anyone viewing or recording this screen will see the value. press esc to hide it.')) return;
      busy('opening secret');
      const full = await client.getSecret(o.name, { callerRole: 'owner' });
      if (!full || full.kind === 'wallet' || full.rev !== o.rev) throw new Error('record changed. refresh first.');
      const rows = (full.env ? Object.entries(full.env) : [['value', full.value]]).filter(([, value]) => exists(value));
      return info(o.name + ' / hides after 20s', rows.length ? '' : 'empty value', rows, 20000);
    }
    return saveSecret(o, option === 'access');
  }

  async function legacyRecordMenu(o, upgradeCircle) {
    if (app.demo) return previewOnly('legacy vault record');
    const metaOwner = app.status?.meta?.owner || '';
    if (metaOwner && client?.signer?.address && metaOwner !== client.signer.address) {
      throw new Error('only the original circle owner can migrate legacy vault records');
    }
    const ver = app.status?.meta?.version || '';
    const outdated = isOutdatedCircleVersion(ver);
    const choice = await pick('legacy ' + (o.kind || 'record') + ' / ' + o.name, [
      outdated
        ? prop('upgrade', 'upgrade circle program first (/upgrade)', (ver || 'v1.2') + ' -> ' + EXPECTED_WASM_VERSION)
        : prop('migrate', 'migrate to owner vault', 'review provenance and re-encrypt with owner vault key'),
      prop('inspect', 'inspect legacy metadata', 'read-only check (value stays hidden)'),
      prop('reveal', 'reveal legacy value for 20 seconds', 'visible on this screen', true)
    ], outdated
      ? 'upgrade the circle program to ' + EXPECTED_WASM_VERSION + ' before migrating this record.'
      : 're-encrypts this legacy record into your owner vault in place.');
    if (choice === 'upgrade') {
      if (typeof upgradeCircle === 'function') return upgradeCircle();
      return info('upgrade circle first', 'run /upgrade or octra upgrade from the shell, then open this record again to migrate it.');
    }
    if (choice === 'inspect') {
      busy('reading legacy record metadata');
      const legacy = await client.recoverLegacySecret(o.sid);
      if (!legacy || legacy.sid !== o.sid) throw new Error('legacy record not found. refresh first.');
      const nonOwner = Boolean(metaOwner && (legacy.author !== metaOwner || (legacy.last_editor && legacy.last_editor !== metaOwner)));
      const rows = [
        ['name', legacy.name],
        ['kind', legacy.kind],
        ['access', legacy.kind === 'wallet' ? 'owner-only' : legacy.policy],
        ['author', legacy.author || 'unknown'],
        ['last editor', legacy.last_editor || legacy.author || 'unknown'],
        ...(nonOwner ? [['provenance', 'WARNING: written or edited by non-owner member']] : []),
        ['chain', legacy.chain],
        ['address', legacy.address],
        ['rpc url', legacy.rpc_url],
        ['signer', legacy.kind === 'wallet' ? (legacy.has_signer ? 'yes (key hidden)' : 'watch only') : ''],
        ['variables', legacy.env_keys?.join(', ') || (legacy.env ? Object.keys(legacy.env).join(', ') : '')],
        ['revision', String(legacy.rev)]
      ];
      return info(
        'legacy record / ' + legacy.name,
        outdated
          ? 'upgrade the circle program with /upgrade first, then press enter here to migrate.'
          : 'press enter on this record and choose migrate to move it into your owner vault.',
        rows
      );
    }
    if (choice === 'reveal') {
      if (!await confirm('reveal legacy ' + o.name, [], 'reveal', 'anyone viewing or recording this screen will see the value. press esc to hide it.')) return;
      busy('opening legacy record');
      const legacy = await client.recoverLegacySecret(o.sid);
      if (!legacy || legacy.sid !== o.sid || legacy.rev !== o.rev) throw new Error('record changed. refresh first.');
      const rows = (legacy.env ? Object.entries(legacy.env) : [['value', legacy.value]]).filter(([, value]) => exists(value));
      return info(legacy.name + ' (legacy) / hides after 20s', rows.length ? '' : 'empty value', rows, 20000);
    }
    if (choice === 'migrate') {
      if (outdated) throw new Error('upgrade the circle program to ' + EXPECTED_WASM_VERSION + ' first (/upgrade)');
      busy('opening legacy record');
      const legacy = await client.recoverLegacySecret(o.sid);
      if (!legacy || legacy.sid !== o.sid || legacy.rev !== o.rev) throw new Error('record changed. refresh first.');
      if (legacy.kind === 'wallet' && legacy.value && legacy.chain && legacy.address) {
        const ch = normalizeChain(legacy.chain);
        const derived = deriveLegacyWalletAddress(legacy.chain, legacy.value);
        const storedAddr = String(legacy.address).trim();
        const matches = ch.family === 'evm'
          ? derived.toLowerCase() === storedAddr.toLowerCase()
          : derived === storedAddr;
        if (derived && !matches) {
          throw new Error(`legacy wallet key does not match stored address (${derived} !== ${legacy.address})`);
        }
      }
      const nonOwner = Boolean(metaOwner && (legacy.author !== metaOwner || (legacy.last_editor && legacy.last_editor !== metaOwner)));
      const effectiveRpcUrl = nonOwner ? '' : legacy.rpc_url;
      const envKeys = legacy.env_keys?.length ? legacy.env_keys : (legacy.env ? Object.keys(legacy.env) : []);
      const targetPolicy = legacy.kind === 'wallet' ? 'owner-only' : legacy.policy;
      const rows = [
        ['name', legacy.name],
        ['kind', legacy.kind],
        ['author', legacy.author || 'unknown'],
        ['last editor', legacy.last_editor || legacy.author || 'unknown'],
        ...(nonOwner ? [['provenance', 'WARNING: created or edited by non-owner member; custom RPC stripped']] : []),
        ['chain', legacy.chain],
        ['address', legacy.address],
        ...(legacy.rpc_url ? [['rpc url', nonOwner ? `(stripped: ${legacy.rpc_url})` : legacy.rpc_url]] : []),
        ...(envKeys.length ? [['variables', envKeys.join(', ')]] : []),
        ['access', targetPolicy],
        ['revision', `${legacy.rev} -> ${legacy.rev + 1}`]
      ];
      const migrateDesc = nonOwner
        ? 'WARNING: this legacy record was created or edited by another circle member. inspect it first and only migrate if you trust its contents. rotate credentials or move funds if other members held the old circle key.'
        : 're-encrypts this record in place with your owner vault key. if other members ever held the old circle key, rotate the credential or move funds to a fresh wallet.';
      if (!await confirm(
        (nonOwner ? 'migrate non-owner legacy ' : 'migrate legacy ') + legacy.kind,
        rows,
        'migrate to owner vault',
        migrateDesc,
        { review: true }
      )) return;
      busy('migrating ' + legacy.name + ' to owner vault');
      await client.putSecret({
        name: legacy.name,
        kind: legacy.kind,
        policy: targetPolicy,
        value: legacy.value,
        env: legacy.env,
        description: legacy.description,
        tags: legacy.tags,
        chain: legacy.chain,
        address: legacy.address,
        rpcUrl: effectiveRpcUrl,
        extra: legacy.extra,
        expectedRev: legacy.rev
      });
      app.balances.delete(legacy.name);
      app.balances.delete(o.name);
      app.tokens.delete(legacy.name);
      app.txHistory?.delete(legacy.name);
      await refresh(false, false);
      open(legacy.kind === 'wallet' ? 'wallets' : 'secrets', legacy.name);
      notify('migrated ' + legacy.name + ' to owner vault');
    }
  }

  return { checkBalances, receive, review, send, showHistory, addWallet, walletMenu, saveSecret, secretMenu, legacyRecordMenu, receipt, privacyAction };
}
