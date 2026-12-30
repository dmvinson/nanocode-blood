# Relay client

Run commands from `relay/client`. Install Blood 0.0.26 and Clang 16+ with `wasm-ld` on PATH. On the Mac use an Apple Silicon machine with Xcode and the macOS 15+ and iOS 18+ SDKs.

```sh
blood check relay.view && blood lint relay.view
make test                         # web and Worker builds, then client coverage
make mac                          # apple/dist/mac/Relay.app
sh apple/build.sh preview         # Mac only: rebuild local Blood views on save
make sim                          # apple/dist/sim/Relay.app
```

`make web` writes the Worker assets to `dist/`. Only that directory belongs in web deployment. Apple libraries, C headers and ad hoc signed apps stay under `apple/dist/`.

### Components and theme

Project screens with `component(.Link { title: "Memory", target: .Memory })` or another variant in `view/components.blood`. The compiler checks required fields, allowed props, destinations and the exhaustive conversion to `Row`. Only that adapter constructs wire rows. Preserve the JSON names when changing the implementation. `coverage.mjs` reads `RowKind` from Blood and requires the production journeys to exercise every kind on both Wasm and native.

Edit `design/theme.mjs` and run `bun design/theme.mjs --write` to regenerate `web/tokens.css` and `apple/Tokens.swift`. Use `font: var(--type-row)` or `RelayTokens.font(.row)` for a row label. Both hosts bundle [Geist 1.10.0](https://github.com/vercel/geist-font/releases/tag/v1.10.0) with its SIL Open Font License. The web build checks generated files, token references and common style escapes. `web/relay.css`, the accounts stylesheet and `apple/Relay.swift` remain host adapters with platform-specific layout values. These source checks supplement Blood's type checks; they do not type-check arbitrary CSS or SwiftUI.

Run `bun design/check.mjs` to check these boundaries and compile the valid and invalid examples in a disposable copy of the client. CI runs this as `bun run check:design` from `relay/`.

Install the web bundler with `bun install --frozen-lockfile` in `relay/`. Run `bun run dev` there for local Wrangler with client rebuilds, or `bun run watch:web` for just the builder. Both watch `client/web/`, `client/view/`, `protocol/` and `workspace.blood`. A compiler or bundler failure leaves the last successful page available. Restart dev for changes to the Worker’s Blood kernel or plugins.

The main page embeds one release of the scripts, styles and Blood view. Visible tabs check `/release.txt` every minute (every two seconds on loopback) and on return to the tab. Leave an unsent message in the composer, switch to Apps, then change the page title in `web/index.html`. The old title should remain until you return to Messages and clear the draft. The new title should appear once, without changing the route. Active runs, unconfirmed sends and open credential forms also defer reload. The standalone accounts page never interrupts sign-in.

To replay a missed stream event in a disposable browser fixture, start with idle Scout on `#apps`. Withhold the socket notification, return a different 64-character lowercase hex digest from `/release.txt`, and dispatch `visibilitychange`. Answer the next `/api/state` GET with the current snapshot at revision + 1 and `runs: [{id:'missed', botId:'scout', threadId:'scout', text:'still streaming', status:'running'}]`. The GET must precede any reload. Open `#chat/scout` and check that “still streaming” appears in the same document. Clear `runs`, increment the revision and dispatch `online`, then `visibilitychange` after sync. Expect one reload on `#chat/scout`, even if the fixture keeps serving the old page.

The Mac preview keeps the current model while replacing the local Blood view and diagnostics. A failed compile, changed C header or undecodable screen leaves the previous view running. Restart for Swift or ABI changes. Neither iOS nor the private Mac target includes the preview loader.

For the private Mac app instead of the local preview, run `xcodegen generate` in `relay/ios`, open `Relay.xcodeproj`, select the **RelayMac** scheme and your signing team, and set `BLOOD` to the absolute compiler path. Archive for Apple silicon. The app uses Cloudflare Access, saves the workspace session in Keychain, and opens the default browser for ChatGPT sign-in. Use Developer ID signing and notarization for distribution outside the Mac App Store.

The local Apple builds use `http://localhost:8787` by default. Set `RELAY_URL` to override the Worker origin and `RELAY_TOKEN` to supply a local bearer token. These builds do not implement interactive Cloudflare Access sign-in. With a local Worker running and a booted iPhone simulator, launch from `relay/client`:

```sh
open apple/dist/mac/Relay.app
xcrun simctl install booted apple/dist/sim/Relay.app
xcrun simctl launch booted dev.relay.preview
```

## Screen contract

`view/view.blood` routes the owner's state and current account status to `chat.blood`, `apps.blood` and `tools.blood`. Reproject after an account change even when the transcript revision stays the same. `relay_view` returns the UTF-8 byte count, writes only when the buffer fits, and returns a negative value on invalid input. The same package builds to a freestanding Wasm module and native static libraries. Blood handles navigation, forms, messages, drafts, transport, accounts, media and diagnostics decisions. DOM and SwiftUI render controls, collect input and execute effects such as storage, clipboard access and HTTP.

Hosts watch `/api/events` for revisions and poll when disconnected. The signed iPhone app saves chat drafts and unconfirmed sends in a protected file excluded from backups. Web saves them in tab-scoped session storage when available. Retry uses the original client ID; reopening a chat never automatically resubmits an uncertain action.

## Client coverage gate

From `relay/`, run `bun run build && bun client/coverage.mjs`. The gate reads the compiler's inventory of `ClientCommand`, `*Event`, `*Action` and `*Capability` variants. Each event domain must have a matching `relay_<domain>` Wasm export. Give each variant a unique `@std.Json` name within its enum and exercise it in `<domain>.sim.mjs`. For a new client command, extend `commands.sim.mjs` so the view offers it, the form binds it and the Worker advances the workspace revision.

The gate observes actual ABI inputs and effects, including host calls. Replay a schedule with `bun client/coverage.mjs 42` or `bun client/coverage.mjs 43`. Compare behavior against independent host invariants, since seeing a capability does not establish that it was correct.

The gate compares two fresh Wasm runs with a native Blood library using the same C interface as Swift. It checks declared actions, not every input or ordering. A decision written only in a host is invisible to this inventory. Keep decisions in Blood and check rendering, OS permissions, secure storage and external sign-in on the relevant platform.

## Replay abrupt outbox loss

Web and signed Apple clients must save a new pending receipt before clearing the composer or starting a POST. A failed first save leaves the text and attachment available for another attempt. Retrying a committed receipt reuses its ID even when a later save fails.

The drafts journey discards both web maps and restores only the last successful `sessionStorage` write through the browser adapter. A failed write can lose a newer edit or leave an already confirmed send on disk. The next receipt must retire that send without clearing an unrelated edit. This models a same-tab reload, not closing the tab.

On a Mac with Blood 0.0.26 and a booted arm64 iOS simulator, run `sh apple/outbox.sh` from `relay/client` (set `SIMULATOR_UDID` if several simulators are running). Four processes share a disposable home. The real access-enabled model queues an attachment, exits with a POST outstanding, retries under a file-size limit, then restarts and receives a GET receipt before the POST fails. The last process checks the saved edit and empty outbox. The HTTP peer is local to the process. This exercises atomic file replacement failure, not physical disk exhaustion, device locking or live delivery.

## Replay sync decisions

After `await load(bytes)`, the named `syncDecision` export in `web/view.mjs` calls the same `relay_sync` as Swift. Supply `current` (the displayed revision), `target` (the highest socket hint so far), `connected` and `signedOut`. Start revisions at −1. Pass `event` for a socket revision, or `status` (0 for a lost response), `command`, `chat`, `clientId` (for a chat POST), `state` (the incoming owner snapshot) and `outbox` (pending identities and in-flight flags) for a response.

Before dispatch, pass `intent` with a candidate client ID. `send` returns the ID to use, or an empty string to suppress the send. Use `retry` for a specific queued ID and `fresh` for an explicit new native composition. Only local matching needs text, bot and attachment presence. Never pass attachment bytes. On the first snapshot, retire `missing` retries separately from confirmed deliveries: the run is absent, not acknowledged.

Only advance the displayed revision on `apply` and successful rendering. Consume `confirmed` client IDs even on older snapshots. `accepted` also covers direct POST acknowledgments: a newer retry can replace the previous receipt. Keep `target` across reconnects. After a GET, pass `pollOK` with the latest displayed revision and target to schedule `pollMs`. On socket close use `reconnectMs`. Stop both on `signOut`.

Replay with a pending retry for run `r` and client `old` alongside an unrelated draft. Start at revision 5, deliver socket hints 9 then 6 during a GET, and return revision 6 without the receipt. Expect a catch-up GET after 100 ms. Return revision 4 containing `r.retryClientId = "old"`: the retry clears, the draft stays, and the next GET still uses `since=6`. Return revision 10 with `messages: null`: decoding fails and the next GET must still use `since=6`. A valid 9 ends catch-up. A 401 followed by a delayed 200 must leave the session signed out.

## Local checks

1. Create a bot, choose an avatar and model, then leave a draft. Open Apps → Request an app. Check that the draft remains on that device and nothing was sent.
2. Create a second bot. In Settings → Memory, select the first bot, add two memories and share just one with the second bot. Check the sharing status on both clients.
3. Choose New group in the Messages menu. The recipient picker must offer members only. Check a running reply while selecting older text and scrolling away from the end.
4. Open Settings → Connections and connect a trusted MCP server. Set a read-only tool to Ask first for one bot and leave the other off. Submit JSON, review the exact arguments in Approvals, reject the request and turn access off. Only read-only tools offer automatic runs.

From `relay/`, run `make -C client web`, `bun client/coverage.mjs`, then `bun client/browser-parity.mjs`. Coverage writes synthetic checkpoints to `client/.blood/controls.json`. Chromium and the `ios/parity.yml` XCUITest schemes render those same checkpoints. Run `sh ios/archive.sh parity` to generate the test project, then test both schemes as in the Relay workflow. Regenerate the normal project before archiving. The gate checks rendered controls, not live OAuth, OS permission grants, or delivery of push notifications.

On iPhone, tap the active Messages tab, then tap Search to find bots and groups. Check that switching to Apps and back preserves drafts. The signed app adds account sign-out in Settings. Check spoken VoiceOver output, keyboard avoidance and scrolling with a long live reply on a device before release.
