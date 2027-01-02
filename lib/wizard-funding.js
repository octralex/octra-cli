import { setTimeout as delay } from 'node:timers/promises';
import { isPresent, labels, invalid, validator, wipeEvm, option, reviewOption, redactError } from './ui-helpers.js';
import { portalWait } from './portal.js';
import { parseOctRaw, formatOctRaw } from './networks.js';
import { fetchOctPrice, formatOctUsd } from './octra-price.js';
import { ProtocolError, ValidationError, errorMessage, BridgeError } from './errors.js';
import { copySingleFieldToClipboard } from './recovery.js';
import * as onboarding from './onboarding.js';
import { OCTRA_BRIDGE_CONTRACTS } from './octra-docs.js';
import { formatDecimalUnits } from './chains.js';
import { verifyRpcNetwork } from './wizard-finish.js';
const raw = v => BigInt(parseOctRaw(v, false));
const copy = value => {
  const r = copySingleFieldToClipboard(value);
  return r.ok ? 'address copied' : 'clipboard unavailable: ' + r.error;
};
const snapshot = (run, label, address) => run(label, () => onboarding.fetchEthereumFundingSnapshot({ address }));
const watch = hint => option('wait', 'watch for OCT', hint);
const pause = hint => option('pause', 'pause setup', hint);
const back = option('back', 'back to funding');
const help = option('help', 'ask an agent for setup help', 'review what the provider receives');
export async function waitForFunding(ctx, address, minimum, forceMenu = false) {
  const { net, rpc, interactive, sessionEvm, menu, run, say, version, step } = ctx;
  const [mainnet, network] = [net.id === 'mainnet', net.id];
  const [min, rec] = [formatOctRaw(minimum), net.recommended_fund_oct];
  const recommended = raw(rec) > minimum ? rec : min;
  async function readBalance() {
    const res = await rpc.call('octra_balance', [address], 2);
    if (res.error && res.error.code !== 100) throw new ProtocolError(res.error.message || 'balance unavailable');
    return BigInt(res.result?.balance_raw || 0);
  }
  const pollFn = () =>
    readBalance()
      .then(value => ({ done: value >= minimum, value, status: formatOctRaw(value) + ' / ' + min + ' OCT · checking every 3s' }))
      .catch(err => ({ status: 'balance unavailable · retrying: ' + errorMessage(err) }));
  await verifyRpcNetwork(rpc, net);
  const initial = await run('checking wallet balance', pollFn);
  if (!forceMenu && initial.done) return initial.value;
  const priceUsd = mainnet ? (await fetchOctPrice({ network: 'mainnet', rpc }))?.priceUsd || null : null;
  const minUsd = priceUsd ? formatOctUsd(min, priceUsd) : '';
  const recUsd = priceUsd ? formatOctUsd(recommended, priceUsd) : '';
  const fields = {
    network: net.label,
    'octra address': address,
    'minimum required': min + ' OCT' + (minUsd ? ` (${minUsd})` : ''),
    recommended: recommended + ' OCT' + (recUsd ? ` (${recUsd})` : '')
  };
  if (mainnet) Object.assign(fields, { 'bridge app': net.docs.bridge, 'sending guide': net.docs.send });
  const fundingNote =
    recommended +
    ' OCT leaves comfortable headroom for ongoing encrypted notes, handoffs, and PVAC privacy ops. setup unlocks as soon as the exact minimum arrives.';
  if (!interactive) {
    say('fund your octra wallet');
    for (const [k, v] of Object.entries(fields)) say(k + ' · ' + v);
    say('review fees before deployment. ctrl+c pauses setup.');
    let last = '';
    for (;;) {
      const { done, value, status } = await pollFn();
      if (done) return value;
      if (status !== last) say(status);
      last = status;
      await delay(3000);
    }
  }
  let note = '';
  const assistant = info => ctx.help(address, min, recommended, info);
  for (;;) {
    const prior = sessionEvm.record;
    if (mainnet && prior) fields['prior bridge'] = prior.amount + ' wOCT · ' + (prior.hash || 'unconfirmed');
    const transfer = labels({ bridge: mainnet && 'bridge wOCT from ethereum', copy: 'copy octra address' });
    const rest = [help, option('back', 'back'), pause('wallet stays saved locally, resume anytime')];
    const choices = [watch('check every 3s'), ...transfer, ...rest];
    const hint = mainnet ? 'check prior payments before sending more.' : 'only send OCT for the selected network.';
    const action = await menu(step(5, 'fund your octra wallet'), choices, fields, note || hint, [fundingNote]);
    note = '';
    if (action === 'back') return null;
    if (action === 'pause') invalid('setup paused before funding');
    if (action === 'copy') note = copy(address);
    else if (action === 'help') await assistant();
    else {
      const target = { address, minimum, recommended: raw(recommended), readBalance, assistant };
      if (action === 'bridge' && !(await bridgeMenu(ctx, target))) continue;
      const [title, hash] = [step(5, 'waiting for OCT arrival'), sessionEvm.record?.hash];
      if (mainnet && hash) fields['ethereum tx'] = 'https://etherscan.io/tx/' + hash;
      const page = { title, network, version, fields: Object.entries(fields), pollFn, allowBack: true };
      const funded = await portalWait({ ...page, initialStatus: initial.status });
      if (isPresent(funded)) return funded;
    }
  }
}
const { woct_address, ethereum_bridge_address } = OCTRA_BRIDGE_CONTRACTS;
const contracts = { 'wOCT contract': woct_address, 'bridge contract': ethereum_bridge_address };
const bridgeFields = (snap, address = snap?.address) => {
  const balances = { 'ETH balance': snap?.eth_balance, 'wOCT balance': snap?.woct_balance };
  return { 'ethereum wallet': address, ...balances, ...contracts };
};
async function bridgeMenu(ctx, target) {
  const [{ address, assistant }, { menu, run, net, sessionEvm, ask, secret }] = [target, ctx];
  if (net.id !== 'mainnet') throw new BridgeError('bridge requires mainnet');
  let [note, snap] = ['', null];
  const checkStatus = onboarding.fetchMainnetBridgeStatus;
  let live = await run('checking ethereum mainnet bridge status', checkStatus).catch(err => ((note = errorMessage(err)), null));
  for (;;) {
    const status = live ? (live.paused ? 'paused' : 'active') : 'unavailable';
    const destination = { 'target octra': address, 'bridge app': net.docs.bridge };
    const fields = { ...bridgeFields(snap), ...destination, status, 'daily limit left': live?.daily_remaining_woct };
    const checks = labels({ app: 'use bridge app and watch for OCT', check: 'check ethereum address' });
    const direct = option('direct', 'direct bridge with a private key', 'review burnToOctra before signing');
    const options = [...checks, direct, help, back];
    const action = await menu('ethereum mainnet · wOCT to OCT', options, fields, note);
    if (action === 'back') return false;
    if (action === 'app') return true;
    if (action === 'help') await assistant();
    if (action === 'check') {
      const validate = v => (/^0x[0-9a-f]{40}$/i.test(v) ? '' : 'enter a valid ethereum address');
      const eth = await ask('ethereum address', { validate });
      if (!eth) continue;
      try {
        [live, note] = [(snap = await snapshot(run, 'checking balances', eth)).bridge, eth];
      } catch (err) {
        note = errorMessage(err);
      }
    }
    if (action !== 'direct') continue;
    if (sessionEvm.record) {
      const choices = [option('cancel', 'return to funding'), reviewOption('again', 'i checked, start a new bridge')];
      const [previous, hint] = [sessionEvm.record.hash || 'unconfirmed', 'verify the earlier transaction to avoid paying twice.'];
      if ((await menu('previous bridge on record', choices, { previous }, hint)) !== 'again') return false;
    }
    if (!sessionEvm.priv32) {
      const parseKey = onboarding.parseEvmPrivateKeyForOnboarding;
      const validate = validator(value => (parseKey(value).priv32.fill(0), ''), redactError);
      const subtitle =
        'use the bridge app to keep your key in your wallet. this key stays in memory during setup. saving to the vault is optional.';
      const entry = { label: 'ethereum private key', validate, fields: Object.entries(fields), subtitle };
      const input = await secret('direct bridge · private key', entry);
      if (!input) continue;
      Object.assign(sessionEvm, parseKey(input));
    }
    return directBridge(ctx, target);
  }
}
async function directBridge(ctx, { address, minimum, recommended, readBalance, assistant }) {
  const { sessionEvm, run, menu } = ctx;
  let note = '';
  for (;;) {
    const report = describe => err => ((note += (note ? '\n' : '') + describe(err)), null);
    const snap = await snapshot(run, 'checking ethereum mainnet ETH and wOCT', sessionEvm.address).catch(report(redactError));
    const balance = (await readBalance().catch(report(errorMessage))) ?? 0n;
    const alreadyFunded = balance >= minimum;
    const [minRaw, recRaw] = [alreadyFunded ? 1n : minimum - balance, alreadyFunded ? raw('1') : recommended - balance];
    const minNeededOct = formatOctRaw(minRaw);
    const limit = snap
      ? [snap.woct_raw, snap.bridge.cap_per_tx_raw, snap.bridge.daily_remaining_raw].map(BigInt).reduce((a, b) => (a < b ? a : b))
      : 0n;
    const canBridge = snap && !snap.bridge.paused && limit >= minRaw && BigInt(snap.eth_raw) > 0n;
    const details = bridgeFields(snap, sessionEvm.address);
    const fields = { ...details, 'target octra': address, 'bridge limit': formatOctRaw(limit) + ' wOCT' };
    const review = canBridge && (alreadyFunded ? 'bridge extra wOCT' : 'review bridge amount');
    const actions = labels({ funded: alreadyFunded && 'continue setup now', review });
    const more = labels({ refresh: 'refresh balances', copy: 'copy ethereum address' });
    const choices = [...actions, ...more, help, back];
    const needed = snap?.bridge.paused ? 'bridge paused.' : minNeededOct + ' wOCT minimum plus ETH for gas.';
    const action = await menu('direct ethereum bridge', choices, fields, alreadyFunded ? 'setup target met.' : needed, [note]);
    note = '';
    if (action === 'funded') return true;
    if (action === 'back') return (wipeEvm(sessionEvm), false);
    if (action === 'copy') note = copy(sessionEvm.address);
    if (action === 'help') await assistant(sessionEvm.address + ' · ' + (snap?.woct_balance || 'unknown') + ' wOCT');
    if (action === 'review' && canBridge) {
      const params = { address, snap, alreadyFunded, limit, minRaw, minNeededOct, recRaw, recNeededOct: formatOctRaw(recRaw) };
      if ((note = await reviewBridge({ ...ctx, ...params })) === 'bridged') return true;
    }
  }
}
export async function reviewBridge(ctx) {
  const { menu, ask, run, address, net, sessionEvm, snap, alreadyFunded, limit, minRaw, minNeededOct, recRaw } = ctx;
  const { recNeededOct } = ctx;
  if (net.id !== 'mainnet') throw new BridgeError('bridge requires mainnet');
  const defWoct = limit >= recRaw ? recNeededOct : alreadyFunded ? formatOctRaw(limit) : minNeededOct;
  const subtitle = 'enter how much wOCT to burn on ethereum mainnet (6 decimals max).';
  const target = alreadyFunded ? 'already met' : recNeededOct + ' recommended · minimum ' + minNeededOct;
  const fieldsIn = { 'available wOCT': snap.woct_balance + ' wOCT', 'setup target': target, 'target octra': address };
  const validate = validator(value => {
    const a = raw(value);
    if (a < minRaw) return 'enter at least ' + minNeededOct + ' wOCT';
    return a > limit ? 'available now, including bridge limits, is ' + formatOctRaw(limit) + ' wOCT' : '';
  });
  const form = { subtitle, fields: Object.entries(fieldsIn), label: 'amount in wOCT' };
  const amtInput = await ask('bridge amount (wOCT -> OCT)', { ...form, defaultValue: defWoct, validate });
  if (amtInput === null) return '';
  let proposal;
  const transfer = { evmAddress: sessionEvm.address, octraRecipient: address, amountWoct: amtInput };
  try {
    proposal = await run('simulating burnToOctra on ethereum mainnet', () => onboarding.prepareWoctBridgeTx(transfer));
  } catch (err) {
    return 'bridge simulation failed: ' + redactError(err);
  }
  const p = proposal.prepared;
  const [gas, ok] = [formatDecimalUnits(BigInt(p.gas_limit) * BigInt(p.max_fee_wei), 18) + ' ETH', p.simulation_ok === true];
  const sign = reviewOption('sign', 'sign and send on ethereum', 'burns real wOCT and pays gas in ETH');
  const choices = [option('cancel', 'cancel'), ok && sign];
  const parties = { network: 'ethereum mainnet (chain ID 1)', from: p.from, 'bridge contract': p.to };
  const burn = { method: 'burnToOctra(string,uint256)', 'burn amount': proposal.woct_amount + ' wOCT' };
  const fees = { 'ETH value': '0 ETH', 'maximum gas fee': gas, 'gas limit': p.gas_limit, simulation: ok ? 'passed' : 'failed' };
  const fields = { ...parties, ...burn, 'octra recipient': proposal.octra_recipient, ...fees };
  const warning = ok ? 'verify all fields. OCT arrives after confirmation and relay.' : 'simulation failed. signing unavailable.';
  const result = await menu('review ethereum bridge transaction', choices.filter(Boolean), fields, warning);
  if (!ok || result !== 'sign') return 'bridge transaction cancelled. nothing was signed.';
  const priorRecord = sessionEvm.record ? { ...sessionEvm.record } : null;
  const record = { status: 'unconfirmed', amount: proposal.woct_amount, recipient: address, from: p.from };
  sessionEvm.remember(record);
  const warnings = [];
  const remember = () => {
    try {
      sessionEvm.remember(record);
    } catch (err) {
      const message = 'could not save this receipt. copy the transaction hash before leaving. ' + redactError(err);
      if (!warnings.includes(message)) warnings.push(message);
    }
  };
  const onSigned = info => info?.tx_hash && ((record.hash = info.tx_hash), remember());
  const expected = { expectedRecipient: address, expectedWoctRaw: proposal.woct_raw, onSigned };
  const send = () => onboarding.signAndBroadcastWoctBridge({ priv32: sessionEvm.priv32, prepared: p, ...expected });
  try {
    [record.hash, record.status] = [(await run('submitting to ethereum mainnet', send)).tx_hash, 'submitted'];
  } catch (err) {
    if (!record.hash && !err?.tx_hash && (err instanceof BridgeError || err instanceof ValidationError || err?.before_sign)) {
      sessionEvm.remember(priorRecord);
      return 'bridge refused before signing: ' + redactError(err);
    }
    warnings.push(redactError(err));
    if (!record.hash && err?.tx_hash) record.hash = err.tx_hash;
    warnings.push('check your ethereum wallet activity before attempting another bridge. submission could not be confirmed.');
  }
  if (record.hash) remember();
  const submitted = record.status === 'submitted';
  const title = submitted ? 'ethereum transaction submitted' : 'ethereum submission unconfirmed';
  const hint = submitted ? 'waiting for OCT. do not send again.' : 'verify on etherscan before sending again.';
  const etherscan = record.hash && 'https://etherscan.io/tx/' + record.hash;
  const tx = { 'ethereum tx': record.hash || 'unknown', etherscan, from: p.from };
  const receipt = { ...tx, amount: record.amount + ' wOCT', 'target octra': address };
  const actions = [watch('check balance every 3s'), pause('keep the funding checkpoint')];
  if ((await menu(title, actions, receipt, hint, warnings)) === 'pause') invalid('setup paused while waiting for OCT');
  return 'bridged';
}
