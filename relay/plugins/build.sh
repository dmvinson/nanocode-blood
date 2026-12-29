#!/bin/sh
set -eu
cd "$(dirname "$0")"
mkdir -p dist
"${BLOOD:-blood}" build relay.plugins --target wasm32-unknown-unknown --cdylib --opt z --lto full -o dist/plugins.wasm
