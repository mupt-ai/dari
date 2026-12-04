#!/usr/bin/env bash
# Builds Dari.app (universal) with the dari CLI inside, signs it, and zips it.
#
#   macos/build.sh [VERSION]
#
# Output: macos/dist/Dari.app, macos/dist/Dari-<VERSION>-macos.zip, and the
# same zip as macos/dist/Dari-macos.zip.
# DARI_BINARY: a universal dari CLI to bundle; built from this checkout when unset.
# Signing: ad-hoc, unless MACOS_SIGN_IDENTITY names a Developer ID Application
# identity in the keychain. Notarized when MACOS_NOTARY_APPLE_ID,
# MACOS_NOTARY_PASSWORD, and MACOS_NOTARY_TEAM_ID are set too.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/.." && pwd)"
version="${1:-0.0.0-dev}"
version="${version#v}"
dist="$here/dist"
app="$dist/Dari.app"

rm -rf "$dist"
mkdir -p "$dist"

for arch in arm64 x86_64; do
  (cd "$here" && swift build -c release --triple "$arch-apple-macosx13.0")
done

dari_binary="${DARI_BINARY:-}"
if [[ -z "$dari_binary" ]]; then
  for arch in arm64 amd64; do
    (cd "$root" && CGO_ENABLED=0 GOOS=darwin GOARCH="$arch" go build -trimpath \
      -ldflags "-s -w -X main.version=$version" -o "$dist/dari-$arch" ./cmd/dari)
  done
  lipo -create -output "$dist/dari" "$dist/dari-arm64" "$dist/dari-amd64"
  rm "$dist/dari-arm64" "$dist/dari-amd64"
  dari_binary="$dist/dari"
fi

mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
lipo -create -output "$app/Contents/MacOS/Dari" \
  "$here/.build/arm64-apple-macosx/release/Dari" \
  "$here/.build/x86_64-apple-macosx/release/Dari"
install -m 0755 "$dari_binary" "$app/Contents/Resources/dari"
# The app icon and the menu bar mark, rendered from the Dari logo (Resources/*.svg).
install -m 0644 "$here/Resources/AppIcon.icns" "$here/Resources/MenuBarIcon.png" "$here/Resources/MenuBarIcon@2x.png" "$app/Contents/Resources/"
sed "s/__VERSION__/$version/g" "$here/Info.plist" > "$app/Contents/Info.plist"
plutil -lint "$app/Contents/Info.plist" >/dev/null

identity="${MACOS_SIGN_IDENTITY:--}"
sign=(codesign --force --sign "$identity")
if [[ "$identity" != "-" ]]; then
  sign+=(--options runtime --timestamp)
fi
# Inside out: the bundled CLI, then the app.
"${sign[@]}" "$app/Contents/Resources/dari"
"${sign[@]}" "$app"
codesign --verify --strict "$app"

zip="$dist/Dari-$version-macos.zip"
ditto -c -k --keepParent "$app" "$zip"

if [[ "$identity" != "-" && -n "${MACOS_NOTARY_APPLE_ID:-}" && -n "${MACOS_NOTARY_PASSWORD:-}" && -n "${MACOS_NOTARY_TEAM_ID:-}" ]]; then
  xcrun notarytool submit "$zip" --wait \
    --apple-id "$MACOS_NOTARY_APPLE_ID" --password "$MACOS_NOTARY_PASSWORD" --team-id "$MACOS_NOTARY_TEAM_ID"
  xcrun stapler staple "$app"
  rm "$zip"
  ditto -c -k --keepParent "$app" "$zip"
fi

# A stable name too, for https://dari.dev/download/mac:
# releases/latest/download/Dari-macos.zip.
cp "$zip" "$dist/Dari-macos.zip"

echo "$zip"
