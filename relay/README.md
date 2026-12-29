# Relay

Messages and Apps use the same owner-only Cloudflare workspace. The browser and Apple hosts render a shared Blood client. The Worker runs Relay’s Blood kernel and plugins as WebAssembly.

## Tardigrade and the Worker boundary

`runtime/tardigrade.sh` downloads and verifies a pinned [Tardigrade](https://github.com/clavia-labs/tardigrade/tree/7f6f01e859aaa757f549ba08a4f460b9be7d36d8/blood) archive on first build (curl, shasum and tar required). The Blood workspace imports its atoms, core, agent, libraries and model packages directly. The upstream TypeScript adapter is not bundled.

`runtime/kernel/command.blood` decides whether to reject, replay or commit a chat command. `ws_actor.blood` initializes a Tardigrade graph from existing runs or restores its checkpoint and replays the last commit. The graph tracks revision, run status and pending dispatches. Message contents and credentials stay outside the graph. `provider_graph.blood` records generation separately from publication so a restart can publish saved output without repeating generation.

`runtime/kernel/host.blood` declares the host interface. The Bun build generator `runtime/bindings.mjs` maps it to platform APIs, validates Wasm imports and emits the JavaScript bridge and Worker entrypoints in `runtime/dist/`. Asynchronous calls use WebAssembly JSPI. Edit the Blood handlers for application behavior and the generator for new platform bindings. The simulator supplies controlled I/O through the same bridge.

## Try the local build

Use Bun 1.4.4, Make, Clang and LLD (including `wasm-ld`), and [Blood 0.0.26](https://github.com/anomalyco/blood/releases/tag/v0.0.26). Keep the compiler's `std-store` next to its executable and add that directory to `PATH`. From `relay/`:

```sh
bun install --frozen-lockfile
bun run build
bun run check:core
```

For the full suite, run `bun run check` (build, core and Cloudflare). Only the Cloudflare toolchain needs Node 26: `bun run check:cloudflare`, `bun run demo`, `bun run dev` and Wrangler deployment. The demo uses Wrangler even on loopback. Keep these on Node until [Bun supports Miniflare's dispatcher](https://github.com/oven-sh/bun/issues/39247) and both the isolation and restart checks pass under Bun. Production runs on workerd.

Run `bun run demo` and open the printed loopback URL. The demo uses a disposable workspace, generated local authentication and fixture responses. Anyone with access to that local demo can use it. Keep real data out of it. Closing the browser leaves the Worker running; restarting the demo resets the workspace.

1. Ask Scout for a packing list. Leave a draft in the composer, open Pack List from Apps, check an item, then go back to Messages.
2. Share Scout's shortlist with Writer. The budget stays private. Change the Big Sur campsite and compare Expenses and Field Notes.
3. Propose a simulated send, approve it and edit the note. The prior approval no longer authorizes delivery. No message leaves the demo.

## Update Apps without rebuilding the phone app

Change the tiles in `launcher` in `runtime/kernel/hist_plugins.blood`, rebuild and deploy the Worker. On the first workspace read after a change, Relay advances the existing sync revision. Open clients pick it up through the same socket or poll as a message. Redeploying an identical layout does nothing. Restoring an earlier layout advances the revision again, without reverting workspace data.

Version 1 accepts a new order and short titles for Connections, Saved facts and Approvals, each exactly once. The disposable fixture workspace uses a separate trip layout. The shared Blood view supplies the controls, commands and live values. An unsupported or malformed layout falls back to the built-in tiles. Older builds ignore the extra field. Adding a native component or a new destination still requires an app build.

## Connect MCP tools

Open Apps → Connections and add the sample server. Set Scout's `weather` to Auto and `post_note` to Ask. Message Scout `weather Carmel` or `post note Meet at noon`. Review the exact arguments in Approvals. Results appear there after approval. The demo never contacts a real MCP server.

In a live workspace use the web client to add a Streamable HTTP endpoint with no authentication, bearer token, custom headers or OAuth. Register `https://<workspace>/mcp-callback` for OAuth when using an existing client. For local-process servers, configure the [optional stdio Worker](mcp/stdio/README.md). Never paste credentials in a message. The Worker stores connection credentials separately from client state.

Each tool starts off for every bot. Only give Auto to trusted servers: the server supplies its own read-only hint. Other tools require a decision on every call. Refreshing a changed tool removes its grant. A bot can make up to six sequential MCP calls in its own DM. Groups inherit no MCP grants. Relay returns results to the selected provider, including after approval. If delivery is uncertain, check the remote service before repeating the action.

## Accounts and conversation history

Choose a [workspace account](provider/README.md) per bot. Each device authenticates separately to the workspace. Claude and Zen keys persist across Worker restarts. A managed ChatGPT session is shared only while the credential object stays in memory.

Relay sends the provider recent complete turns and hierarchical excerpts of earlier turns, within a 64 kB serialized history budget. The current prompt, attachment and shared facts are separate. Up to twelve history reads per turn can search, zoom or look up UTC dates. These reads require no MCP grant and operate only on authorized history. A nonmember receiving a reassigned prompt gets no history. Revoking a fact invalidates pending tool requests that depend on it. It cannot recall data a provider already received.

The first write to an older workspace converts its inline transcript into separate message and run records. Back up the workspace before rollout: older Workers cannot read the new layout. Full sync and history selection still read the whole transcript. `bun runtime/history.sim.mjs 42` exercises conversion, restart, replay, exact recall and revocation with synthetic conversations.

## Trace a send privately

Open Settings → Debug → Message diagnostics on web, iPhone or Mac. Refresh to fetch recent server events. Select a run on web or match its short ID across devices. A retry or approval resume keeps the run and starts another attempt. A repeated receipt has no attempt because the original attempt may already have ended.

Read from the bottom up. Auth measures the Worker’s successful owner check. Dispatch is the enqueue response; claim measures time from queueing to the Run starting. First delta and provider duration both start at the stream call and include any intervening tool work. The Run sends those timings with its result, so they can be absent during a stall. Pending means check Approvals; uncertain means verify the remote action before retrying. Publish completed means the Workspace saved the result. Check device sync and Blood render next. Render measures view generation, not pixels appearing on screen. Notification OK means APNs accepted the request, not that a phone displayed it.

`GET /api/diagnostics` requires owner access and returns only event names, outcomes, timestamps, durations and opaque run/attempt IDs. No client events are uploaded. Each client keeps up to 128 events in memory. The Workspace keeps one bounded snapshot of 128 events, at most eight unrelated to a run. Events expire from view after 24 hours; old snapshot bytes are replaced at the next checkpoint, not by a scheduled purge. Claims, publication, cancellation and attempted push delivery checkpoint the buffer. Eviction can lose later events. Diagnostics never change the conversation revision. Automatic Worker logs and tracing are disabled to keep request URLs out of telemetry.

## Replay a cross-device failure

From `relay/` with Bun 1.4.4 and Blood 0.0.26, run `bun install --frozen-lockfile` and `bun run build` first. Rebuild after changing Blood. No workspace, device or provider account is required.

```sh
bun run campaign --start 0 --seeds 1000
bun run campaign --replay '{"seed":5,"faults":[105]}'
```

The second command revokes and restores a tool grant during the MCP handshake. The approval must remain invalidated and no write may leave Relay. Each campaign runs every input twice, comparing client revisions, alarms, model and tool calls, diagnostics, messages and rendered rows. On failure it prints a seed and fault bytes, never the trace. Keep the code revision with that input. The reducer deletes groups and then individual faults while preserving the failure signature. A stable result is minimal under single deletions, not necessarily the shortest possible input. An explicit replay uses the supplied bytes unchanged.

`runtime/schedules/transcript.blood` draws up to 16 bytes from `std.Tape`. The low four bits identify the site, the high four select a variant where applicable. The seed modulo three selects ChatGPT, Zen or Claude respectively. A separate tape per phase schedules reads, delayed deliveries, client restarts, resends, actor evictions and alarms. Removing fault bytes preserves those choices, even when a retry phase disappears. An empty array still runs the seeded interleaving.

| Sites | Faults in order |
| --- | --- |
| 0–3 | Lost send acknowledgment, actor restart, failed alarm registration, lost dispatch or reply |
| 4–7 | Duplicate alarm, lost publication or reply, alarm delay/reordering, dropped progress |
| 8–11 | Failed approval wake, reject or revoke before/during dispatch, lost write response, replay decision after restart |
| 12–15 | Stale snapshots, provider deadline, socket reconnect, expired push token |

`check:core` first requires [client action coverage](client/README.md#client-coverage-gate). It rejects missing event exports, unexercised declared actions and differences between native Blood and Wasm traces.

The campaign drives the Worker router, Workspace, Run, shared Blood forms, drafts, transport, sync and view, provider adapters, HTTP MCP and notification code. Three simulated clients keep independent snapshots and outboxes. The host controls clocks, IDs, alarms, copying storage, sockets, deadlines and outbound responses. It drains background work at checkpoints. External HTTP peers are synthetic. ChatGPT token acquisition and Cloudflare Access use substitutes here; `bun run simulate:providers` exercises signed sessions separately in local workerd. Production ChatGPT credentials still disappear on eviction. Signature bytes are outside replay equality.

The campaign samples one chat and approval journey. At scheduled steps it inspects durable rows independently of Tardigrade, checks intermediate transcript order and rejects stale reads that replace newer snapshots. It drains remaining alarms before checking convergence. It does not explore arbitrary instruction order, torn writes, live services, OS storage, browser layout or SwiftUI scheduling. Run the [client checks](client/README.md) and real boundary checks separately. `bun run check` includes the first 1,000 seeds. The nightly workflow adds ten rotating shards of 1,000.

## What the checks cover

`bun run verify` checks the production Blood transition function against an independent protocol for all 140 combinations of state, event and attempt validity. Every reachable state has a path to completion. This assumes the host reports attempt validity correctly and preserves state on rejection. It does not guarantee fair scheduling or eventual delivery.

The same gate checks 504 command cases: seven source states, three membership arrangements, two invocation lock states and twelve command/receipt combinations. It checks that only a matching receipt can replay, only queued replays wake the queue, and replacement attempts preserve the invocation ledger. This finite model assumes valid host projections, fixed IDs and a valid text payload. It does not verify storage or JSON decoding.

The bounded gate also checks 1,280 recall observations for one fact, two possible recipients and an unknown identity, plus 120 simulated-send transitions for one proposal. It checks 5,184 Wasm receipt decisions against initial, newer, equal and older snapshots, and 1,824 transcript transitions including legacy migration and positions 2 and 10. Storage assumes synchronous copying, complete saves, append-only messages and stable run positions. These counts cover the specified finite domains only. A missing or incomplete verdict fails the gate.

The same command samples 64 Blood `std.Tape` schedules of 64 plugin commands. After each command it checks draft approvals, simulated receipts and private recall. An edit must invalidate approval even when a later edit restores the original text. From `plugins/`, use `blood test --offline --seed 7 domain/scenario_tests.blood` or replace `--seed 7` with `--replay` and the failing tape token.

After `bun run build`, `bun run simulate` runs 16 schedules twice through the Worker objects, Blood kernel and shared Wasm chat view. Replay one with `RELAY_SEED=7 bun run simulate`. Blood draws dispatch, alarm order, delays, duplicates and restarts from `std.Tape` before execution. The host supplies time, IDs and provider faults. The simulation checks prompt/reply ordering, receipt reconciliation after missed acknowledgments, retries and stale streams against synthetic owner data. These are sampled schedules. Real Cloudflare persistence, network behavior and native rendering need separate checks.

After `bun run build`, run `bun runtime/replay-diagnostics.mjs 42` with any unsigned 32-bit seed. It drives Worker routing, Workspace and Run, the fixture MCP manager and the Blood view twice with a controlled clock, IDs, storage, alarms and provider. It checks trace equality, retry and approval correlation, recovery from lost RPCs, timing, privacy and retention. The separate exhaustive check covers every reachable size, ambient count, oldest ambient index and incoming event class in the compiled Blood eviction policy. It does not prove the host, network or provider correct.

`node acceptance.mjs` uses a separate local Wrangler workspace and restarts the Worker against the same SQLite storage. It exercises signed-out access, parallel runs, reconnection, app state, sharing, revocation, editing an approved draft and retrying simulated delivery. Run it after building the client and both Worker modules.

`sh isolation/check.sh` builds two versions of a Blood probe. In local workerd a control can read a sample budget and reach a loopback fetch handler. The restricted plugin can only count packing items. Both versions run under one loader without redeploying. This test loader is separate from the application: Relay only runs bundled plugins.

## Keep the live workspace separate

The checked-in configuration disables workers.dev and preview URLs. For an isolated staging setup, protect the hostname with Cloudflare Access and configure `ACCESS_TEAM` (team slug), `ACCESS_AUD` (application audience) and `OWNER_EMAIL`. The Worker checks the signed assertion before serving either assets or data. Never set `LOCAL_TOKEN` or `RELAY_FIXTURES` on a hosted Worker. Keep credentials out of the repo and the app state.

Local tests cannot establish that Access, ChatGPT subscription billing, or the Executor account work on a deployed Worker. Verify those separately before using real data. Do not connect a paid API key as a fallback.
