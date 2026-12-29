#!/bin/sh
set -eu
dir=apple/dist/$1
mkdir -p "$dir"
sdk=macosx
target=arm64-apple-macos15.0
blood_target=macos-arm64
app=$dir/Relay.app
if [ "$1" = sim ]; then
    sdk=iphonesimulator
    target=arm64-apple-ios18.0-simulator
    blood_target=ios-sim-arm64
    mkdir -p "$app"
    cp apple/Info.plist web/coast.png "$app/"
    output=$app/Relay
else
    mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
    cp web/coast.png "$app/Contents/Resources/"
    cp apple/Info.plist "$app/Contents/"
    output=$app/Contents/MacOS/Relay
fi
blood build relay.view --target "$blood_target" --emit staticlib --emit-header "$dir/view.h" -o "$dir/view.a"
xcrun --sdk "$sdk" swiftc -sdk "$(xcrun --sdk "$sdk" --show-sdk-path)" -target "$target" -parse-as-library -import-objc-header "$dir/view.h" apple/Relay.swift "$dir/view.a" -o "$output"
codesign --force --sign - "$app"
