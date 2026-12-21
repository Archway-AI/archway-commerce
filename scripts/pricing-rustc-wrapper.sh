#!/bin/sh
# RUSTC_WRAPPER for scripts/build-pricing-wasm.sh. Cargo hashes the compiler's host triple (the "host:" line of `rustc -vV`) into the
# `-C metadata` value of every crate, rustc turns that value into each crate's symbol hashes, and the symbol hashes decide the order of
# the functions in the Wasm. So the same source and the same rustc 1.95.0 built functions in a different order on aarch64-apple-darwin,
# aarch64-unknown-linux-gnu and x86_64-unknown-linux-gnu. For crates built for the Wasm target this wrapper replaces that value with
# "<crate>-<version>", which depends on nothing but the source. Host-side units (build scripts, proc macros) are left alone.
# Cargo's `-C extra-filename` is left alone too, because cargo finds each crate's output by that name.
set -eu
rustc=$1; shift
case " $* " in *" --target wasm32-unknown-unknown "*) ;; *) exec "$rustc" "$@" ;; esac
name=""; n=$#
i=0; for a in "$@"; do i=$((i+1)); [ "$a" = "--crate-name" ] && eval "name=\${$((i+1))}"; done
i=0
while [ "$i" -lt "$n" ]; do
  a=$1; shift
  case "$a" in metadata=*) a="metadata=$name-${CARGO_PKG_VERSION:?}" ;; esac
  set -- "$@" "$a"
  i=$((i+1))
done
exec "$rustc" "$@"
