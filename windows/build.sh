#!/usr/bin/env bash
# Builds Dari for Windows from any machine and zips it with the dari CLI.
#
#   windows/build.sh [VERSION]
#
# Output: windows/dist/Dari-<VERSION>-windows-<amd64|arm64>.zip, and the same
# zips as windows/dist/Dari-windows-<amd64|arm64>.zip, each holding
# Dari.exe (the tray app) and bin\dari.exe (the CLI it runs). They cannot share a
# folder: Windows and macOS file names are case-insensitive.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/.." && pwd)"
version="${1:-0.0.0-dev}"
version="${version#v}"
dist="$here/dist"

rm -rf "$dist"
mkdir -p "$dist"

# Dari.exe's icon, and the name Windows and browsers show for it ("Open Dari?"
# rather than "Open Dari.exe?"): resources the Go build links in from the
# .syso files this writes next to the sources.
numbers="${version%%-*}"
(cd "$here" && go run github.com/tc-hib/go-winres@v0.3.3 make --in winres/winres.json \
  --arch amd64,arm64 --product-version "$numbers" --file-version "$numbers")
trap 'rm -f "$here"/rsrc_windows_*.syso' EXIT

for arch in amd64 arm64; do
  stage="$dist/$arch"
  mkdir -p "$stage/bin"
  # -H=windowsgui: no console window behind the tray app.
  (cd "$root" && CGO_ENABLED=0 GOOS=windows GOARCH="$arch" go build -trimpath \
    -ldflags "-s -w -H=windowsgui" -o "$stage/Dari.exe" ./windows)
  (cd "$root" && CGO_ENABLED=0 GOOS=windows GOARCH="$arch" go build -trimpath \
    -ldflags "-s -w -X main.version=$version" -o "$stage/bin/dari.exe" ./cmd/dari)
  if [[ "${WINDOWS_SIGNING:-}" == true ]]; then
    "$root/scripts/sign-windows.sh" "$stage/Dari.exe" "$stage/bin/dari.exe"
  fi
  (cd "$stage" && zip -q -r "$dist/Dari-$version-windows-$arch.zip" Dari.exe bin)
  cp "$dist/Dari-$version-windows-$arch.zip" "$dist/Dari-windows-$arch.zip"
  rm -rf "$stage"
done
ls -l "$dist"
