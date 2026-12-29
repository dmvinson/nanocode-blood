#!/bin/sh
# Only Wasm imports the Cloudflare host. Native verification uses clang.
exec wasm-ld --allow-undefined "$@"
