import { invalid, validator, parseList, option as prop, archiveSecret } from './ui-helpers.js';
import { names, chainName, policies, parseEnvValues, balance, encryptedBalanceText } from './workspace.js';
import { deriveLegacyWalletAddress, isPrimaryWalletAlias, normalizeChain } from './wallets.js';
import { normalizeSlotName, CIRCLE_RE } from './crypto.js';
import { pvacRequirementMessage, scanAllStealthOutputs, submitPvacAction } from './octra-privacy.js';
import { parseOctRaw } from './networks.js';
import { EXPECTED_WASM_VERSION, isOutdatedCircleVersion } from './agent-names.js';
import { errorMessage, AuthError, ProtocolError } from './errors.js';
export function walletOps(app, ui) {
  const { pick, ask, confirm, busy, client, refresh, saved, notify, info } = ui;
  const used = name => [...app.wallets, ...app.secrets].some(o => o.name === name);
  const invalidate = name => [app.balances, app.tokens, app.txHistory].forEach(cache => cache?.delete(name));
  async function sign({ name: wallet, chain, address }, message) {
    message ??= await ask('sign with ' + wallet, 'message', { exact: true, multiline: true });
    return ui.review({ kind: 'sign', wallet, chain, address, message });
  }
  async function addWallet(mode) {
    const modes = [
      prop('import', 'import a signing key', 'masked entry'),
      prop('new', 'generate a wallet', 'new signing key'),
      prop('watch', 'watch an address', 'view only')
    ];
    mode ||= await pick('add wallet', modes);
    const chains = Object.keys(names).filter(id => mode === 'watch' || id !== 'btc');
    const choices = chains.map(id => prop(id, chainName(id), normalizeChain(id).unit));
    const chain = await pick('add wallet · network', choices);
    if (app.demo) return ui.previewOnly('add wallet');
    const name = normalizeSlotName(await ask('add wallet / name', 'a unique name', { description: chainName(chain) }));
    if (isPrimaryWalletAlias(name) || used(name)) invalid('name already in use. choose another name for this wallet.');
    const data = { name, chain };
    if (mode === 'watch') data.address = await ask('address to watch', chainName(chain));
    if (mode === 'import') {
      const description = 'use the key for ' + chainName(chain) + '. it will be stored encrypted in this circle.';
      data.secretInput = await ask('import signing key', 'input is hidden', { mask: true, description });
    }
    const fields = { name, network: chainName(chain), access: mode === 'watch' ? 'watch only' : 'signer', address: data.address };
    if (!(await confirm('add wallet', Object.entries(fields), mode === 'new' ? 'generate' : mode))) return;
    busy('saving wallet');
    const method = { watch: 'addWatchWallet', new: 'createWallet', import: 'importWallet' }[mode];
    return saved('wallet added', 'wallets', (await client[method](data)).name || name);
  }
  async function archive(o) {
    if (o.is_primary) return;
    if (app.demo) return ui.previewOnly('archive');
    const signer = o.kind === 'wallet' && o.has_signer !== false;
    const warning = signer
      ? 'archiving removes the stored signing key. make sure you have an independent backup first.'
      : 'archiving clears the stored value and removes it from this list.';
    if (!(await confirm('archive ' + o.name, Object.entries({ name: o.name, address: o.address }), 'archive', warning))) return;
    if (signer && (await ask('confirm wallet name', o.name)) !== o.name) invalid('name mismatch. no changes made.');
    busy('archiving ' + o.name);
    await client.putSecret(archiveSecret(o));
    invalidate(o.name);
    return saved('archived ' + o.name);
  }
  async function walletMenu(w) {
    const [ch, signer] = [normalizeChain(w.chain), w.has_signer !== false];
    const choices = [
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
    ].filter(Boolean);
    const access = w.is_primary ? 'primary' : signer ? 'signer' : 'watch only';
    const option = await pick(w.name + ' / ' + chainName(w.chain), choices, access);
    const read = { address: ui.receive, balance: ui.checkBalances, history: ui.showHistory, send: ui.send };
    if (Object.hasOwn(read, option)) return read[option](w);
    if (['encrypt', 'decrypt', 'stealth', 'claim'].includes(option)) return privacyAction(option);
    if (app.demo) return ui.previewOnly(option);
    if (option === 'call') return ui.send(w, true);
    if (option === 'sign') return sign(w);
    if (option === 'tokens') {
      const list = ch.family === 'evm' ? parseList(await ask('ERC-20 tokens', 'comma-separated contract addresses')) : [];
      busy('checking tokens');
      app.tokens.delete(w.name);
      const res = await client.getWalletTokens(w.name, list);
      app.tokens.set(w.name, res);
      if (res.unavailable_programs?.length)
        return info('partial token balances', 'one solana token program could not be queried. choose check tokens to retry.');
      notify(res.tokens.length + ' tokens returned');
    }
    if (option === 'archive') return archive(w);
  }
  async function saveSecret(existing, accessOnly = false, kind = existing?.kind || 'secret') {
    if (app.demo) return ui.previewOnly('store a secret');
    const name = existing?.name || normalizeSlotName(await ask('new secret / name', 'for example deploy_token'));
    if (!existing && used(name)) invalid('name already in use. select the existing item to edit it.');
    const codes = Object.keys(policies);
    const choices = codes.map(k => prop(k, k, policies[k]));
    const policy = await pick('access · ' + name, choices, '', Math.max(0, codes.indexOf(existing?.policy)));
    const description = (kind === 'env' ? 'paste one NAME=value pair per line. ' : '') + policies[policy];
    const input = { mask: true, multiline: true, description };
    const value = accessOnly ? null : await ask('value · ' + name, 'input is hidden', input);
    const env = kind === 'env' && !accessOnly ? parseEnvValues(value) : null;
    const rows = Object.entries({ name, access: policy, variables: env && Object.keys(env).join(', ') });
    if (!(await confirm(existing ? 'update secret' : 'new secret', rows, 'save', policies[policy]))) return;
    busy('saving encrypted value');
    const prior = existing && (await client.getSecret(name, { callerRole: 'owner' }));
    if (existing && (!prior || prior.kind === 'wallet' || prior.rev !== existing.rev))
      invalid('record changed. refresh to review the latest version.', ProtocolError);
    const { extra, tags, description: desc, rev: expectedRev = 0 } = prior || {};
    const fields = { name, policy, expectedRev, kind, extra, tags, description: desc, env: env || prior?.env };
    await client.putSecret({ ...fields, value: accessOnly ? prior.value : value });
    return saved('saved ' + name, 'secrets', name);
  }
  async function secretMenu(o) {
    const choices = [
      prop('access', 'change access', o.policy),
      prop('replace', 'replace value', 'masked entry'),
      prop('reveal', 'reveal for 20 seconds', 'visible on this screen', true),
      prop('archive', 'archive secret', 'clear stored value', true)
    ];
    const option = await pick(o.name, choices, policies[o.policy]);
    if (app.demo) return ui.previewOnly('secret values');
    if (option === 'archive') return archive(o);
    return option === 'reveal' ? ui.revealSecret(o) : saveSecret(o, option === 'access');
  }
  async function legacyRecordMenu(o, upgradeCircle) {
    if (app.demo) return ui.previewOnly('legacy vault record');
    const meta = app.status?.meta?.owner && app.status?.meta?.version ? app.status.meta : (await client.getStatus())?.meta;
    const { owner, version } = meta || {};
    if (!owner || !version) invalid('circle metadata unavailable. refresh before migrating legacy records.', ProtocolError);
    if (client.signer.address !== owner) invalid('only the original circle owner can migrate legacy vault records', AuthError);
    const old = isOutdatedCircleVersion(version);
    const first = old
      ? prop('upgrade', 'upgrade circle first', EXPECTED_WASM_VERSION)
      : prop('migrate', 'migrate to owner vault');
    const opts = [first, prop('inspect', 'inspect metadata'), prop('reveal', 'reveal for 20 seconds', 'visible here', true)];
    const choice = await pick('legacy · ' + o.name, opts);
    if (choice === 'upgrade') return upgradeCircle();
    if (choice === 'reveal') return ui.revealSecret(o, true);
    const record = await client.recoverLegacySecret(o.sid);
    if (!record || record.sid !== o.sid || record.rev !== o.rev) invalid('record changed. refresh first.', ProtocolError);
    const { name, chain, address, kind, value, author, last_editor, rev, rpc_url, env, extra, tags, description } = record;
    const foreign = owner && (author !== owner || (last_editor && last_editor !== owner));
    const [policy, rpcUrl] = [kind === 'wallet' ? 'owner-only' : record.policy, foreign ? '' : rpc_url];
    const fields = { name, kind, author, last_editor, chain, address, access: policy, revision: rev, 'rpc url': rpcUrl };
    const rows = Object.entries({ ...fields, variables: Object.keys(env || {}).join(', ') });
    const warning = foreign ? 'non-owner edits. custom RPC stripped. inspect provenance first. ' : '';
    if (choice === 'inspect') return info('legacy record · ' + name, warning, rows);
    if (old || choice !== 'migrate') invalid('upgrade the circle program first (/upgrade)');
    if (kind === 'wallet' && value) {
      const derived = deriveLegacyWalletAddress(chain, value);
      const compare = a => (normalizeChain(chain).family === 'evm' ? a.toLowerCase() : a);
      if (!derived || !address || compare(derived) !== compare(address))
        invalid('legacy wallet key does not match stored address', ProtocolError);
    }
    const title = foreign ? 'migrate non-owner legacy ' : 'migrate legacy ';
    const desc = warning + 'rotate credentials or move funds if others held the old circle key.';
    if (!(await confirm(title + kind, rows, 'migrate to owner vault', desc, { review: true }))) return;
    const data = { name, kind, policy, value, env, description, tags, chain, address, rpcUrl, extra, expectedRev: rev };
    await client.putSecret(data);
    invalidate(name);
    return saved('migrated ' + name + ' to owner vault', kind === 'wallet' ? 'wallets' : 'secrets', name);
  }
  async function privacyAction(op, rest = '') {
    const primary = app.wallets.find(w => w.is_primary);
    if (!primary) invalid('primary octra wallet unavailable');
    if (app.demo) return ui.previewOnly(op);
    if (op === 'claim') {
      busy('scanning incoming stealth outputs');
      const scan = await scanAllStealthOutputs(({ beforeId }) => client.scanStealthOutputs({ beforeId }));
      app.stealthOutputs = scan.claimable;
      const rows = scan.claimable.map(o => ['#' + o.id, o.amount + ' OCT · ' + (o.sender || 'unknown sender')]);
      const incomplete = scan.has_more ? 'scan incomplete, more outputs remain' : 'no unclaimed stealth transfers';
      const status = rows.length ? pvacRequirementMessage('claim') + (scan.has_more ? ' (scan incomplete)' : '') : incomplete;
      return info('stealth outputs / claim', status, [['scanned', scan.scanned], ...rows]);
    }
    const args = rest.trim().split(/\s+/).filter(Boolean);
    let recipient = op === 'stealth' ? args.find(s => CIRCLE_RE.test(s)) || '' : '';
    if (recipient) args.splice(args.indexOf(recipient), 1);
    if (args.length > 1) invalid('invalid amount or recipient');
    const validate = validator(v => (BigInt(parseOctRaw(v, false)) > 0n ? '' : 'enter a positive OCT amount'));
    let amount = args[0];
    if (amount && validate(amount)) invalid(validate(amount));
    const enc = await client.getEncryptedBalance?.().catch(err => (notify(errorMessage(err), true), null));
    const available = enc?.ok === true;
    const encrypted_status = available ? enc.status : 'unavailable';
    if (app.status) Object.assign(app.status, { encrypted_status, encrypted_balance: available ? enc.encrypted_balance : null });
    const bridge = process.env.OCTRA_PVAC_URL?.trim();
    const { address } = primary;
    const fields = { address, 'public balance': balance(app, primary) || 'unknown' };
    fields['encrypted balance'] = available ? encryptedBalanceText(app) : 'unavailable';
    fields['PVAC key onchain'] = !available ? 'unavailable' : enc.has_pvac_pubkey ? 'registered' : 'not registered';
    if (!bridge) return info('octra privacy / ' + op, pvacRequirementMessage(op), Object.entries(fields));
    const valid = v => (CIRCLE_RE.test(v) ? '' : 'enter a valid oct... address');
    if (op === 'stealth' && !recipient) recipient = await ask('stealth · recipient address', 'oct...', { validate: valid });
    amount ||= await ask(op + ' · amount in OCT', '1.0', { validate });
    if (validate(amount)) invalid(validate(amount));
    const rows = Object.entries({ ...fields, recipient, amount: amount + ' OCT', 'pvac engine': bridge });
    if (!(await confirm('confirm ' + op, rows, 'submit ' + op, '', { review: true }))) return;
    const result = await submitPvacAction(bridge, op, { address, amount, ...(recipient ? { to: recipient } : {}) });
    await refresh(false, false);
    ui.feed?.('octra', op + ' ' + amount + ' OCT · ' + (result.tx_hash || ''));
    return ui.receipt(op + ' submitted', result);
  }
  return { sign, addWallet, walletMenu, saveSecret, secretMenu, legacyRecordMenu, privacyAction };
}
