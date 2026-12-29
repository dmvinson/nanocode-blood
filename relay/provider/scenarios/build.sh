#!/bin/sh
set -eu
cd "$(dirname "$0")"
mkdir -p dist
"${BLOOD:-blood}" build relay.scenarios --target wasm32-unknown-unknown --cdylib --opt z --lto full -o dist/scenarios.wasm
