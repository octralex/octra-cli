#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/program"

rustc --version
cargo build --release --target wasm32-unknown-unknown

RAW="target/wasm32-unknown-unknown/release/octra_agent_cloud.wasm"
OUT="$ROOT/dist/agent-cloud.wasm"
mkdir -p "$ROOT/dist"

if command -v wasm-opt >/dev/null 2>&1; then
  wasm-opt --version
  wasm-opt -Oz --converge --enable-bulk-memory --enable-sign-ext --enable-mutable-globals \
    --strip-debug --strip-producers --strip-dwarf "$RAW" -o "$OUT"
elif [ "${ALLOW_UNOPT:-0}" = "1" ]; then
  echo "warning: wasm-opt not found, copying unoptimized binary (ALLOW_UNOPT=1)" >&2
  cp "$RAW" "$OUT"
else
  echo "error: wasm-opt (binaryen) is required for release builds; install binaryen or set ALLOW_UNOPT=1 for local dev" >&2
  exit 1
fi

BYTES=$(wc -c < "$OUT" | tr -d ' ')
B64=$(base64 < "$OUT" | tr -d '\n' | wc -c | tr -d ' ')
ENTRY=$((B64 * 16))
if command -v shasum >/dev/null 2>&1; then
  SHA=$(shasum -a 256 "$OUT" | awk '{print $1}')
elif command -v sha256sum >/dev/null 2>&1; then
  SHA=$(sha256sum "$OUT" | awk '{print $1}')
else
  SHA="unavailable"
fi
echo "WASM_BYTES=$BYTES B64_LEN=$B64 ENTRY_WORK=$ENTRY HEADROOM=$((1000000 - ENTRY)) SHA256=$SHA"
