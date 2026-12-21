#!/bin/sh
# Builds crates/pricing to Wasm and copies it to $1 (default: src/pricing/engine.wasm). The same script makes the committed file, the
# fresh build the test compares it with, and the CI build, so the two differ only if the source or the lockfile changed.
# The output is byte for byte the same on any machine and from any checkout path, because
#   1. rustc comes from crates/pricing/rust-toolchain.toml (cargo runs inside the crate so rustup reads it),
#   2. the paths that end up inside the binary (the crate, $CARGO_HOME and the toolchain's sysroot) are remapped to fixed ones,
#   3. the compiler's host triple is kept out of the symbol hashes that order the functions (scripts/pricing-rustc-wrapper.sh), and
#   4. the user's own RUSTFLAGS and cargo config rustflags are replaced by the flags below.
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
CRATE="$ROOT/crates/pricing"
OUT=${1:-"$ROOT/src/pricing/engine.wasm"}
TARGET=${PRICING_TARGET_DIR:-"$CRATE/target"}
cd "$CRATE"
SYSROOT=$(rustc --print sysroot)
CARGO_DIR=${CARGO_HOME:-"$HOME/.cargo"}
US=$(printf '\037')
export CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$CRATE=/pricing${US}--remap-path-prefix=$CARGO_DIR=/cargo${US}--remap-path-prefix=$SYSROOT=/rustc"
export RUSTC_WRAPPER="$ROOT/scripts/pricing-rustc-wrapper.sh"
cargo build --release --locked --quiet --target wasm32-unknown-unknown --target-dir "$TARGET"
mkdir -p "$(dirname "$OUT")"
cp "$TARGET/wasm32-unknown-unknown/release/pricing.wasm" "$OUT"
