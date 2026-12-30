#!/bin/sh
# Run on a booted arm64 iOS simulator. Each spawn gets the same disposable home.
set -eu
cd "$(dirname "$0")/.."
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
blood build relay.view --target ios-sim-arm64 --emit staticlib --emit-header "$dir/view.h" -o "$dir/view.a"
xcrun --sdk iphonesimulator swiftc -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" \
  -target arm64-apple-ios18.0-simulator -parse-as-library -D RELAY_ACCESS -D OUTBOX_REPLAY \
  -import-objc-header "$dir/view.h" apple/Relay.swift apple/Tokens.swift apple/OutboxReplay.swift ../ios/*.swift "$dir/view.a" -o "$dir/replay"
mkdir "$dir/home"
for phase in queue retry settle verify; do
  SIMCTL_CHILD_CFFIXED_USER_HOME="$dir/home" xcrun simctl spawn "${SIMULATOR_UDID:-booted}" "$dir/replay" "$phase"
done
