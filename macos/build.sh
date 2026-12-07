#!/usr/bin/env bash
# Builds Dari.app (universal) with the dari CLI inside, signs it, and zips it.
#
#   macos/build.sh [VERSION]
#
# Output: macos/dist/Dari.app, macos/dist/Dari-<VERSION>-macos.zip, and the
# same zip as macos/dist/Dari-macos.zip. With SPARKLE_PRIVATE_KEY (the EdDSA
# key whose public half is Info.plist's SUPublicEDKey), also
# macos/dist/appcast.xml: the feed the app updates itself from.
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

mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources" "$app/Contents/Frameworks"
# Sparkle's framework is universal as it comes.
sparkle="$here/.build/artifacts/sparkle/Sparkle"
ditto "$here/.build/arm64-apple-macosx/release/Sparkle.framework" "$app/Contents/Frameworks/Sparkle.framework"
lipo -create -output "$app/Contents/MacOS/Dari" \
  "$here/.build/arm64-apple-macosx/release/Dari" \
  "$here/.build/x86_64-apple-macosx/release/Dari"
install -m 0755 "$dari_binary" "$app/Contents/Resources/dari"
# The app icon, the menu bar mark, and the Dari window's mark, from the Dari logo (Resources/*.svg).
install -m 0644 "$here/Resources/AppIcon.icns" "$here/Resources/MenuBarIcon.png" "$here/Resources/MenuBarIcon@2x.png" "$here/Resources/LogoMark.svg" "$app/Contents/Resources/"
# The marks of the plans it lists, with their license.
install -m 0644 "$here"/Resources/Plans/*.svg "$app/Contents/Resources/"
install -m 0644 "$here/Resources/Plans/LICENSE" "$app/Contents/Resources/PlanMarks-LICENSE.txt"
sed "s/__VERSION__/$version/g" "$here/Info.plist" > "$app/Contents/Info.plist"
plutil -lint "$app/Contents/Info.plist" >/dev/null

identity="${MACOS_SIGN_IDENTITY:--}"
sign=(codesign --force --sign "$identity")
if [[ "$identity" != "-" ]]; then
  sign+=(--options runtime --timestamp)
fi
# Inside out: Sparkle's helpers and framework, the bundled CLI, then the app.
framework="$app/Contents/Frameworks/Sparkle.framework"
"${sign[@]}" "$framework/Versions/B/XPCServices/Installer.xpc"
"${sign[@]}" --preserve-metadata=entitlements "$framework/Versions/B/XPCServices/Downloader.xpc"
"${sign[@]}" "$framework/Versions/B/Autoupdate"
"${sign[@]}" "$framework/Versions/B/Updater.app"
"${sign[@]}" "$framework"
"${sign[@]}" "$app/Contents/Resources/dari"
"${sign[@]}" "$app"
codesign --verify --deep --strict "$app"

zip="$dist/Dari-$version-macos.zip"
ditto -c -k --keepParent "$app" "$zip"

if [[ "$identity" != "-" && -n "${MACOS_NOTARY_APPLE_ID:-}" && -n "${MACOS_NOTARY_PASSWORD:-}" && -n "${MACOS_NOTARY_TEAM_ID:-}" ]]; then
  xcrun notarytool submit "$zip" --wait \
    --apple-id "$MACOS_NOTARY_APPLE_ID" --password "$MACOS_NOTARY_PASSWORD" --team-id "$MACOS_NOTARY_TEAM_ID"
  xcrun stapler staple "$app"
  rm "$zip"
  ditto -c -k --keepParent "$app" "$zip"
fi

# The update feed: this release, signed for Sparkle, at the URL the release
# serves the zip from.
if [[ -n "${SPARKLE_PRIVATE_KEY:-}" ]]; then
  signature="$(printf '%s' "$SPARKLE_PRIVATE_KEY" | "$sparkle/bin/sign_update" --ed-key-file - "$zip")"
  cat > "$dist/appcast.xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>Dari</title>
    <item>
      <title>Dari $version</title>
      <pubDate>$(LC_ALL=C date -u "+%a, %d %b %Y %H:%M:%S +0000")</pubDate>
      <sparkle:version>$version</sparkle:version>
      <sparkle:shortVersionString>$version</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>13.0</sparkle:minimumSystemVersion>
      <enclosure url="https://github.com/mupt-ai/dari/releases/download/v$version/Dari-$version-macos.zip" $signature type="application/octet-stream"/>
    </item>
  </channel>
</rss>
XML
fi

# A stable name too, for https://dari.dev/download/mac:
# releases/latest/download/Dari-macos.zip.
cp "$zip" "$dist/Dari-macos.zip"

echo "$zip"
