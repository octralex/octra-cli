import { parseSecretKind, parseSecretPolicy, pick, receipt, signerWallet, texts } from './client-base.js';
import { SECRET_KINDS, SECRET_POLICIES } from './client-base.js';
import { pageWindow, receiptNumber, toArray, toList } from './client-contexts.js';
import { ClientHandoffs } from './client-handoffs.js';
import { computeSecretTag, decryptJsonE2E3, deriveSecretSubkey, encryptJsonE2E3 } from './crypto-e2e.js';
import { normalizeSlotName, recordAad } from './crypto-e2e.js';
import { CIRCLE_RE, ensure, sha256Hex } from './crypto-kdf.js';
import { AuthError, errorMessage, ProtocolError, RpcError, ValidationError } from './errors.js';
import * as wallets from './wallets.js';
import { normalizeChain } from './wallets-rpc.js';
const WALLET = SECRET_KINDS.indexOf('wallet');
const RAW_ADDRESS = { octra: CIRCLE_RE, evm: /^0x[0-9a-f]{40}$/i, solana: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/ };
const RECIPIENT_HINT = {
  octra: 'valid oct... address, stored wallet name, or member handle',
  evm: 'valid 0x address, ENS (.eth) name, or stored EVM wallet name',
  solana: 'valid Solana address, SNS (.sol) domain, or stored Solana wallet name'
};
const RAW_FIELDS = ['sid', 'rev', 'sec_tag', 'created', 'updated', 'author', 'last_editor'];
const TEXT_FIELDS = ['name', 'description', 'chain', 'address', 'rpc_url', 'updated_at'];
const WALLET_FIELDS = 'sid name chain address rpc_url has_signer description tags policy updated'.split(' ');
const RESERVED_NAME = 'this name identifies the primary octra wallet. choose a different wallet name.';
const LEGACY_WARNING = 'legacy vault format record. verify and re-save under the current owner vault format.';
const secretContent = data => ({ value: data?.value ?? '', env: data?.env ?? null, extra: data?.extra ?? null });
const isOwnerSecretDenied = err =>
  err instanceof AuthError ||
  /(?:wasm(?:\s+export\s+returned|\s+exit|\s+error)?\s+190|returned\s+190\b|owner[- ]?only|not (?:the )?owner)/i.test(
    errorMessage(err)
  );
export async function resolveSigningWallet(client, name) {
  let stored = null;
  try {
    stored = await client.getSecret(name);
  } catch (err) {
    if (!wallets.isPrimaryWalletAlias(name) || !isOwnerSecretDenied(err)) throw err;
  }
  if (stored?.kind === 'wallet' && !stored.archived) {
    const reason = 'is watch-only (no private key stored, import a key first)';
    ensure(String(stored.value || '').trim(), `wallet "${stored.name}" ${reason}`);
    return stored;
  }
  ensure(wallets.isPrimaryWalletAlias(name), `wallet "${name}" not found`);
  return client.primaryOctraWalletMeta();
}
export class ClientSecrets extends ClientHandoffs {
  resolveSigningWallet(name) {
    return resolveSigningWallet(this, name);
  }
  _decryptSecretMeta(raw, legacy = false) {
    if (!raw) return null;
    const open = () => this._open('sec_meta', raw.meta_payload, raw.sec_tag);
    const { epoch, data } = legacy ? open() : this._openOwnerRecord(raw, 'meta');
    const named = data?.name && computeSecretTag(this.slotKey, data.name) === raw.sec_tag;
    ensure(named, 'vault name mismatch', ProtocolError);
    const [kind, policy] = [SECRET_KINDS[raw.kind], SECRET_POLICIES[raw.policy]];
    const allowed = kind && policy && (raw.kind !== WALLET || raw.policy === 0);
    ensure(allowed, 'invalid vault policy', ProtocolError);
    const badArchive = data.archived !== undefined && Boolean(data.archived) !== Boolean(raw.archived);
    ensure(!badArchive, 'vault archive state mismatch', ProtocolError);
    const codes = { kind, kind_code: raw.kind, policy, policy_code: raw.policy, archived: Boolean(raw.archived) };
    const lists = { tags: toArray(data.tags), env_keys: toArray(data.env_keys) };
    const signs = data.has_signer === undefined ? null : Boolean(data.has_signer);
    return { ...pick(raw, RAW_FIELDS), ...texts(data, TEXT_FIELDS), ...codes, ...lists, has_signer: signs, key_epoch: epoch };
  }
  async _nextSecretRev(tag, kindCode, expectedRev) {
    if (expectedRev === 0) return 0;
    const current = await this._view('get_secret', [tag]);
    const sameRecord = !current || (current.sec_tag === tag && current.kind === kindCode);
    ensure(sameRecord, 'vault record has a different kind', ProtocolError);
    const rev = (expectedRev ?? -1) === -1 ? Number(current?.rev || 0) : expectedRev;
    ensure(Number.isSafeInteger(rev) && rev >= 0 && rev < 0xffffffff, 'invalid vault revision');
    return rev;
  }
  async putSecret(opts) {
    const { name, kind = 'secret', policy = 'owner-only', value = '', env = null, archive = false } = opts;
    const { chain = '', address = '', rpcUrl = '', extra = null, expectedRev = null } = opts;
    const [normName, kindCode] = [normalizeSlotName(name), parseSecretKind(kind)];
    ensure(kindCode >= 0, 'secret kind required (secret, env, wallet, ssh_key)');
    const isWallet = kindCode === WALLET;
    ensure(!isWallet || archive || !wallets.isPrimaryWalletAlias(normName), RESERVED_NAME);
    const [policyCode, tag] = [isWallet ? 0 : parseSecretPolicy(policy), computeSecretTag(this.slotKey, normName)];
    this._requireActiveKey();
    await this._requireVaultOwner();
    const ch = isWallet ? normalizeChain(chain) : null;
    ensure(!ch || ch.validateAddress(address), `invalid ${ch?.id} wallet address: ${address}`);
    const rev = await this._nextSecretRev(tag, kindCode, expectedRev);
    const envMap = env && typeof env === 'object' ? env : null;
    const updated = new Date().toISOString();
    const base = { name: normName, description: String(opts.description || ''), tags: toList(opts.tags) };
    const net = {
      chain: ch ? ch.id : String(chain || ''),
      address: String(address || ''),
      rpc_url: String(rpcUrl || ch?.default_rpc || '')
    };
    const signer = isWallet && Boolean(String(value ?? '').trim());
    const flags = { has_signer: signer, env_keys: Object.keys(envMap || {}), archived: Boolean(archive) };
    const meta = { ...base, ...net, ...flags, updated_at: updated };
    const scope = [tag, kindCode, policyCode, rev + 1].join(':');
    const seal = (purpose, data) => {
      const write = (key, aad) => encryptJsonE2E3(key, this.keyEpoch, data, aad);
      return this._withOwnerKey(this.keyEpoch, purpose, `owner_${purpose}_v2`, scope, write);
    };
    const sealedMeta = seal('meta', meta);
    ensure(sealedMeta.length <= 2048, `vault metadata is too large (${sealedMeta.length} of 2048 bytes)`);
    const secret = { value: String(value ?? ''), env: envMap, extra: extra || null, updated_at: updated };
    const sealedValue = seal('value', { ...secret, meta_hash: sha256Hex(sealedMeta) });
    ensure(sealedValue.length <= 16384, `vault secret payload is too large (${sealedValue.length} of 16384 bytes)`);
    const record = [tag, rev, kindCode, policyCode, archive ? 1 : 0, sealedMeta, sealedValue, 2];
    const res = await this._write('put_secret', record);
    const saved = { sid: receiptNumber(res, 'SecretPut'), rev: rev + 1, name: normName, kind: SECRET_KINDS[kindCode] };
    const target = { chain: meta.chain || undefined, address: meta.address || undefined };
    return receipt(res, { ...saved, policy: SECRET_POLICIES[policyCode], ...target });
  }
  _collectSecrets({ includeArchived = false, kind = 'all', max = Infinity, strict = false } = {}) {
    const [code, kindOf] = [parseSecretKind(kind), raw => (raw.kind === WALLET ? 'wallet' : 'secret')];
    const args = cursor => [1, 50, includeArchived ? 1 : 0, code, cursor];
    const accept = raw => (includeArchived || !raw.archived) && (code < 0 || raw.kind === code);
    const locked = raw => ({
      ...pick(raw, ['rev', 'sec_tag']),
      name: '#' + raw.sid,
      kind: kindOf(raw),
      policy: 'locked',
      has_signer: false
    });
    return this._collect('secret', { strict, max, args, accept, decode: raw => this._decryptSecretMeta(raw), locked });
  }
  async listSecrets({ page = 1, limit = 30, includeArchived = false, kind = 'all' } = {}) {
    const { start, end, ...view } = pageWindow(page, limit, 30);
    const { total, items } = await this._collectSecrets({ includeArchived, kind, max: end + 1 });
    return { total, ...view, truncated: items.length > end, secrets: items.slice(start, end) };
  }
  async _fetchRawSecret(nameOrSid, sidFallback = true) {
    const name = String(nameOrSid ?? '').trim();
    if (!name) return null;
    if (typeof nameOrSid !== 'number') {
      const tag = computeSecretTag(this.slotKey, name);
      const raw = await this._view('get_secret', [tag]);
      ensure(!raw || raw.sec_tag === tag, 'vault record mismatch', ProtocolError);
      if (raw || !sidFallback || !/^\d+$/.test(name)) return raw;
    }
    const record = await this._view('get_secret', [name]);
    ensure(!record || record.sid === Number(name), 'vault id mismatch', ProtocolError);
    return record;
  }
  async getSecret(nameOrSid, { callerRole = 'owner', sidFallback = true } = {}) {
    const raw = await this._fetchRawSecret(nameOrSid, sidFallback);
    if (!raw) return null;
    ensure(['owner', 'env', 'agent'].includes(callerRole), 'access denied: invalid vault role', AuthError);
    const meta = this._decryptSecretMeta(raw);
    const hidden = callerRole !== 'owner' && (meta.kind === 'wallet' || meta.archived);
    ensure(!hidden, 'access denied: protected record', AuthError);
    const denied = `access denied: secret "${meta.name}" has policy "${meta.policy}"`;
    const agentRule = ' (only "agent-readable" secrets can be read directly by agents)';
    ensure(callerRole !== 'agent' || meta.policy === 'agent-readable', denied + agentRule, AuthError);
    ensure(callerRole !== 'env' || meta.policy !== 'owner-only', denied, AuthError);
    const { data, epoch } = this._openOwnerRecord(raw, 'value');
    const bound = epoch === meta.key_epoch && data?.meta_hash === sha256Hex(raw.meta_payload);
    ensure(bound, 'vault metadata mismatch', ProtocolError);
    return { ...meta, ...secretContent(data) };
  }
  async recoverLegacySecret(nameOrSid) {
    await this._requireVaultOwner();
    const raw = await this._fetchRawSecret(nameOrSid);
    if (!raw) return null;
    const meta = this._decryptSecretMeta(raw, true);
    const subkeys = new Map([...this.keysByEpoch].map(([ep, key]) => [ep, deriveSecretSubkey(key, this.circleId, ep)]));
    try {
      const aad = ep => recordAad(this.circleId, ep, 'sec_val', `${raw.sec_tag}:${raw.policy}`);
      const content = secretContent(decryptJsonE2E3(raw.secret_payload, subkeys, aad).data);
      return { ...meta, legacy: true, warning: LEGACY_WARNING, ...content };
    } finally {
      for (const key of subkeys.values()) key.fill(0);
    }
  }
  primaryOctraWalletMeta() {
    const chain = this.network === 'devnet' ? 'octra-devnet' : 'octra';
    const description = 'Primary Octra Circle operating wallet (encrypted in onchain V2: vault)';
    const role = { is_primary: true, has_signer: true, policy: 'owner-only', tags: ['primary', 'octra'] };
    const { address } = this.signer;
    return { sid: 0, name: 'octra', chain, address, rpc_url: this.rpcUrl, description, ...role, updated: 0 };
  }
  async _walletMeta(name) {
    let raw = null;
    try {
      raw = await this._fetchRawSecret(name);
    } catch (err) {
      if (!wallets.isPrimaryWalletAlias(name) || !isOwnerSecretDenied(err)) throw err;
    }
    if (raw?.kind === WALLET && !raw.archived) return this._decryptSecretMeta(raw);
    ensure(wallets.isPrimaryWalletAlias(name), `wallet "${name}" not found`);
    return this.primaryOctraWalletMeta();
  }
  _chainTarget({ chain, address, rpc_url: rpcUrl }) {
    const allowLocalRpc = normalizeChain(chain).family === 'octra';
    const shared = allowLocalRpc && rpcUrl === this.rpcUrl;
    return { chain, address, rpcUrl, allowLocalRpc, octraRpc: shared ? this.rpc : null };
  }
  async _resolveMember(handle) {
    let record;
    try {
      record = await this._view('get_vault', [handle]);
    } catch (err) {
      throw new RpcError(`member lookup for "${handle}" failed: ${errorMessage(err)}`, { cause: err });
    }
    ensure(record && typeof record.exists === 'boolean', 'invalid vault lookup response', ProtocolError);
    if (!record.exists) return null;
    const valid = CIRCLE_RE.test(record.addr || '');
    ensure(valid, `member "${handle}" has an invalid onchain address`, ProtocolError);
    return { address: record.addr, resolved_from: `member:${record.handle || handle}` };
  }
  async resolveRecipientAddress(target, family = 'octra', { ensRpcUrl = '', snsRpcUrl = '' } = {}) {
    const raw = String(target || '').trim();
    ensure(raw, 'recipient address or label required');
    if (RAW_ADDRESS[family]?.test(raw)) return { address: raw, resolved_from: 'address' };
    const name = raw.toLowerCase();
    const named = (await this.listWallets()).wallets.filter(w => !w.locked && w.name.toLowerCase() === name);
    const match = named.find(w => normalizeChain(w.chain).family === family);
    if (match) return { address: match.address, resolved_from: `wallet:${match.name}` };
    if (name.endsWith('.eth')) {
      ensure(family === 'evm', 'ENS (.eth) names are only supported for EVM wallets');
      ensure(wallets.isEnsName(raw), `invalid ENS name: "${raw}"`);
      return wallets.resolveEnsName(raw, { rpcUrl: ensRpcUrl });
    }
    if (name.endsWith('.sol')) {
      ensure(family === 'solana', 'SNS (.sol) names are only supported for solana wallets');
      ensure(wallets.isSnsName(raw), `invalid .sol domain: "${raw}"`);
      return wallets.resolveSnsName(raw, { rpcUrl: snsRpcUrl });
    }
    if (raw.includes('.')) throw new ValidationError(wallets.validateRecipientSyntax(raw, family));
    if (family === 'octra') {
      if (wallets.isPrimaryWalletAlias(raw)) return { address: this.signer.address, resolved_from: 'wallet:octra' };
      const member = await this._resolveMember(raw);
      if (member) return member;
    }
    const hint = RECIPIENT_HINT[family] || RECIPIENT_HINT.octra;
    throw new ValidationError(`could not resolve ${family} recipient "${raw}" (provide a ${hint})`);
  }
  async listWallets() {
    const { secrets } = await this.listSecrets({ kind: 'wallet', limit: Number.MAX_SAFE_INTEGER });
    const row = w => pick(w, w.locked ? ['locked', 'error', ...WALLET_FIELDS] : WALLET_FIELDS);
    return { total: secrets.length, primary_wallet: this.primaryOctraWalletMeta(), wallets: secrets.map(row) };
  }
  async _putWallet({ chain, address, rpc_url: url, secret }, opts, origin) {
    const { name, tags, overwrite = false } = opts;
    const description = opts.description || `${chain} ${origin} wallet`;
    const record = { name, kind: 'wallet', chain, address, rpcUrl: url, tags, description };
    const value = secret ? JSON.stringify(secret) : '';
    const saved = await this.putSecret({ ...record, value, expectedRev: overwrite ? -1 : 0 });
    return { ...saved, has_signer: Boolean(secret), rpc_url: url };
  }
  createWallet(opts) {
    const wallet = wallets.generateExternalWallet(opts.chain);
    return this._putWallet({ ...wallet, rpc_url: opts.rpcUrl || wallet.rpc_url }, opts, 'generated');
  }
  importWallet(opts) {
    return this._putWallet(wallets.importExternalWallet(opts), opts, 'imported');
  }
  addWatchWallet(opts) {
    const { id: chain, default_rpc: fallback } = normalizeChain(opts.chain);
    return this._putWallet({ chain, address: opts.address, rpc_url: opts.rpcUrl || fallback }, opts, 'watch-only');
  }
  async getWalletBalance(nameOrSid) {
    const meta = await this._walletMeta(nameOrSid);
    const balance = await wallets.fetchExternalBalance(this._chainTarget(meta));
    const primary = meta.is_primary && { is_primary: true };
    return { name: meta.name, ...primary, has_signer: meta.has_signer, ...balance };
  }
  async getWalletTokens(nameOrSid, tokenAddresses = []) {
    const meta = await this._walletMeta(nameOrSid);
    ensure(!meta.is_primary, `wallet "${nameOrSid}" not found`);
    return { name: meta.name, ...(await wallets.fetchExternalTokens({ ...this._chainTarget(meta), tokenAddresses })) };
  }
  async getWalletHistory(nameOrSid = 'octra', { limit = 10 } = {}) {
    const meta = await this._walletMeta(nameOrSid);
    const needsKey = normalizeChain(meta.chain).family === 'evm' && !process.env.ETHERSCAN_API_KEY;
    const unavailable = err => ({ error: errorMessage(err) });
    const apiKey = needsKey ? await this.getSecret('etherscan_api_key').catch(unavailable) : null;
    const etherscanApiKey = String(apiKey?.value || '').trim();
    const history = await wallets.fetchExternalTxHistory({ ...this._chainTarget(meta), limit, etherscanApiKey });
    const owner = { is_primary: Boolean(meta.is_primary), has_signer: meta.has_signer !== false };
    return { name: meta.name, ...owner, ...history, ...(apiKey?.error && { api_key_error: apiKey.error }) };
  }
  async callChain({ chain = '', wallet = '', rpcUrl = '', method, params = [], agent = false }) {
    ensure(!agent || !rpcUrl, 'only the owner can set an RPC endpoint');
    const meta = wallet ? await this._walletMeta(wallet) : {};
    const foreign = agent && wallet && chain && normalizeChain(chain).id !== meta.chain;
    ensure(!foreign, 'wallet network mismatch');
    const target = { chain: chain || meta.chain || '', rpcUrl: rpcUrl || meta.rpc_url || '' };
    return wallets.executeReadOnlyChainCall({ ...target, method, params });
  }
  async prepareWalletTx({ name = 'octra', to = '', txB64 = '', recipientResolved = '', ...tx }) {
    const wallet = await this.resolveSigningWallet(name);
    if (wallet.is_primary && this.network === 'custom')
      ensure(false, 'select mainnet or devnet explicitly before signing on a custom RPC');
    const { chain, address } = wallet;
    const typed = { address: to, resolved_from: 'address' };
    const found = to && !txB64 ? await this.resolveRecipientAddress(to, normalizeChain(chain).family) : typed;
    const { octraRpc } = this._chainTarget(wallet);
    const request = { ...tx, walletMeta: wallet, to: found.address, txB64, octraRpc };
    const prepared = await wallets.prepareChainTxProposal(request);
    const resolved = found.resolved_from !== 'address' && `${to} -> ${found.address} (${found.resolved_from})`;
    if (recipientResolved || resolved) prepared.recipient_resolved = recipientResolved || resolved;
    return { wallet: wallet.name, is_primary: Boolean(wallet.is_primary), chain, address, prepared };
  }
  async executePreparedWalletTx(name, prepared, opts = {}) {
    const wallet = await this.resolveSigningWallet(name);
    if (wallet.is_primary && this.network === 'custom')
      ensure(false, 'select mainnet or devnet explicitly before signing on a custom RPC');
    const wCh = normalizeChain(wallet.chain);
    const pCh = prepared?.chain ? normalizeChain(prepared.chain) : null;
    ensure(pCh && pCh.id === wCh.id && prepared.family === wCh.family, 'prepared transaction chain mismatch');
    const sameFrom =
      wCh.family === 'evm'
        ? String(prepared.from || '').toLowerCase() === String(wallet.address || '').toLowerCase()
        : prepared.from === wallet.address;
    ensure(sameFrom, 'prepared transaction wallet address mismatch');
    const octraSigner = wallet.is_primary ? this.signer : undefined;
    const args = { walletSecretValue: wallet.value || '', prepared, octraSigner, onSigned: opts?.onSigned ?? null };
    return wallets.signAndBroadcastChainTx(args);
  }
  async signWalletMessage(name, message) {
    const { name: wallet, chain, is_primary: primary, value } = await this.resolveSigningWallet(name);
    const own = pick(signerWallet(this.signer), ['private_key', 'public_key']);
    const walletSecretValue = primary ? JSON.stringify(own) : value;
    return { wallet, chain, ...wallets.signExternalMessage({ chain, walletSecretValue, message }) };
  }
}
