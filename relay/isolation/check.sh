#!/bin/sh
set -eu
cd "$(dirname "$0")"
mkdir -p dist/v2/probe
cp workspace.blood dist/v2/
cp probe/package.blood dist/v2/probe/
sed 's/{ 1 }/{ 2 }/' probe/probe.blood > dist/v2/probe/probe.blood
blood build probe --target wasm32-unknown-unknown --cdylib --opt z -o dist/1.wasm
(cd dist/v2 && blood build probe --target wasm32-unknown-unknown --cdylib --opt z -o ../2.wasm)
node check.mjs
