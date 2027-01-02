#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PVAC_SRC="${1:-${OCTRA_PVAC_SRC:-}}"
if [[ -z "$PVAC_SRC" || ! -f "$PVAC_SRC/pvac_c_api.cpp" ]]; then
  echo "Usage: $0 /path/to/octra-webcli/pvac" >&2
  exit 1
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp -R "$PVAC_SRC" "$TMP/pvac"
(cd "$TMP/pvac" && patch -p1 < "$ROOT/program/pvac-wasm/pvac-wasm.patch")

EXPORTS="[_malloc,_free,_pvac_default_params,_pvac_free_params,_pvac_ready_build,_pvac_keygen_from_seed,_pvac_free_pubkey,_pvac_free_seckey,_pvac_serialize_pubkey,_pvac_deserialize_pubkey,_pvac_pubkey_is_key_bound_extension,_pvac_pubkey_matches_secret_profile,_pvac_pubkey_matches_stored_secret,_pvac_pubkey_is_legacy_v1_profile,_pvac_enc_value_seeded,_pvac_dec_value_i64,_pvac_dec_value_legacy_i64,_pvac_ct_sub,_pvac_cipher_base_layer_count,_pvac_cipher_has_key_bound_material,_pvac_cipher_has_canonical_r_com,_pvac_serialize_cipher,_pvac_deserialize_cipher,_pvac_free_cipher,_pvac_commit_ct_v2,_pvac_pedersen_commit_v2,_pvac_blinding_add,_pvac_blinding_sub,_pvac_prove_amount,_pvac_verify_amount,_pvac_serialize_zero_proof,_pvac_serialize_bound_range_proof,_pvac_deserialize_zero_proof,_pvac_free_zero_proof,_pvac_free_bytes,_pvac_aes_kat]"

em++ -O3 -std=c++20 -msimd128 -I"$TMP/pvac/include" \
  "$TMP/pvac/pvac_c_api.cpp" \
  -sSTANDALONE_WASM=1 \
  --no-entry \
  -sALLOW_MEMORY_GROWTH=1 \
  -sINITIAL_MEMORY=67108864 \
  -sMAXIMUM_MEMORY=1073741824 \
  -sSTACK_SIZE=4194304 \
  -sERROR_ON_UNDEFINED_SYMBOLS=0 \
  -sEXPORTED_FUNCTIONS="$EXPORTS" \
  -o "$TMP/pvac-raw.wasm"

wasm-opt -O3 --enable-simd --enable-bulk-memory --enable-nontrapping-float-to-int \
  --enable-sign-ext --enable-mutable-globals \
  "$TMP/pvac-raw.wasm" -o "$ROOT/dist/pvac.wasm"

shasum -a 256 "$ROOT/dist/pvac.wasm"
