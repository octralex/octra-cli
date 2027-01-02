import crypto from 'node:crypto';
import { CIRCLE_RE, deriveAddressFromPub, ensure, useAndWipe } from './crypto-kdf.js';
import { CryptoError, errorMessage, OctraError, ProtocolError, ValidationError } from './errors.js';
import { formatOctRaw } from './networks.js';
import {
  computeClaimPub,
  computeClaimSecret,
  computeStealthTag,
  ed25519PubToX25519,
  ed25519SeedToX25519Private,
  encryptStealthAmount,
  generateEphemeralX25519,
  requireResult,
  rpcReader,
  scanAllStealthOutputs,
  scanOctraStealthOutputs,
  stealthSharedSecret
} from './octra-privacy.js';
const [CLAIM_RESULT_LAYERS, MAX_PVAC_BALANCE] = [6, 1000000000000000n];
const randHex32 = () => useAndWipe(crypto.randomBytes(32), b => b.toString('hex'));
export async function executeStealth(ctx, { rpc, signer, pvacEngine = null, to, amount, onStatus, onSigned, signal = null }) {
  ensure(CIRCLE_RE.test(String(to || '')), 'valid recipient oct... address required for stealth transfer');
  const { checkAborted, requireEngine, parsePositiveOctRaw, readProofPolicy, loadEncryptedState, ensureKeyReady } = ctx;
  const { assertProofPolicyUnchanged, assertTxOk, attachKeySwitch, proveReq, txSummary, PVAC_PROOF_KIND } = ctx;
  const [engine, raw, { address, privB64 }, callOpts] = [
    requireEngine(pvacEngine),
    parsePositiveOctRaw(amount),
    signer,
    signal ? { signal } : undefined
  ];
  checkAborted(signal);
  onStatus?.('verifying recipient key and encrypted balance');
  const [rule, pubReply, enc0] = await Promise.all([
    readProofPolicy(rpc, address),
    rpcReader(rpc)('octra_publicKey', [to]),
    loadEncryptedState(rpc, engine, signer)
  ]);
  const { public_key: pkB64 } = requireResult(pubReply, 'octra_publicKey');
  ensure(typeof pkB64 === 'string' && pkB64, 'recipient has no registered public key onchain');
  const theirPub = Buffer.from(pkB64, 'base64');
  ensure(
    theirPub.length === 32 && deriveAddressFromPub(theirPub) === to,
    'recipient public key does not match address',
    CryptoError
  );
  const theirVpub = ed25519PubToX25519(theirPub);
  ensure(enc0.cipher_present && enc0.status === 'decrypted', 'no encrypted balance available for stealth transfer');
  ensure(
    enc0.encrypted_balance_raw !== null && BigInt(enc0.encrypted_balance_raw) >= raw,
    `insufficient encrypted balance: have ${formatOctRaw(BigInt(enc0.encrypted_balance_raw ?? 0))} OCT, need ${formatOctRaw(raw)} OCT`
  );
  const prep = { rpc, signer, engine, enc: enc0, isDeposit: false, onStatus, onSigned, signal };
  const { remotePubkey, keySwitchTx, refreshedEnc: enc } = await ensureKeyReady(prep);
  try {
    ensure(
      enc.cipher_present && enc.status === 'decrypted' && enc.encrypted_balance_raw !== null,
      'no encrypted balance available after refresh',
      CryptoError
    );
    const balRaw = BigInt(enc.encrypted_balance_raw);
    ensure(balRaw >= raw, `insufficient encrypted balance: have ${formatOctRaw(balRaw)} OCT, need ${formatOctRaw(raw)} OCT`);
    checkAborted(signal);
    const { xSk32, xPub32 } = generateEphemeralX25519();
    const { stealthTag, claimPubHex, encAmount, rBlindHex } = useAndWipe(
      useAndWipe(xSk32, sk => stealthSharedSecret(sk, theirVpub)),
      shared =>
        useAndWipe(crypto.randomBytes(32), rBlind => ({
          stealthTag: computeStealthTag(shared),
          claimPubHex: useAndWipe(computeClaimSecret(shared), cs => computeClaimPub(cs, to).toString('hex')),
          encAmount: encryptStealthAmount(shared, raw, rBlind),
          rBlindHex: rBlind.toString('hex')
        }))
    );
    onStatus?.('encrypting stealth delta and computing new balance');
    const encReq = { privB64, amountRaw: raw.toString(), seedHex: randHex32(), remotePubkeyB64: remotePubkey };
    const ctDelta = await engine.encryptCipher(encReq, callOpts);
    const subArgs = { privB64, currentCipher: enc.cipher, deltaCipher: ctDelta.cipher_str, remotePubkeyB64: remotePubkey };
    const newBalCt = await engine.subtractCipher(subArgs, callOpts);
    onStatus?.('generating 3 PVAC stealth proofs in parallel (~24s)');
    const [rpDelta, rpBal, sendZp] = await engine.proveMany(
      [
        proveReq(privB64, ctDelta.cipher_str, raw, randHex32(), PVAC_PROOF_KIND.RANGE, rule, remotePubkey),
        proveReq(privB64, newBalCt.cipher_str, balRaw - raw, randHex32(), PVAC_PROOF_KIND.RANGE, rule, remotePubkey),
        proveReq(privB64, ctDelta.cipher_str, raw, rBlindHex, PVAC_PROOF_KIND.AMOUNT, rule, remotePubkey)
      ],
      callOpts
    );
    checkAborted(signal);
    await assertProofPolicyUnchanged(rpc, address, rule);
    checkAborted(signal);
    const stealthData = {
      version: 5,
      delta_cipher: ctDelta.cipher_str,
      commitment: ctDelta.commit_ct_b64,
      range_proof_delta: rpDelta.proof_str,
      range_proof_balance: rpBal.proof_str,
      eph_pub: xPub32.toString('base64'),
      stealth_tag: stealthTag,
      enc_amount: encAmount,
      claim_pub: claimPubHex,
      amount_commitment: sendZp.commitment_b64,
      send_zero_proof: sendZp.proof_str
    };
    onStatus?.('submitting stealth transaction');
    const signedCb = info => onSigned?.({ ...info, subOp: 'stealth' });
    const submit = signer.submit('stealth', '0', 5000, 'stealth', JSON.stringify(stealthData), null, null, false, null, signedCb);
    const extra = { to, ...(keySwitchTx && { key_switch_tx: keySwitchTx }) };
    return txSummary('stealth', raw, assertTxOk(await submit, 'stealth'), extra);
  } catch (err) {
    throw attachKeySwitch(err, keySwitchTx);
  }
}
export async function readStealthFirstOutput(rpc, address) {
  try {
    const reply = await rpcReader(rpc)('octra_pvacStatus', [address]);
    const raw = reply?.result?.payment_rules?.first_output;
    if (raw === null || raw === undefined || raw === '') return 0;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  } catch (err) {
    if (err instanceof OctraError && err.code === 'ERR_CANCELLED') throw err;
    return 0;
  }
}
const publicStealthRow = ({ blinding_hex: _b, ...rest }) => rest;
export async function executeClaim(
  ctx,
  { rpc, signer, pvacEngine = null, outputId = 0, fromEpoch = 0, onStatus, onSigned, signal = null }
) {
  const { checkAborted, requireEngine, readProofPolicy, loadEncryptedState, ensureKeyReady } = ctx;
  const { assertProofPolicyUnchanged, assertTxOk, attachKeySwitch, proveReq, PVAC_PROOF_KIND } = ctx;
  const [engine, { address, privB64 }, callOpts] = [requireEngine(pvacEngine), signer, signal ? { signal } : undefined];
  checkAborted(signal);
  onStatus?.('scanning incoming stealth outputs');
  const page = ({ fromEpoch: fe, beforeId, limit }) =>
    scanOctraStealthOutputs({ rpc, privateKeyB64: privB64, fromEpoch: fe, beforeId, limit });
  const [scan, firstOutput] = await Promise.all([
    scanAllStealthOutputs(page, { fromEpoch }),
    readStealthFirstOutput(rpc, address)
  ]);
  const eligible = firstOutput > 0 ? scan.claimable.filter(o => Number(o.id) >= firstOutput) : scan.claimable;
  const wanted = outputId ? eligible.filter(o => Number(o.id) === Number(outputId)) : eligible;
  if (!wanted.length)
    return {
      ok: true,
      op: 'claim',
      scanned: scan.scanned,
      claimed: [],
      claimable: outputId ? [] : eligible.map(publicStealthRow),
      has_more: scan.has_more
    };
  const [rule, enc0] = await Promise.all([readProofPolicy(rpc, address), loadEncryptedState(rpc, engine, signer)]);
  const prep = { rpc, signer, engine, enc: enc0, isDeposit: true, onStatus, onSigned, signal };
  const { remotePubkey, keySwitchTx, refreshedEnc: enc } = await ensureKeyReady(prep);
  const maxClaims = enc.cipher_present ? Math.max(0, Math.floor((CLAIM_RESULT_LAYERS - Number(enc.base_layers || 0)) / 2)) : 3;
  const [xSk, claimed, skipped] = [ed25519SeedToX25519Private(privB64), [], []];
  try {
    ensure(maxClaims > 0, 'encrypted balance needs a compact key_switch refresh before claiming more outputs', ProtocolError);
    for (let i = 0; i < wanted.length && claimed.length < maxClaims; i++) {
      checkAborted(signal);
      const out = wanted[i];
      onStatus?.(`proving stealth claim #${out.id} (${claimed.length + 1}/${Math.min(wanted.length, maxClaims)})`);
      const shared = stealthSharedSecret(xSk, Buffer.from(String(out.eph_pub || ''), 'base64'));
      const claim_secret = useAndWipe(shared, s => useAndWipe(computeClaimSecret(s), cs => cs.toString('hex')));
      const storedCommit = String(out.amount_commitment || '');
      if (!storedCommit) {
        if (outputId) ensure(false, `stealth output #${out.id} is missing amount_commitment`, ProtocolError);
        skipped.push({ id: out.id, reason: 'missing amount_commitment' });
        continue;
      }
      const rawStr = String(out.amount_raw ?? '').trim();
      if (!/^\d+$/.test(rawStr) || BigInt(rawStr) > MAX_PVAC_BALANCE) {
        const msg = 'amount_raw exceeds PVAC balance limit';
        if (outputId) ensure(false, `stealth output #${out.id} ${msg}`, ValidationError);
        skipped.push({ id: out.id, reason: msg });
        continue;
      }
      let localCommit = '';
      try {
        localCommit = (await engine.pedersenCommit(out.amount_raw, out.blinding_hex, callOpts)).commitment_b64;
      } catch (err) {
        if (outputId || (err instanceof OctraError && err.code === 'ERR_CANCELLED')) throw err;
        if (err instanceof ValidationError || err instanceof RangeError) {
          skipped.push({ id: out.id, reason: errorMessage(err) });
          continue;
        }
        throw err;
      }
      if (localCommit !== storedCommit) {
        if (outputId) ensure(false, `stealth output #${out.id} commitment mismatch`, CryptoError);
        skipped.push({ id: out.id, reason: 'commitment mismatch' });
        continue;
      }
      const encArgs = { privB64, amountRaw: out.amount_raw, seedHex: randHex32(), remotePubkeyB64: remotePubkey };
      const ct = await engine.encryptCipher(encArgs, callOpts);
      const zp = await engine.proveAmount(
        proveReq(privB64, ct.cipher_str, out.amount_raw, out.blinding_hex, PVAC_PROOF_KIND.AMOUNT, rule, remotePubkey),
        callOpts
      );
      checkAborted(signal);
      await assertProofPolicyUnchanged(rpc, address, rule);
      checkAborted(signal);
      const claimData = {
        version: 5,
        output_id: out.id,
        claim_cipher: ct.cipher_str,
        commitment: ct.commit_ct_b64,
        claim_secret,
        zero_proof: zp.proof_str
      };
      onStatus?.(`submitting claim #${out.id}`);
      const signedCb = info => onSigned?.({ ...info, subOp: 'claim', output_id: out.id });
      const submit = signer.submit(address, '0', 3000, 'claim', JSON.stringify(claimData), null, null, false, null, signedCb);
      const res = assertTxOk(await submit, `claim #${out.id}`);
      onSigned?.({ tx_hash: res.tx_hash, subOp: 'claim', output_id: out.id, confirmed: true });
      claimed.push({ id: out.id, amount: out.amount, amount_raw: out.amount_raw, tx_hash: res.tx_hash, epoch: res.epoch });
    }
    const remaining = Math.max(0, wanted.length - claimed.length - skipped.length);
    const extra = { scanned: scan.scanned, claimed, remaining, ...(skipped.length && { skipped }) };
    const ks = keySwitchTx ? { key_switch_tx: keySwitchTx } : {};
    return { ok: true, op: 'claim', wallet: 'octra', ...extra, tx_hash: claimed[0]?.tx_hash || '', ...ks };
  } catch (err) {
    if (claimed.length && err && typeof err === 'object') err.claimed = claimed;
    throw attachKeySwitch(err, keySwitchTx);
  } finally {
    xSk.fill(0);
  }
}
