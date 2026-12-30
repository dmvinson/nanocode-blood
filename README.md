# Relay on nanocode-blood

Start with [Relay](relay/README.md), the Blood client and Cloudflare runtime. Messages and Apps share one private workspace.

## Earlier Node prototype

This separate prototype has no access controls. Blood owns task assignment, handoffs, local tools and the model engine. A Node 24+ host serves the page, calls the model and saves the board and each bot’s conversation in `workspace.db`.

With Blood 0.0.26, Clang 16+ and LLD installed, run from the repository root:

```sh
mkdir -p dist
blood build nanocode.abi --target wasm32-unknown-unknown --cdylib --opt z --lto full -o dist/nanocode.wasm
node hosts/workspace/server.mjs
```

Open `http://localhost:3000`. Try an example with List, then hand the result to Count. Both are deterministic tools. To create AI bots, set `WORKSPACE_MODEL`, `WORKSPACE_API_KEY` and optionally `WORKSPACE_BASE_URL` (OpenAI-compatible Chat Completions base, default `https://api.openai.com/v1`) before starting the server. Each custom bot keeps its own conversation. A handoff copies the chosen result into the receiving bot’s conversation. Bots have no shell or browser access.

Use one server per `WORKSPACE_DB` file. Keep it private: all connected browsers can read all results and submit tasks, and the database contains plaintext conversations. There are no user accounts or permissions. A restart marks interrupted tasks failed rather than replaying them.

## Upstream nanocode-blood

A nano, durable agent runtime written in [Blood](https://github.com/anomalyco/blood) (~9.6k LOC across core, WASM/C ABIs, and native CLI; `caps: []`, `0 unsafe` in core).

Compiles from a single pure-Blood core to:
- **Freestanding WASM** (`nanocode.wasm`, 446 KB raw / 174 KB gz, **0 host imports**)
- **Split-WASM cold resume inspector** (`nanocode_resume.wasm`, 110 KB raw / 45 KB gz, **0 host imports**)
- **Native CLI** (`nanocode`, 4.4 MB `-Oz` / 7.3 MB `-O3`, ~2.8–3.0 MB RSS, WAL SQLite + BLAKE3 append-only `*.glog`)
- **C static library** (`libnanocode.a` + `nanocode.h`)
- **Cloudflare Workers + Durable Objects SQLite** demo with [`nanocodexyz/nds`](https://github.com/nanocodexyz/nds) `<ChatGpt />` UI and zero-delay Code Mode SSE streaming

## Architecture

| Package / Directory | Purpose |
|---|---|
| `core/` | Pure sans-IO agent engine (`caps: []`, 0 `unsafe`): MWS `GateLog` (`Effect` / `Reply` / `Compaction` / `AtRisk`, epoch fencing, 3-way recovery, FastCDC + BLAKE3 CAS, Zstd keyframes, 2 MiB `mws_spill`), multi-wire protocol codecs (Anthropic, OpenAI Responses/Codex, OpenAI Chat, Gemini), 10-method auth + sticky `CredentialPool` + `HedgePolicy`, sans-IO MCP JSON-RPC 2.0 client, `Board` task DAG, BLAKE3 `WorkspaceFs`. |
| `abi/` | Handle ABI (`nc_open`, `nc_command`, `nc_complete`, `nc_poll`, `nc_snapshot`, `nc_restore`) + stateless `nc_drive`, `nc_board`, `nc_vfs`, `nc_resume_inspect`. |
| `resume_abi/` | Minimal Split-WASM entrypoint (`nc_resume_inspect`) for cold eviction inspection without loading the full engine. |
| `cli/` | Native CLI (`exec`, `resume`, `board`, `auth`, `bench`) with lazy-FTS5 delta SQLite WAL store, pure-Blood BLAKE3 append-only `FastGateLog` (`*.glog`), and env/local credential discovery. |
| `hosts/ts/` | Zero-dependency TypeScript/Node/Bun/Browser WASM SDK with persistent scratch buffers (`encodeInto` + zero-slice decode) and real `node:sqlite`/`bun:sqlite` E2E verifier. |
| `hosts/cloudflare/` | Cloudflare Durable Objects SQLite MWS store (2 MiB `mws_spill`), CAS, epoch-fenced leases, Dynamic Worker Code Mode bridge, and Hot-Handle DO wrapper. |
| `hosts/cf-app/` | Deployable Cloudflare Worker + Durable Objects SQLite app with an authentic [`nds/clones`](https://github.com/nanocodexyz/nds) `<ChatGpt />` UI and Insta Code Mode SSE streaming. |
| `hosts/c/` | C embedding smoke test over `libnanocode.a` and `nanocode.h`. |
| `bench/` | Interleaved head-to-head benchmark harness (`measure.c` via `vfork + wait4`, `compare.mjs`, `REPORT.md`). |

## Highlights & Measured Performance

- **Near-zero durability overhead (native 100-turn interleaved MWS bench, 150 gates/round):**
  - `memory`: `23.3 µs/turn`
  - `glog` (BLAKE3 binary append-only MWS): `25.9 µs/turn` (`+2.6 µs/turn` overhead, `2.05 ms` 500-turn cold resume)
  - `sqlite` (WAL MWS, lazy FTS5, 128-gate keyframes): `54.6 µs/turn` (`+31.3 µs/turn` overhead, `2.20 ms` 500-turn cold resume)
- **Cloudflare Workers + DO SQLite:** 4–6 ms Worker startup, 248 KiB gz Worker upload, co-located DO SQLite durability overhead indistinguishable from 0 ms across 200-turn interleaved ABBA runs, byte-exact 2.2 MiB `mws_spill` chunking.
- **Model Auth Parity:** API keys, Claude OAuth + Subscription, Anthropic OIDC Federation (`jwt-bearer`), Anthropic Vertex/Bedrock, Codex ChatGPT OAuth (`ChatGPT-Account-Id`), Google ADC/Service Account/WIF Vertex, Antigravity Plan, Gateways, sticky `CredentialPool` with 401/403/429/529 cooldown rotation.

## Build & Verify

The Linux checks use Blood 0.0.26, Clang and LLD, Python 3.9+ with `prlimit` (util-linux), Bun 1.4.4 and Node 26 for Cloudflare tooling. The CLI simulation uses a development build. The five-turn Wasm benchmark smoke check leaves the published reports untouched.

```sh
# Native simulations, CLI, Wasm and host integrations (as in CI)
sh scripts/check-native.sh

# Relay (core and Cloudflare)
(cd relay && bun install --frozen-lockfile && bun run check)

# Native CLI (-Oz for 4.4 MB, -O3 for max throughput)
blood build nanocode.cli.main --opt z --lto full -o dist/nanocode-z
blood build nanocode.cli.main --opt 3 --lto full -o dist/nanocode

# Freestanding 0-import WASM + Split Resume WASM
blood build nanocode.abi --target wasm32-unknown-unknown --cdylib --opt z --lto full -o dist/nanocode.wasm
blood build nanocode.resume --target wasm32-unknown-unknown --cdylib --opt z --lto full -o dist/nanocode_resume.wasm

# TypeScript / Node 24 / Bun E2E verification & interleaved benchmarks
node hosts/ts/verify.mjs
bun hosts/ts/verify.mjs
node bench/compare.mjs

# Cloudflare Worker + nds ChatGPT UI
cd hosts/cf-app
mkdir -p wasm
cp ../../dist/nanocode.wasm ../../dist/nanocode_resume.wasm wasm/
bun install --frozen-lockfile && bun run build:ui
node local-server.mjs     # local Node 24 + node:sqlite
npx wrangler deploy       # deploy to Cloudflare Workers + DO SQLite
```

## License

MIT OR Apache-2.0
