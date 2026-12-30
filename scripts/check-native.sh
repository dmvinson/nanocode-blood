#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
mkdir -p dist hosts/cf-app/wasm
blood pkg fetch
blood check --frozen
blood lint core/ abi/ resume_abi/ cli/
export BLOOD_NO_VERDICT_CACHE=1
# --seeds selects only Tape cases. Run the complete workspace first.
blood test --offline --engine native
blood test --offline --engine native --seeds 16
blood build nanocode.cli.main --dev --opt 0 -o dist/nanocode
python3 scripts/cli-dst.py
blood build nanocode.abi --target wasm32-unknown-unknown --cdylib --opt z --lto full -o dist/nanocode.wasm
blood build nanocode.resume --target wasm32-unknown-unknown --cdylib --opt z --lto full -o dist/nanocode_resume.wasm
bun bench/compare.mjs --wasm-worker --turns 5
blood build nanocode.abi --emit staticlib --emit-header dist/nanocode.h -o dist/libnanocode.a
clang hosts/c/smoke.c dist/libnanocode.a -lm -lpthread -ldl -o dist/c-smoke
dist/c-smoke
bun hosts/ts/verify.mjs
cp dist/nanocode.wasm dist/nanocode_resume.wasm hosts/cf-app/wasm/
cd hosts/cf-app
bun install --frozen-lockfile
bun run build:ui
bun run smoke
