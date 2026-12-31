#!/bin/sh
# Builds crates/function-host to Wasm and copies it to $1 (default: src/functions/host.wasm).
# Reuses the repo's pinned Rust 1.95 / wasm32-unknown-unknown toolchain and path remapping.
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
CRATE="$ROOT/crates/function-host"
OUT=${1:-"$ROOT/src/functions/host.wasm"}
TARGET=${FUNCTION_HOST_TARGET_DIR:-"$CRATE/target"}
cd "$CRATE"
SYSROOT=$(rustc --print sysroot)
CARGO_DIR=${CARGO_HOME:-"$HOME/.cargo"}
US=$(printf '\037')
export CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$CRATE=/function-host${US}--remap-path-prefix=$CARGO_DIR=/cargo${US}--remap-path-prefix=$SYSROOT=/rustc"
export RUSTC_WRAPPER="$ROOT/scripts/pricing-rustc-wrapper.sh"
cargo build --release --locked --quiet --target wasm32-unknown-unknown --target-dir "$TARGET"
mkdir -p "$(dirname "$OUT")"
cp "$TARGET/wasm32-unknown-unknown/release/function_host.wasm" "$OUT"
