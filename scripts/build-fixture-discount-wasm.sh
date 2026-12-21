#!/bin/sh
# Builds tests/fixtures/discount-function to WASI preview1 Wasm and copies it to $1
# (default: tests/fixtures/discount-function/discount_function.wasm).
# Reuses the repo's pinned Rust 1.95 / wasm32-wasip1 toolchain and path remapping.
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
CRATE="$ROOT/tests/fixtures/discount-function"
OUT=${1:-"$CRATE/discount_function.wasm"}
TARGET=${DISCOUNT_FIXTURE_TARGET_DIR:-"$CRATE/target"}
cd "$CRATE"
SYSROOT=$(rustc --print sysroot)
CARGO_DIR=${CARGO_HOME:-"$HOME/.cargo"}
US=$(printf '\037')
export CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$CRATE=/discount-function${US}--remap-path-prefix=$CARGO_DIR=/cargo${US}--remap-path-prefix=$SYSROOT=/rustc"
cargo build --release --locked --quiet --target wasm32-wasip1 --target-dir "$TARGET"
mkdir -p "$(dirname "$OUT")"
cp "$TARGET/wasm32-wasip1/release/discount_function.wasm" "$OUT"
