#!/bin/sh
# From relay/client: sh apple/build.sh preview (local Mac, rebuilds on save).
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
    cp apple/Info.plist "$app/"
    output=$app/Relay
else
    mkdir -p "$app/Contents/MacOS"
    cp apple/Info.plist "$app/Contents/"
    output=$app/Contents/MacOS/Relay
fi
mode=$1
if [ "$mode" = sim ]; then
    cp design/Geist.ttf design/OFL.txt "$app/"
else
    mkdir -p "$app/Contents/Resources"
    cp design/Geist.ttf design/OFL.txt "$app/Contents/Resources/"
fi
set -- apple/Relay.swift apple/Tokens.swift ../ios/ChatGPTLogin.swift ../ios/ChatExtras.swift
if [ "$mode" != sim ]; then
    set -- "$@" ../ios/Notifications.swift
fi
if [ "$mode" = preview ]; then
    set -- "$@" -D RELAY_PREVIEW apple/Preview.swift
    sources() { find view ../protocol -name '*.blood' -exec cksum {} +; cksum ../workspace.blood; }
    previous=$(sources)
fi
blood build relay.view --target "$blood_target" --emit staticlib --emit-header "$dir/view.h" -o "$dir/view.a"
xcrun --sdk "$sdk" swiftc -sdk "$(xcrun --sdk "$sdk" --show-sdk-path)" -target "$target" -parse-as-library -import-objc-header "$dir/view.h" "$@" "$dir/view.a" -o "$output"
codesign --force --sign - "$app"

[ "$mode" = preview ] || exit 0
session=$(mktemp -d)
RELAY_PREVIEW_DIR="$session" "$output" &
pid=$!
trap 'kill "$pid" 2>/dev/null || :; rm -rf "$session"' EXIT
trap 'exit 130' INT TERM
generation=0
while kill -0 "$pid" 2>/dev/null; do
    sleep 0.5
    current=$(sources)
    [ "$current" != "$previous" ] || continue
    previous=$current
    generation=$((generation + 1))
    # Swift owns the state, so use Blood's self-contained C ABI, not --export-rt.
    if blood build relay.view --offline --target "$blood_target" --emit cdylib \
        --emit-header "$session/view.h" -o "$session/$generation.dylib" &&
        cmp "$dir/view.h" "$session/view.h" && [ "$(sources)" = "$current" ]; then
        printf %s "$generation" > "$session/next"
        mv "$session/next" "$session/current"
    else
        echo 'Preview unchanged: failed build, changed ABI or newer edit.' >&2
    fi
done
wait "$pid"
