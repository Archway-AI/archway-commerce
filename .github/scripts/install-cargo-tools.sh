#!/usr/bin/env bash
set -euo pipefail
reject() {
  echo "Refusing Rust archive path: $1" >&2
  exit 1
}

archives=ci-cargo-archives
if [[ ${1:-} == prepare ]]; then
  # Reject tracked paths and existing entries, including dangling symlinks, before restore.
  tracked=$(git ls-files -- "$archives")
  [[ -z "$tracked" ]] || reject "$archives is tracked"
  mkdir -m 700 "$archives"
  exit 0
fi

[[ -d "$archives" && ! -L "$archives" ]] || reject "$archives is not a plain directory"
cd "$archives"
for file in deny.tar.gz audit.tar.gz; do
  [[ ! -L "$file" ]] || reject "$file is a symlink"
  if [[ "$ARCHIVE_CACHE_HIT" == true ]]; then
    [[ -f "$file" ]] || reject "$file is missing or not a regular file"
  else
    [[ ! -e "$file" ]] || reject "$file already exists on a cache miss"
  fi
done

download() {
  curl -fsSL --proto '=https' --connect-timeout 10 --max-time 60 --retry 3 --retry-max-time 65 \
    --write-out "$1 bytes=%{size_download} connect=%{time_connect} total=%{time_total}\\n" -o "$1" "$2"
}

if [[ "$ARCHIVE_CACHE_HIT" != true ]]; then
  download deny.tar.gz https://github.com/EmbarkStudios/cargo-deny/releases/download/0.22.3/cargo-deny-0.22.3-x86_64-unknown-linux-musl.tar.gz &
  deny=$!
  download audit.tar.gz https://github.com/rustsec/rustsec/releases/download/cargo-audit/v0.23.0/cargo-audit-x86_64-unknown-linux-musl-v0.23.0.tgz &
  audit=$!
  status=0
  wait "$deny" || status=1
  wait "$audit" || status=1
  if ((status)); then exit "$status"; fi
fi

# Verify both archives even on an exact cache hit, before extracting either tool.
sha256sum -c - <<'SHA256'
f035cdae94653ba549241b4ef9e442b35649e9f7f5c1ee462381571763a9ff8c  deny.tar.gz
4f01c74ed84b2dffd0b1d37012a62cdf2a92c96e25bdf8eec7fcc0d4d3eb7811  audit.tar.gz
SHA256
tar -xzf deny.tar.gz -C "$HOME/.cargo/bin" --strip-components=1 cargo-deny-0.22.3-x86_64-unknown-linux-musl/cargo-deny
tar -xzf audit.tar.gz -C "$HOME/.cargo/bin" --strip-components=1 cargo-audit-x86_64-unknown-linux-musl-v0.23.0/cargo-audit
"$HOME/.cargo/bin/cargo-deny" --version
"$HOME/.cargo/bin/cargo-audit" --version
