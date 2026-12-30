# Relay

Messages and Apps use the same owner-only Cloudflare workspace. The browser and Apple hosts render a shared Blood client. The Worker runs one WebAssembly kernel with trusted built-ins linked directly into it.

## Tardigrade and the Worker boundary

`workspace.blood` builds separate client, kernel and simulation targets. The client and domain depend only on `relay.protocol`, which defines the command vocabulary. The client cannot import the domain. The kernel links the domain and five pinned [Tardigrade packages](https://github.com/clavia-labs/tardigrade/tree/7f6f01e859aaa757f549ba08a4f460b9be7d36d8/blood). Only tests link the kernel to the view and schedules.

To update Tardigrade, copy the unmodified atoms, core, agent, libraries and model directories from upstream `blood/` and the root MIT license into `vendor/tardigrade`. Update the revision here and regenerate `vendor/SHA256SUMS` with `find vendor/tardigrade -type f | LC_ALL=C sort | xargs shasum -a 256 > vendor/SHA256SUMS`. The kernel build checks these files offline. The upstream TypeScript adapter is not bundled.

`domain/command.blood` takes a typed chat command and either a new assignment, a recorded receipt or an existing assignment. Blood validates the prompt and attachment and compares redeliveries with the original payload. A commit carries the graph action, row changes and receipt together. Native simulation and the Worker consume the same decision.

`runtime/kernel/ws_actor.blood` initializes a Tardigrade graph from existing runs or restores its checkpoint and replays the last commit. At restore and after each commit, Blood reads the revision and typed run statuses from the graph. Handlers use those statuses even when a stored transcript row needs repair. Message contents and credentials stay outside the graph. `provider_graph.blood` records generation separately from publication so a restart can publish saved output without repeating generation.

Each workspace edit keeps its graph in Blood. `advance_workspace` produces the checkpoint and an ordered list of run slots to write, shared by native replay and the Worker. Every change to a run must include a move for its slot, even when the status stays the same (streaming progress). The loader also marks legacy rows and projection repairs. `ws_store` writes each affected slot once and appends new messages. It does not compare serialized transcripts.

`runtime/kernel/host.blood` groups imports by capability. `Values` manipulates invocation-local handles. Time, randomness, storage reads, storage writes, network and other effects require separate services in the caller’s `needs` list. `runtime/effects-check.mjs` checks compiler declarations against the generated bindings and simulation witnesses. The Bun build generator `runtime/bindings.mjs` emits the JavaScript bridge and Worker entrypoints in `runtime/dist/`. Asynchronous calls use WebAssembly JSPI. Edit the Blood handlers for application behavior and the generator for new platform bindings. The simulator supplies controlled I/O through the same bridge.

### Measuring host objects

Keep workspace records, runs, history selection, provider frames and MCP operations as Blood values. Use `host_json` when a typed value must cross into storage, RPC or a platform API. Preserve opaque handles when identity matters, when a cache must survive a Wasm invocation, or when structured clone must preserve the original UTF-16 code units. The owner response can reuse stored messages without decoding and re-encoding every body.

The migration reduced direct object and array construction sites from 187 to 30. Parse, clone and conversion sites rose from 39 to 74. Count both: moving a call behind `host_json` still creates a host value. To repeat the source audit from `relay/`:

```sh
for calls in 'obj|arr|Values\.(object|array)' 'parse|host_json|Values\.sync_(parse|clone|fromEntries)'; do
  rg --no-filename -oP "(?<![.\w])($calls)\(" runtime/kernel -g '*.blood' -g '!{host,checks,integrations,*spec,*tests}.blood' | wc -l
done
```

These are call sites, not allocation counts. Run `bun runtime/equivalence.mjs` to compare actual synchronous calls and bytes copied. At 32 queued runs, sending a message went from 18 direct constructors and 6 conversions to 5 and 13. Total synchronous calls fell from 688 to 381, but copying typed rows across Wasm increased traffic from 11,260 to 21,833 bytes. Avoid converting an opaque payload just to lower the constructor count.

## Try the local build

Use Bun 1.4.4, Make, Clang and LLD (including `wasm-ld`), and [Blood 0.0.26](https://github.com/anomalyco/blood/releases/tag/v0.0.26). Keep the compiler's `std-store` next to its executable and add that directory to `PATH`. From `relay/`:

```sh
bun install --frozen-lockfile
bun run build
bun run check:core
```

For the full suite, run `bun run check` (build, core and Cloudflare). Only the Cloudflare toolchain needs Node 26: `bun run check:cloudflare`, `bun run dev` and Wrangler deployment. Keep these on Node until [Bun supports Miniflare's dispatcher](https://github.com/oven-sh/bun/issues/39247) and both the isolation and restart checks pass under Bun. Production runs on workerd.

See the [client guide](client/README.md) for local builds and device checks. Create a bot in Messages and select a model. Use **Settings** for Accounts, Connections, Memory, Approvals and Diagnostics. **Apps → Request an app** opens a bot conversation without sending a message.

## Update workspace settings without rebuilding the phone app

Change the tiles in `launcher` in `runtime/kernel/hist_plugins.blood`, rebuild and deploy the Worker. On the first workspace read after a change, Relay advances the existing sync revision. Open clients pick it up through the same socket or poll as a message. Redeploying an identical layout does nothing. Restoring an earlier layout advances the revision again, without reverting workspace data.

Version 1 accepts a new order and short titles for Connections, Memory and Approvals, each exactly once. The client displays the legacy default memory title as **Memory**. The shared Blood view supplies the controls, commands and live values. An unsupported or malformed layout falls back to the built-in tiles. Adding a native component or a new destination still requires an app build.

## Connect MCP tools

Open Settings → Connections on web, iPhone or Mac. Add a Streamable HTTP endpoint with no authentication, bearer token, custom headers or OAuth. Register `https://<workspace>/mcp-callback` for OAuth when using an existing client. The workspace completes the exchange and returns you to the client that started it. For local-process servers, configure the [optional stdio Worker](mcp/stdio/README.md). Never paste credentials in a message. The Worker stores connection credentials separately from client state.

Each tool starts off for every bot. Only give Auto to trusted servers: the server supplies its own read-only hint. Other tools require a decision on every call. Refreshing a changed tool removes its grant. A bot can make up to six sequential MCP calls in its own DM. Groups inherit no MCP grants. Relay returns results to the selected provider, including after approval. If delivery is uncertain, check the remote service before repeating the action.

## Accounts and conversation history

Choose a [workspace account](provider/README.md) per bot. Each device authenticates separately to the workspace. Claude and Zen keys persist across Worker restarts. For ChatGPT, connect on an iPhone or Mac and reopen Relay there to restore the workspace after eviction. Browser-only sign-ins last until eviction.

In a bot’s direct chat, try “Please spawn subagents using GLM-5.3 and Claude Sonnet 5.6 to compare the north and south trails for a first-time hiker.” Use one to four distinct names from the model picker. If a name like “Sonnet” could mean several models, Relay asks which ones you want before sending the task. For custom IDs, use this shortcut:

```text
/agents zen:glm-5.3 anthropic:claude-sonnet-5-5
Compare the north and south trails for a first-time hiker.
```

Relay sends the task to the selected models in parallel. The bot’s configured model receives the task and labeled answers and posts one reply. Each call can incur charges. This mode excludes attachments, bot instructions, memories, prior messages and tools. It stops on failure without switching providers. If interrupted before the combined reply is saved, Retry runs the whole batch again.

Relay sends the provider recent complete turns and hierarchical excerpts of earlier turns, within a 64 kB serialized history budget. The current prompt, attachment and shared facts are separate. Up to twelve history reads per turn can search, zoom or look up UTC dates. These reads require no MCP grant and operate only on authorized history. A nonmember receiving a reassigned prompt gets no history. Revoking a fact invalidates pending tool requests that depend on it. It cannot recall data a provider already received.

The first write to an older workspace converts its inline transcript into separate message and run records. Back up the workspace before rollout: older Workers cannot read the new layout. Unchanged polls and socket greetings validate the header and actor image without listing messages or runs. Full sync and history selection still read the whole transcript. `bun runtime/history.sim.mjs 42` exercises conversion, restart, replay, exact recall and revocation with synthetic conversations.

## Trace a send privately

Open Settings → Debug → Message diagnostics on web, iPhone or Mac. Refresh to fetch recent server events. Select a run on web or match its short ID across devices. A retry or approval resume keeps the run and starts another attempt. A repeated receipt has no attempt because the original attempt may already have ended.

Read from the bottom up. Auth measures the Worker’s successful owner check. Dispatch is the enqueue response; claim measures time from queueing to the Run starting. First delta and provider duration both start at the stream call and include any intervening tool work. The Run sends those timings with its result, so they can be absent during a stall. Pending means check Approvals; uncertain means verify the remote action before retrying. Publish completed means the Workspace saved the result. Check device sync and Blood render next. Render measures view generation, not pixels appearing on screen. Notification OK means APNs accepted the request, not that a phone displayed it.

`GET /api/diagnostics` requires owner access and returns only event names, outcomes, timestamps, durations and opaque run/attempt IDs. No client events are uploaded. Each client keeps up to 128 events in memory. The Workspace keeps one bounded snapshot of 128 events, at most eight unrelated to a run. Events expire from view after 24 hours; old snapshot bytes are replaced at the next checkpoint, not by a scheduled purge. Claims, publication, cancellation and attempted push delivery checkpoint the buffer. Eviction can lose later events. Diagnostics never change the conversation revision. Automatic Worker logs and tracing are disabled to keep request URLs out of telemetry.

## Replay a cross-device failure

From `relay/` with Bun 1.4.4 and Blood 0.0.26, run `bun install --frozen-lockfile` and `bun run build` first. Rebuild after changing Blood. No workspace, device or provider account is required.

```sh
bun run campaign --start 0 --seeds 1000
bun run campaign --replay '{"seed":5,"faults":[{"site":"permission","variant":6}]}'
```

The second command revokes and restores a tool grant during the MCP handshake. The approval must remain invalidated and no write may leave Relay. Two Bun processes compare client revisions, alarms, model and tool calls, diagnostics, messages and rendered rows. They reuse the process pair across seeds, then start a fresh pair to confirm a minimized failure. The reducer drops groups and then individual actions only when the prerequisites and failure fingerprint still match. A local revision identifies the base commit, so keep any uncommitted edits too.

Run `bun runtime/replay.mjs --replay campaign-5.json` with the file named on failure. Files contain a schema version, revision, lane, seed, synthetic actions and a property fingerprint, never the full trace. `bun runtime/replay.mjs --corpus` runs each saved regression in a new pair. CI retains failing inputs and rotates the nightly seed ranges across histories, concurrency, storage, scripted chat, network and the main campaign.

`runtime/schedules/world.blood` provides `FaultSource` with either `Sample` (`std.Tape`) or `ReplayFaults` (explicit inputs). Blood chooses the phases and client actions. The seed modulo three selects ChatGPT, Zen or Claude respectively. A separate tape per phase schedules reads, delayed deliveries, client restarts, resends, actor evictions and alarms. An empty array still runs the seeded interleaving. Build 8 byte arrays still work: the low four bits identify the site and the high four select a variant. For example, `[105]` selects the handshake race above.

| Sites | Faults in order |
| --- | --- |
| 0–3 | Lost send acknowledgment, actor restart, failed alarm registration, lost dispatch or reply |
| 4–7 | Duplicate alarm, lost publication or reply, alarm delay/reordering, dropped progress |
| 8–11 | Failed approval wake, reject or revoke before/during dispatch, lost write response, replay decision after restart |
| 12–15 | Stale snapshots, provider deadline, socket reconnect, expired push token |

`bun run check:simulation` runs inside `check:core`. The [client coverage gate](client/README.md#client-coverage-gate) compares native Blood with Wasm and requires explicit predictions for device capabilities. The fault gate reads the compiler's declarations and checks each site in isolation against a no-fault run, excluding coverage metadata. Blood tracks requested, eligible, delivered and observed faults. A blocked write cannot witness a lost response. Zero jitter is a control. Disabling either clock delay or queue reordering must fail independently.

The Worker build checks compiled imports against `runtime/effects.mjs` and the binding policies in `runtime/bindings.mjs`. Classify each operation as pure, a port on a supplied object, or a provider supplied by the world. External operations require a failure policy and a result check. A missing provider stops simulation instead of calling a live service. These checks enforce the boundary, not the semantics of every implementation.

### Script a model and reproduce a failure

Following [OpenCode's TestLLM](https://github.com/anomalyco/opencode/blob/7c9f125711a2dc8b62564c0833b64287ffad9b30/packages/ai/test/lib/testing.ts), `syntheticUpstream` consumes one reply per matching request. Blood checks prompt, call ID and result expectations before advancing. The adapter encodes provider-specific SSE so the real parsers and tool loop run. Use synthetic data only.

```js
const upstream = syntheticUpstream('anthropic', [
  { prompt: 'Route?', status: 429 },
  { prompt: 'Route?', chunks: ['partial'], truncate: true },
  { prompt: 'Route?', chunks: ['North ', '🌲'] },
])
```

See `provider/fake-sim.mjs` for the complete restart and retry journey. `upstream.assertDone()` rejects unused replies; `upstream.replay()` creates a fresh peer. For a tool turn, supply `{ tool, id, args }` with JSON argument text, then `{ callId, result, chunks }` to check the continuation. The default Notes script echoes the actual tool result.

- `bun provider/network.sim.mjs 42` exercises stream damage, deadlines, cancellation, backpressure and token refresh boundaries. Append a case index to isolate a failure.
- `bun runtime/replay.mjs --lane concurrent --seeds 75` orders a second send, cancellation or permission change against a paused stream, saved generation or MCP handshake. The corpus also crashes after generation, releases the stale publication and checks that recovery reuses the saved reply.
- `bun runtime/storage.sim.mjs 42` interrupts submit, generation, publication and cleanup. Abrupt loss reopens committed snapshots without draining pending work. Corruption cases use manual restoration. The generated bindings abort the actor on a synchronous KV write or delete error to roll back the current batch. `node runtime/storage.workerd.mjs` forces oversized SQLite writes at three points, verifies rollback and retries the same receipt. It also checks actor loss before commit and after sync. These checks do not simulate physical disk exhaustion. See [device outbox recovery](client/README.md#replay-abrupt-outbox-loss) for browser and simulator boundaries.
- `bun runtime/histories.mjs --start 42 --steps 2048` interleaves three clients editing a fixture note, changing approval state, disconnecting and signing back in. Blood rejects shrink candidates that lose a prerequisite. Replay the resulting action list with `bun runtime/histories.mjs --replay history-42.json`.

The campaign drives the Worker router, Workspace, Run, shared Blood forms, drafts, transport, sync and view, provider adapters, HTTP MCP and notification code. Three simulated clients keep independent snapshots and outboxes. The host controls clocks, IDs, alarms, copying storage, sockets, deadlines and outbound responses. It drains background work at checkpoints. External HTTP peers are synthetic. ChatGPT token acquisition and Cloudflare Access use substitutes here; `bun run simulate:providers` exercises signed sessions and device recovery separately in local workerd. Signature bytes are outside replay equality.

The campaign samples one chat and approval journey. At scheduled steps it inspects durable rows independently of Tardigrade, checks intermediate transcript order and rejects stale reads that replace newer snapshots. It drains remaining alarms before checking convergence. It does not explore arbitrary instruction order, torn writes, live services, OS storage, browser layout or SwiftUI scheduling. Run the [client checks](client/README.md) and real boundary checks separately. `bun run check` includes the first 1,000 seeds. The nightly workflow adds ten rotating shards of 1,000.

## What the checks cover

`bun run check:core` runs `bun run lint` across the Relay Blood workspaces. Warnings fail the gate. The protocol checks include all 49 approval state/event pairs, including the distinction between revocation during preparation and after dispatch. New tool requests have a durable creation sequence. Older requests retain their previous order because their creation times are unknown.

`bun run verify` checks the production Blood transition function against an independent protocol for all 154 combinations of seven source states, eleven actions (including revocation) and two attempt-validity values. Every reachable state has a path to completion. It also checks 112 publication cases, including duplicate waits that rearm a lost alarm, and 16 approval-resume cases. These checks assume the host reports attempt validity and request identity correctly and preserves state on rejection. They do not guarantee fair scheduling or eventual delivery.

The same gate checks 504 command cases: seven source states, three membership arrangements, two invocation lock states and twelve command/receipt combinations. It checks rejection codes, receipt and patch identities, wakeups and replacement attempts against fixed host projections and a valid text payload. Every accepted protocol edge also runs against a frozen six-status `workspace.v1` checkpoint. The replay checks the encoded destination, coalesced repairs and outstanding dispatches. Run `blood test --offline --engine native runtime/kernel/task_spec.blood` to replay the matrix.

`runtime/kernel/policy_spec.blood` checks one bot and tool across 120 grant changes and 720 approval decisions, including closed requests after revocation. It checks 455 model strings (five prefixes and up to two characters from a nine-character alphabet), 224 serialized continuations and 54 ledger extensions at lengths 0–13. These finite checks cover local policy, not remote providers or MCP transport.

The bounded gate also checks 1,280 recall observations for one fact, two possible recipients and an unknown identity, plus 120 simulated-send transitions for one proposal. It checks 5,184 Wasm receipt decisions across four snapshot ages and six run statuses, then repeats them without outbox targets. The 2,432 transcript transitions include legacy migration, missing message IDs, stale statuses and positions 2 and 10. Both commits in a warm migration must write exactly the expected rows. Storage assumes synchronous copying, complete saves, append-only messages and stable run positions. These counts cover the specified finite domains only. A missing or incomplete verdict fails the gate.

The Worker simulation crosses four file names, four MIME types and eight payloads. Rejection must leave no receipt, file or work. All 18 valid uploads must survive restart, reject substitution, replay without another run and deliver the exact bytes at claim. Duplicate publication must leave a single reply. This uses in-memory storage, not live Cloudflare KV.

The verifier compares executed test names and paths with the Blood workspace listing. It separately samples 64 Blood `std.Tape` schedules of 64 built-in commands. After each command it checks draft approvals, simulated receipts and private recall. An edit must invalidate approval even when a later edit restores the original text. Replay that case with `blood test --offline --engine native --seed 1 domain/scenario_tests.blood`.

`blood test --offline --engine native --seed 0 runtime/kernel/native_tests.blood` runs the client reducers, command decisions, workspace and run graphs, MCP admission and scripted model stream in one Blood process. It reconstructs graphs from encoded images, including a saved output without a receipt and a publication receipt in the wrong slot. The harness supplies synthetic rows, identities and delivery order. It does not run HTTP, SQLite, SwiftUI or the DOM. `bun run verify` requires a completion witness for every seed and all 12 device, claim-order and provider combinations across 64 seeds.

`bun runtime/equivalence.mjs` compares a Worker journey against frozen Phase 14 observations and reopens its queued workspace. Set `PHASE14_RUNTIME` to a separately built Phase 14 `relay/runtime` directory to test the reverse direction and compare both client projections. The profile counts synchronous imports and bytes crossing the Wasm boundary separately from response bytes. Owner responses still read full history, and the graph still visits run slots.

After `bun run build`, `bun run simulate` runs 16 schedules twice through the Worker objects, Blood kernel and shared Wasm chat view. Replay one with `RELAY_SEED=7 bun run simulate`. Blood draws dispatch, alarm order, delays, duplicates and restarts from `std.Tape` before execution. The host supplies time, IDs and provider faults. The simulation checks prompt/reply ordering, receipt reconciliation after missed acknowledgments, retries and stale streams against synthetic owner data. These are sampled schedules. Real Cloudflare persistence, network behavior and native rendering need separate checks.

After `bun run build`, run `bun runtime/replay-diagnostics.mjs 42` with any unsigned 32-bit seed. It drives Worker routing, Workspace and Run, the fixture MCP manager and the Blood view twice with a controlled clock, IDs, storage, alarms and provider. It checks trace equality, retry and approval correlation, recovery from lost RPCs, timing, privacy and retention. The separate exhaustive check covers every reachable size, ambient count, oldest ambient index and incoming event class in the compiled Blood eviction policy. It does not prove the host, network or provider correct.

`node acceptance.mjs` uses a separate local Wrangler workspace and restarts the Worker against the same SQLite storage. It exercises signed-out access, parallel runs, reconnection, app state, sharing, revocation, editing an approved draft and retrying simulated delivery. Run it after building the client and both Worker modules.

`sh isolation/check.sh` builds two versions of a Blood probe. In local workerd a control can read a sample budget and reach a loopback fetch handler. The restricted plugin can only count packing items. Both versions run under one loader without redeploying. This test loader is separate from the application: Relay only runs bundled plugins.

## Keep the live workspace separate

The checked-in configuration disables workers.dev and preview URLs. For an isolated staging setup, protect the hostname with Cloudflare Access and configure `ACCESS_TEAM` (team slug), `ACCESS_AUD` (application audience) and `OWNER_EMAIL`. The Worker checks the signed assertion before serving either assets or data. Never set `LOCAL_TOKEN` or `RELAY_FIXTURES` on a hosted Worker. Keep credentials out of the repo and the app state.

Local tests cannot establish that Access, ChatGPT subscription billing, or the Executor account work on a deployed Worker. Verify those separately before using real data. Do not connect a paid API key as a fallback.
