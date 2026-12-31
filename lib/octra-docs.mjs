import { resolveNetwork } from './networks.mjs';

export const OCTRA_BRIDGE_CONTRACTS = Object.freeze({
  app_url: 'https://bridge.octra.org/',
  ethereum_chain_id: 1,
  woct_decimals: 6,
  woct_address: '0x4647e1fE715c9e23959022C2416C71867F5a6E80',
  ethereum_bridge_address: '0xE7eD69b852fd2a1406080B26A37e8E04e7dA4caE',
  octra_bridge_vault: 'oct5MrNfjiXFNRDLwsodn8Zm9hDKNGAYt3eQDCQ52bSpCHq'
});

export const OCTRA_DOCS_URLS = Object.freeze({
  root: 'https://docs.octra.org/',
  bridge_app: 'https://bridge.octra.org/',
  wallet_app: 'https://wallet.octra.org/',
  sandbox_app: 'https://sandbox.octra.org/',
  github: 'https://github.com/octra-labs',
  accounts: 'https://docs.octra.org/user-docs/accounts-state-and-apps/',
  sending: 'https://docs.octra.org/user-docs/sending-transactions/',
  encrypting: 'https://docs.octra.org/user-docs/encrypting-the-balance/',
  stealth: 'https://docs.octra.org/user-docs/stealth-transactions/',
  circles_user: 'https://docs.octra.org/user-docs/circles/',
  tokens: 'https://docs.octra.org/user-docs/tokens/',
  using_an_agent: 'https://docs.octra.org/user-docs/using-an-agent/',
  role_of_oct: 'https://docs.octra.org/oct-docs/role-of-oct/',
  octranomics: 'https://docs.octra.org/oct-docs/octranomics/',
  bridging: 'https://docs.octra.org/oct-docs/bridging/',
  contract_addresses: 'https://docs.octra.org/oct-docs/contract-addresses/',
  wrapped_oct: 'https://docs.octra.org/oct-docs/wrapped-oct/',
  rpc_scheme: 'https://docs.octra.org/developer-docs/rpc-scheme/',
  building_circles: 'https://docs.octra.org/developer-docs/building-circles/',
  programs: 'https://docs.octra.org/developer-docs/programs/',
  aml_intro: 'https://docs.octra.org/developer-docs/introduction-to-aml/',
  aml_cheatsheet: 'https://docs.octra.org/developer-docs/aml-cheatsheet/',
  local_client_api: 'https://docs.octra.org/developer-docs/local-client-api/',
  running_a_node: 'https://docs.octra.org/validator-docs/running-a-node/'
});

export function buildOctraDocsReference({ networkId = '', rpcUrl = '', cacheStatus = null } = {}) {
  const net = resolveNetwork({ network: networkId || '', rpcUrl: rpcUrl || '' });
  const explorer = net.explorer_url || (net.id === 'mainnet' ? 'https://octrascan.io' : 'https://devnet.octrascan.io');
  const cacheLine = cacheStatus?.synced
    ? `docs cache: ${cacheStatus.total_pages} pages synced via ${cacheStatus.source}${cacheStatus.commit ? ` (${String(cacheStatus.commit).slice(0, 8)})` : ''}. call \`cloud_docs\` (\`action="search"|"get"|"list"\`) for full live pages.`
    : 'docs cache: bundled baseline. call `cloud_docs` (`action="search"|"get"|"list"`) to query docs or run `/docs sync` for live diff updates.';
  return [
    '## octra protocol & docs reference',
    `active network: ${net.id} (chain_id: ${net.chain_id || 'custom'}, RPC: ${net.rpc_url}, explorer: ${explorer})`,
    cacheLine,
    '',
    '### networks, units & portals',
    '- mainnet: chain_id `octra-mainnet`, RPC `https://octra.network/rpc`, explorer `https://octrascan.io` (`tx.html?hash=<hash>`, `address.html?addr=<oct...>`).',
    '- devnet: chain_id `octra-devnet-9871-cluster`, RPC `https://devnet.octrascan.io/rpc`, explorer `https://devnet.octrascan.io`.',
    '- units & identity: `1 OCT = 1,000,000 OU` (6 decimals, keep raw amounts as decimal strings/integers, never floats). addresses and circle IDs are 47-char `oct` + 44 base58 chars. finality is ~9-15s/epoch. mainnet and devnet have separate balances and state.',
    '- official portals: docs `https://docs.octra.org/` | bridge `https://bridge.octra.org/` | wallet `https://wallet.octra.org/` | sandbox `https://sandbox.octra.org/` | github `https://github.com/octra-labs`.',
    '',
    '### octra <-> ethereum bridge (OCT <-> wOCT)',
    `- bridge app: ${OCTRA_BRIDGE_CONTRACTS.app_url} (or octra web client \`apps -> bridge\`). docs: ${OCTRA_DOCS_URLS.bridging} | ${OCTRA_DOCS_URLS.contract_addresses} | ${OCTRA_DOCS_URLS.wrapped_oct}.`,
    '- mainnet only: there is no bridge vault on devnet, and the ethereum contracts are fixed on ethereum mainnet (chain ID 1).',
    `- ethereum mainnet wOCT (ERC-20 + EIP-2612, 6 decimals, 1 wOCT = 1,000,000 raw): \`${OCTRA_BRIDGE_CONTRACTS.woct_address}\`.`,
    `- ethereum mainnet bridge contract: \`${OCTRA_BRIDGE_CONTRACTS.ethereum_bridge_address}\`.`,
    `- octra mainnet bridge vault (AML program): \`${OCTRA_BRIDGE_CONTRACTS.octra_bridge_vault}\` (inspect methods with \`octra_contractAbi\`).`,
    '- OCT -> wOCT: lock OCT in the octra mainnet bridge vault (base lock fee `1000 OU` / `0.001 OCT`, check `octra_recommendedFee`), wait for octra confirmation and bridge header/proof from the relayer (`bridgeHeader`, `bridgeProofByLeafIndex`, `bridgeClaimCalldata`), then submit the claim tx on ethereum mainnet (requires ETH for gas) to mint wOCT. octra cli does not yet build AML vault locks or fetch relayer proofs directly. direct users to `https://bridge.octra.org/` or octra web client `apps -> bridge` for OCT -> wOCT (they need an ethereum recipient address with ETH for claim gas), while inspecting live balances/caps via `cloud_chain_call`.',
    '- wOCT -> OCT: requires an `evm` wallet (ethereum mainnet, chain ID 1) with wOCT and ETH for gas (add via `2 wallets -> + add wallet` if absent). on the ethereum bridge contract (`0xE7eD69b852fd2a1406080B26A37e8E04e7dA4caE`), `burnToOctra(string octraRecipient, uint256 amount)` (6-decimal raw units) burns wOCT directly via `BRIDGE_ROLE` (web client flows may also prompt an exact-amount approval), and the relayer releases native OCT on octra mainnet. agents with an `evm` signer wallet can check `paused()`, `burnCapPerTx()`, `burnCapDaily()`, `burnedToday()` via `cloud_chain_call` (`eth_call`) and queue `burnToOctra` via `cloud_wallet_propose_tx` (`to`, `amount: "0"`, ABI-encoded `data`) for owner approval. daily caps reset at midnight UTC.',
    '- reserve parity check: compare `octra_balance("oct5MrNfjiXFNRDLwsodn8Zm9hDKNGAYt3eQDCQ52bSpCHq")` against `wOCT.totalSupply()`.',
    '',
    '### encrypted balances & stealth transfers (PVAC-HFHE)',
    `- docs: ${OCTRA_DOCS_URLS.encrypting} | ${OCTRA_DOCS_URLS.stealth}.`,
    '- public and encrypted balances hold the same native OCT. always keep public OCT for transaction fees.',
    '- encrypted operations require a registered PVAC-HFHE key (`key_switch`, check `octra_pvacStatus`), and ciphertexts periodically require a refresh tx as they grow.',
    '- stealth transfers spend encrypted OCT (fee paid from public OCT). the recipient must already have a registered public key onchain (from any prior outgoing tx), scan `octra_stealthOutputsPage`, and submit a separate claim tx per output to credit encrypted balance.',
    '- in octra cli: `/encrypt`, `/decrypt`, `/stealth`, `/claim` (pure-JS stealth scanning works directly, proof submission uses `OCTRA_PVAC_URL` or octra web client).',
    '',
    '### circles, oct:// hosting & AML programs',
    `- docs: ${OCTRA_DOCS_URLS.circles_user} | ${OCTRA_DOCS_URLS.building_circles} | ${OCTRA_DOCS_URLS.programs} | ${OCTRA_DOCS_URLS.aml_intro} | ${OCTRA_DOCS_URLS.aml_cheatsheet}.`,
    '- circles hold onchain state, `wasm_v1` or `octb` code, and `oct://<circle_id>/<path>` assets (default `/index.html`).',
    '- privacy classes: `public` (`gateway_allowed`, `public_resources`), `scoped`, `sealed`, `circle` (`native_sealed`, `sealed_read`). mainnet `wasm_v1` deployments require `privacy_class: "public"` (this workspace still encrypts all KV/blob payloads client-side with E2E3 AES-256-GCM + blinded HMAC tags).',
    '- circle fee floors: `deploy_circle` >= `200,000 OU`, asset uploads scale by decoded base64 size bound (`5,000 OU` <= 4 KiB up to `640,000 OU` <= 32 MiB, mainnet may add verification surcharge). public assets chunk at 2 MiB up to 32 MiB, sealed assets use `OCRS1 || 12B nonce || AES-GCM` (PBKDF2-SHA-256, 120,000 rounds).',
    '- AML programs: compile via `octra_compileAml` / `octra_compileAmlMulti` (up to 32 files, 64 KiB/file, 256 KiB total) and inspect deployed programs via `vm_contract`/`octra_programInfo`, `octra_contractAbi`, `contract_call`, `octra_contractStorage`, and `contract_receipt`.',
    '',
    '### JSON-RPC 2.0 (POST /rpc) & read-only chain calls',
    `- docs: ${OCTRA_DOCS_URLS.rpc_scheme}.`,
    '- read-only octra RPC methods available via `cloud_chain_call` (`chain: "octra"` or `"octra-devnet"`): `node_status`, `node_version`, `octra_runtimeVersion`, `epoch_current`, `epoch_get`, `octra_balance`, `octra_account`, `octra_nonce`, `octra_publicKey`, `octra_validateAddress`, `octra_supply`, `octra_recommendedFee(op_type?, payload_size?)`, `octra_transaction(hash, offset?)`, `octra_transactionsByAddress(addr, limit?, offset?)`, `octra_contractAbi`, `vm_contract`, `octra_contractStorage`, `contract_call`, `contract_receipt`, `octra_listContracts`, `octra_tokensByAddress`, `octra_tokenTransfersByAddress`, `octra_pvacStatus`, `octra_pvacPubkey`, `octra_viewPubkey`, `octra_stealthOutputsPage`, `circle_info`, `circle_view`, `circle_asset`.',
    '- limits & errors: max 4 program/circle reads per JSON-RPC batch (`107`), 20s batch limit, 8 MiB single response (`-32013`), JSON depth <= 64 (`-32700`), `-32005` busy/retry, `104` insufficient balance, `113` fee too low.',
    '',
    '### official docs index (https://docs.octra.org/)',
    '- user: `/user-docs/accounts-state-and-apps/`, `/user-docs/sending-transactions/`, `/user-docs/encrypting-the-balance/`, `/user-docs/stealth-transactions/`, `/user-docs/circles/`, `/user-docs/tokens/`, `/user-docs/using-an-agent/`.',
    '- OCT & bridge: `/oct-docs/role-of-oct/`, `/oct-docs/octranomics/`, `/oct-docs/bridging/`, `/oct-docs/contract-addresses/`, `/oct-docs/wrapped-oct/`.',
    '- dev & nodes: `/developer-docs/rpc-scheme/`, `/developer-docs/building-circles/`, `/developer-docs/programs/`, `/developer-docs/introduction-to-aml/`, `/developer-docs/aml-cheatsheet/`, `/developer-docs/local-client-api/`, `/validator-docs/running-a-node/`.'
  ].join('\n');
}
