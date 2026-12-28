#!/usr/bin/env bash
# Run on a Mac release runner, with SIGN_UPDATE naming Sparkle's sign_update:
# the key is in its format. Inputs are checksums from this workflow's builds,
# never files read back from a mutable public release.
set -euo pipefail
version="${1#v}"
sums="$2"
: "${SIGN_UPDATE:?Set the path of the Sparkle signing tool}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 0
if [[ -z "${SPARKLE_PRIVATE_KEY:-}" ]]; then
  echo "No release signing key. Skipping the automatic update feed."
  exit 0
fi
manifest="$sums/manifest"
{
  echo "Dari update v1 $version"
  cat "$sums/dari_${version}_checksums.txt"
} > "$manifest"
signature="$(printf '%s' "$SPARKLE_PRIVATE_KEY" | "$SIGN_UPDATE" --ed-key-file - -p "$manifest")"
[[ -n "$signature" ]]
{ echo "$signature"; cat "$manifest"; } > "$sums/dari-update.txt"
