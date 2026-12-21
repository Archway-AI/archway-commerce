#!/usr/bin/env bash
# Scans the checked-out tree, and the pull request's fetched commits on a merge commit, with a pinned gitleaks. Linux x64 only, like the runners that call it.
# The archive and binary stay under RUNNER_TEMP, so the scan never reads its own download.
set -euo pipefail

version=8.30.1
sha256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb

cd "$(git rev-parse --show-toplevel)"
work=$(mktemp -d "${RUNNER_TEMP:?RUNNER_TEMP must be set}/gitleaks.XXXXXX")
trap 'rm -rf "$work"' EXIT
case "$(cd "$work" && pwd -P)/" in
  "$(pwd -P)"/*) echo "Refusing to download gitleaks into the scanned tree: $work" >&2; exit 1 ;;
esac

archive="$work/gitleaks.tar.gz"
curl -fsSL --proto '=https' --connect-timeout 10 --max-time 60 --retry 3 --retry-max-time 65 -o "$archive" \
  "https://github.com/gitleaks/gitleaks/releases/download/v${version}/gitleaks_${version}_linux_x64.tar.gz"

# Verify the archive before extracting anything from it.
echo "$sha256  $archive" | sha256sum -c -
mkdir "$work/bin"
tar -xzf "$archive" -C "$work/bin" gitleaks

"$work/bin/gitleaks" dir . --config .gitleaks.toml --no-banner --redact

# A pull request checkout is a merge commit: HEAD^1 is the base and HEAD^2 the head of the branch. Scan the branch's commits too.
# The scope job checks out with fetch-depth: 0, so every commit in HEAD^1..HEAD^2 is scanned, not only the last commit.
if git rev-parse --verify --quiet HEAD^2 >/dev/null; then
  "$work/bin/gitleaks" git --config .gitleaks.toml --no-banner --redact --log-opts="HEAD^1..HEAD^2" .
fi
