import './pvac-wasm.js';
import { invalid, validator, parseList, option as prop, archiveSecret } from './ui-helpers.js';
import {
  names,
  chainName,
  policies,
  parseEnvValues,
  balance,
  encryptedBalanceText,
  invalidateWalletCaches,
  setWalletCache
} from './workspace.js';
import { deriveLegacyWalletAddress, isPrimaryWalletAlias, normalizeChain } from './wallets.js';
import { parseStoredSecretValue } from './wallets-tx.js';
import { evmAddressFromPriv, parsePrivHex32, parseSolanaSecret } from './chains.js';
import { b58Encode, CIRCLE_RE, normalizeSlotName, normalizeWallet } from './crypto.js';
import { useAndWipe } from './crypto-kdf.js';
import { copySingleFieldToClipboard } from './recovery.js';
import { pvacRequirementMessage, scanAllStealthOutputs, submitPvacAction } from './octra-privacy.js';
import { parseOctRaw } from './networks.js';
import { EXPECTED_WASM_VERSION, isOutdatedCircleVersion } from './agent-names.js';
import { errorMessage, AuthError, ProtocolError } from './errors.js';
export async function extractExportableWalletKey(client, w) {
  if (!w || w.has_signer === false) invalid('watch-only wallets have no stored private key');
  const ch = normalizeChain(w.chain);
  if (w.is_primary) {
    const raw = String(client?.signer?.privB64 || '').trim();
    if (!raw) invalid('primary wallet signing key unavailable');
    const norm = normalizeWallet({ private_key: raw });
    if (w.address && norm.address !== w.address) invalid('primary wallet key does not match address', ProtocolError);
    return { secret: norm.private_key, format: 'octra private key (base64)' };
  }
  const full = await client.getSecret(w.name, { callerRole: 'owner' });
  if (!full || full.kind !== 'wallet' || full.archived || !String(full.value || '').trim())
    invalid('wallet signing key unavailable', ProtocolError);
  const sec = parseStoredSecretValue(full.value);
  if (ch.family === 'octra') {
    const norm = normalizeWallet({ private_key: sec.private_key || sec.raw || '', public_key: sec.public_key });
    if (w.address && norm.address !== w.address) invalid('wallet key does not match stored address', ProtocolError);
    return { secret: norm.private_key, format: 'octra private key (base64)' };
  }
  if (ch.family === 'evm') {
    const hex = useAndWipe(parsePrivHex32(sec.private_key_hex || sec.raw || ''), priv32 => {
      if (w.address && evmAddressFromPriv(priv32).toLowerCase() !== w.address.toLowerCase())
        invalid('wallet key does not match stored address', ProtocolError);
      return '0x' + priv32.toString('hex');
    });
    return { secret: hex, format: 'evm private key (0x hex)' };
  }
  if (ch.family === 'solana') {
    const parsed = parseSolanaSecret(sec.keypair_b64 || sec.raw || '');
    try {
      if (w.address && parsed.address !== w.address) invalid('wallet key does not match stored address', ProtocolError);
      return { secret: b58Encode(parsed.keypair64), format: 'solana 64-byte keypair (base58)' };
    } finally {
      parsed.seed32.fill(0);
      parsed.keypair64.fill(0);
    }
  }
  invalid('private key export is supported for octra, evm, and solana signing wallets');
}
export function walletOps(app, ui) {
  const { pick, ask, confirm, busy, client, refresh, saved, notify, info } = ui;
  const used = name => [...app.wallets, ...app.secrets].some(o => o.name === name);
  const invalidate = target => invalidateWalletCaches(app, typeof target === 'string' ? { name: target } : target);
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
    const where = app.workspaceMode === 'local' ? 'encrypted on this device (0 OCT)' : 'encrypted in this circle (paid write)';
    if (mode === 'import') {
      const description = 'use the key for ' + chainName(chain) + '. it will be stored ' + where + '.';
      data.secretInput = await ask('import signing key', 'input is hidden', { mask: true, description });
    }
    const fields = {
      name,
      network: chainName(chain),
      access: mode === 'watch' ? 'watch only' : 'signer',
      storage: where,
      address: data.address
    };
    if (!(await confirm('add wallet', Object.entries(fields), mode === 'new' ? 'generate' : mode))) return;
    busy('saving wallet');
    const method = { watch: 'addWatchWallet', new: 'createWallet', import: 'importWallet' }[mode];
    const savedWallet = await client[method](data);
    const savedName = savedWallet.name || name;
    invalidate({ name: savedName, chain, address: savedWallet.address || data.address || '' });
    const tip = app.workspaceMode === 'local' && !app.localBackupTipShown;
    if (tip) app.localBackupTipShown = true;
    return saved(tip ? 'saved on this device only, back up in 8 settings or /backup' : 'wallet added', 'wallets', savedName);
  }
  async function archive(o) {
    if (o.is_primary) return;
    if (app.demo) return ui.previewOnly('archive');
    const isWallet = o.kind === 'wallet';
    const signer = isWallet && o.has_signer !== false;
    const title = isWallet ? (signer ? 'remove signing key · ' : 'stop watching · ') + o.name : 'archive ' + o.name;
    const verb = isWallet ? (signer ? 'remove key' : 'stop watching') : 'archive';
    const warning = signer
      ? 'removing clears the stored signing key from this workspace. make sure you have an independent backup first.'
      : isWallet
        ? 'removes this watched address from your wallets list. no keys or funds are affected.'
        : 'archiving clears the stored value and removes it from this list.';
    if (!(await confirm(title, Object.entries({ name: o.name, address: o.address }), verb, warning))) return;
    if (signer && (await ask('confirm wallet name', o.name)) !== o.name) invalid('name mismatch. no changes made.');
    busy(isWallet ? (signer ? 'removing signing key ' : 'removing watched wallet ') + o.name : 'archiving ' + o.name);
    await client.putSecret(archiveSecret(o));
    invalidate(o);
    return saved(isWallet ? (signer ? 'removed signing key ' : 'stopped watching ') + o.name : 'archived ' + o.name);
  }
  async function exportWalletKey(w) {
    if (w.has_signer === false) invalid('watch-only wallets have no stored private key');
    if (app.demo) return ui.previewOnly('export private key');
    const warning =
      'anyone with this private key controls all funds in this wallet. reveal only in private and never share it with agents or chat.';
    const rows = Object.entries({ wallet: w.name, network: chainName(w.chain), address: w.address });
    if (!(await confirm('export private key / ' + w.name, rows, 'export private key', warning, { review: true }))) return;
    const choices = [
      prop('reveal', 'reveal for 20 seconds', 'auto-hides on this screen', true),
      prop('copy', 'copy to clipboard', 'clear clipboard after pasting', true)
    ];
    const mode = await pick('export private key / ' + w.name, choices, 'never paste private keys into chat or agent prompts.');
    if (mode !== 'reveal' && mode !== 'copy') return;
    busy('loading signing key');
    const { secret, format } = await extractExportableWalletKey(client, w);
    busy('');
    if (mode === 'copy') {
      const res = (ui.copyField || copySingleFieldToClipboard)(secret);
      if (!res.ok) return notify(res.error || 'clipboard unavailable', true);
      return notify('copied ' + w.name + ' key · clear clipboard after pasting');
    }
    const fields = [
      ['network', chainName(w.chain)],
      ['address', w.address],
      ['format', format],
      ['private key', secret]
    ];
    return info(
      w.name + ' private key / hides after 20s',
      'press esc to hide immediately. never share with agents or chat.',
      fields,
      20000
    );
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
      signer && prop('export_key', 'export private key', 'reveal or copy secret key', true),
      !w.is_primary &&
        prop(
          'archive',
          signer ? 'remove signing key' : 'stop watching address',
          signer ? 'clears stored private key' : 'removes watched address',
          true
        )
    ].filter(Boolean);
    const access = w.is_primary ? 'primary' : signer ? 'signer' : 'watch only';
    const option = await pick(w.name + ' / ' + chainName(w.chain), choices, access);
    const read = { address: ui.receive, balance: ui.checkBalances, history: ui.showHistory, send: ui.send };
    if (Object.hasOwn(read, option)) return read[option](w);
    if (['encrypt', 'decrypt', 'stealth', 'claim'].includes(option)) return privacyAction(option);
    if (option === 'export_key') return exportWalletKey(w);
    if (app.demo) return ui.previewOnly(option);
    if (option === 'call') return ui.send(w, true);
    if (option === 'sign') return sign(w);
    if (option === 'tokens') {
      const list = ch.family === 'evm' ? parseList(await ask('ERC-20 tokens', 'comma-separated contract addresses')) : [];
      busy('checking tokens');
      const res = await client.getWalletTokens(w.name, list);
      setWalletCache(app, app.tokens, w, res);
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
    const where = app.workspaceMode === 'local' ? 'encrypted on this device (0 OCT)' : 'encrypted in this circle (paid write)';
    const description =
      (kind === 'env' ? 'paste one NAME=value pair per line. ' : '') + policies[policy] + ' stored ' + where + '.';
    const input = { mask: true, multiline: true, description };
    const value = accessOnly ? null : await ask('value · ' + name, 'input is hidden', input);
    const env = kind === 'env' && !accessOnly ? parseEnvValues(value) : null;
    const rows = Object.entries({ name, access: policy, storage: where, variables: env && Object.keys(env).join(', ') });
    if (!(await confirm(existing ? 'update secret' : 'new secret', rows, 'save', policies[policy]))) return;
    busy('saving encrypted value');
    const prior = existing && (await client.getSecret(name, { callerRole: 'owner' }));
    if (existing && (!prior || prior.kind === 'wallet' || prior.rev !== existing.rev))
      invalid('record changed. refresh to review the latest version.', ProtocolError);
    const { extra, tags, description: desc, rev: expectedRev = 0 } = prior || {};
    const fields = { name, policy, expectedRev, kind, extra, tags, description: desc, env: env || prior?.env };
    await client.putSecret({ ...fields, value: accessOnly ? prior.value : value });
    const tip = app.workspaceMode === 'local' && !app.localBackupTipShown;
    if (tip) app.localBackupTipShown = true;
    return saved(tip ? 'saved on this device only, back up in 8 settings or /backup' : 'saved ' + name, 'secrets', name);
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
    busy('reading legacy record');
    const record = await client.recoverLegacySecret(o.sid);
    busy('');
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
    busy('migrating legacy record');
    const data = { name, kind, policy, value, env, description, tags, chain, address, rpcUrl, extra, expectedRev: rev };
    await client.putSecret(data);
    invalidate(o);
    return saved('migrated ' + name + ' to owner vault', kind === 'wallet' ? 'wallets' : 'secrets', name);
  }
  async function privacyAction(op, rest = '') {
    const primary = app.wallets.find(w => w.is_primary);
    if (!primary) invalid('primary octra wallet unavailable');
    if (app.demo) return ui.previewOnly(op);
    const bridge = process.env.OCTRA_PVAC_URL?.trim();
    const nativeReady =
      !bridge && typeof client.preparePrivacyAction === 'function' && typeof client.executePrivacyAction === 'function';
    if (op === 'claim') {
      busy('scanning incoming stealth outputs');
      const scan = await scanAllStealthOutputs(({ beforeId }) => client.scanStealthOutputs({ beforeId }));
      app.stealthOutputs = scan.claimable;
      const rows = scan.claimable.map(o => ['#' + o.id, o.amount + ' OCT · ' + (o.sender || 'unknown sender')]);
      if (!rows.length) {
        const empty = scan.has_more ? 'scan incomplete, more outputs remain' : 'no unclaimed stealth transfers';
        return info('stealth outputs / claim', empty, [['scanned', scan.scanned]]);
      }
      if (!nativeReady) {
        const status = pvacRequirementMessage('claim') + (scan.has_more ? ' (scan incomplete)' : '');
        return info('stealth outputs / claim', status, [['scanned', scan.scanned], ...rows]);
      }
      let outputId = 0;
      const idArg = rest.trim().replace(/^#/, '');
      if (idArg) {
        if (!/^[1-9]\d*$/.test(idArg) || !Number.isSafeInteger(Number(idArg)))
          invalid('stealth output ID must be a positive integer');
        outputId = Number(idArg);
      } else if (scan.claimable.length > 1) {
        const choices = [
          prop(0, 'claim all (' + scan.claimable.length + ' outputs)', 'up to balance layer capacity'),
          ...scan.claimable.map(o =>
            prop(Number(o.id), 'claim #' + o.id + ' (' + o.amount + ' OCT)', o.sender || 'unknown sender')
          )
        ];
        outputId = await pick('stealth outputs / claim', choices, scan.scanned + ' scanned');
      }
      busy('preparing stealth claim');
      return ui.review({ kind: 'privacy', ...(await client.preparePrivacyAction({ op: 'claim', outputId })) });
    }
    const args = rest.trim().split(/\s+/).filter(Boolean);
    let recipient = op === 'stealth' ? args.find(s => CIRCLE_RE.test(s) || !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(s)) || '' : '';
    if (recipient) args.splice(args.indexOf(recipient), 1);
    if (args.length > 1) invalid('invalid amount or recipient');
    const validate = validator(v => (BigInt(parseOctRaw(v, false)) > 0n ? '' : 'enter a positive OCT amount'));
    let amount = args[0];
    if (amount && validate(amount)) invalid(validate(amount));
    busy('checking encrypted balance');
    const enc = await client.getEncryptedBalance?.().catch(err => (notify(errorMessage(err), true), null));
    busy('');
    const available = enc?.ok === true;
    const encrypted_status = available ? enc.status : 'unavailable';
    if (app.status) Object.assign(app.status, { encrypted_status, encrypted_balance: available ? enc.encrypted_balance : null });
    const { address } = primary;
    const fields = { address, 'public balance': balance(app, primary) || 'unknown' };
    fields['encrypted balance'] = available ? encryptedBalanceText(app) : 'unavailable';
    fields['PVAC key onchain'] = !available ? 'unavailable' : enc.has_pvac_pubkey ? 'registered' : 'not registered';
    if (!bridge && !nativeReady) return info('octra privacy / ' + op, pvacRequirementMessage(op), Object.entries(fields));
    const validTarget = v =>
      nativeReady
        ? v.trim()
          ? ''
          : 'enter oct... address, wallet, or handle'
        : CIRCLE_RE.test(v)
          ? ''
          : 'enter a valid oct... address';
    if (op === 'stealth' && !recipient)
      recipient = await ask('stealth · recipient', 'oct..., wallet, or member', { validate: validTarget });
    amount ||= await ask(op + ' · amount in OCT', '1.0', { validate });
    if (validate(amount)) invalid(validate(amount));
    if (nativeReady) {
      busy('preparing ' + op);
      const prepared = await client.preparePrivacyAction({ op, amount, ...(recipient ? { to: recipient } : {}) });
      return ui.review({ kind: 'privacy', ...prepared });
    }
    const rows = Object.entries({ ...fields, recipient, amount: amount + ' OCT', 'pvac engine': bridge });
    if (!(await confirm('confirm ' + op, rows, 'submit ' + op, '', { review: true }))) return;
    const result = await submitPvacAction(bridge, op, { address, amount, ...(recipient ? { to: recipient } : {}) });
    await refresh(false, false);
    ui.feed?.('octra', op + ' ' + amount + ' OCT · ' + (result.tx_hash || ''));
    return ui.receipt(op + ' submitted', result);
  }
  return { sign, addWallet, walletMenu, saveSecret, secretMenu, legacyRecordMenu, privacyAction };
}
