#!/bin/sh
set -eu
cd "$(dirname "$0")"
blood=$(command -v blood)
case "$("$blood" --version)" in
  'blood 0.0.26 '*) ;;
  *) echo 'Expected Blood 0.0.26' >&2; exit 1 ;;
esac
icon=Assets.xcassets/AppIcon.appiconset/AppIcon.png
cp ../client/web/coast.png Assets.xcassets/coast.imageset/coast.png
sips -c 160 160 ../client/web/coast.png --out "$icon" >/dev/null
sips -z 1024 1024 -m '/System/Library/ColorSync/Profiles/sRGB Profile.icc' "$icon" >/dev/null
if [ "${1:-}" = parity ]; then
  exec xcodegen generate -s parity.yml
fi
xcodegen generate
xcodebuild archive -project Relay.xcodeproj -scheme Relay \
  -destination 'generic/platform=iOS' -archivePath "$PWD/dist/Relay.xcarchive" \
  BLOOD="$blood" CODE_SIGNING_ALLOWED=NO
