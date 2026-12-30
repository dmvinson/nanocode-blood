# Relay client

Run commands from `relay/client`. Install Blood 0.0.26 and Clang 16+ with `wasm-ld` on PATH. On the Mac use an Apple Silicon machine with Xcode and the macOS 15+ and iOS 18+ SDKs.

```sh
blood check relay.view && blood lint relay.view
make test                         # web build and Bun tests against the compiled module
make mac                          # apple/dist/mac/Relay.app
sh apple/build.sh preview         # Mac only: rebuild local Blood views on save
make sim                          # apple/dist/sim/Relay.app
```

`make web` writes the Worker assets to `dist/`. Only that directory belongs in web deployment. Apple libraries, C headers and ad hoc signed apps stay under `apple/dist/`.

Install the web bundler with `bun install --frozen-lockfile` in `relay/`. Run `bun run dev` there for local Wrangler with client rebuilds, or `bun run watch:web` for just the builder. Both watch `client/web/`, `client/view/`, `protocol/` and `workspace.blood`. A compiler or bundler failure leaves the last successful page available. Restart dev for changes to the Worker’s Blood kernel or plugins.

The main page embeds one release of the scripts, styles, image and Blood view. Visible tabs check `/release.txt` every minute (every two seconds on loopback) and on return to the tab. Test by editing a note, switching to Apps, then changing the page title in `web/index.html`. The old title should remain until you save the note and leave the editor. The new title should appear once, without changing the route. Active runs, drafts, unconfirmed sends and open credential forms also defer reload. The standalone accounts page never interrupts sign-in.

To replay a missed stream event in a disposable browser fixture, start with idle Scout on `#apps`. Withhold the socket notification, return a different 64-character lowercase hex digest from `/release.txt`, and dispatch `visibilitychange`. Answer the next `/api/state` GET with the current snapshot at revision + 1 and `runs: [{id:'missed', botId:'scout', threadId:'scout', text:'still streaming', status:'running'}]`. The GET must precede any reload. Open `#chat/scout` and check that “still streaming” appears in the same document. Clear `runs`, increment the revision and dispatch `online`, then `visibilitychange` after sync. Expect one reload on `#chat/scout`, even if the fixture keeps serving the old page.

The Mac preview keeps the current model while replacing the local Blood view and diagnostics. A failed compile, changed C header or undecodable screen leaves the previous view running. Restart for Swift or ABI changes. Neither iOS nor the private Mac target includes the preview loader.

For the private Mac app instead of the local preview, run `xcodegen generate` in `relay/ios`, open `Relay.xcodeproj`, select the **RelayMac** scheme and your signing team, and set `BLOOD` to the absolute compiler path. Archive for Apple silicon. The app uses Cloudflare Access, saves the workspace session in Keychain, and opens the default browser for ChatGPT sign-in. Use Developer ID signing and notarization for distribution outside the Mac App Store.

For an isolated local demo, run `bun install --frozen-lockfile && bun run build && bun run demo` from `relay/`. Open the demo origin in a browser. Use `#apps`, `#pack`, `#trip`, `#expenses`, `#notes` or `#chat/scout` for direct entry. On Apple platforms, with the same demo reachable on the Mac's localhost and a booted iPhone simulator:

```sh
open --env RELAY_URL=http://localhost:3000 apple/dist/mac/Relay.app
xcrun simctl install booted apple/dist/sim/Relay.app
SIMCTL_CHILD_RELAY_URL=http://localhost:3000 xcrun simctl launch booted dev.relay.preview
```

For a local Worker outside the demo, the native host defaults to `http://localhost:8787` and reads the optional local bearer from `RELAY_TOKEN` in the launch environment. Set `RELAY_PAGE=pack` to launch directly into Pack list. Web uses the same-origin session. The native previews do not implement interactive Cloudflare Access sign-in or shipping credentials. Do not expose the demo proxy publicly.

## Screen contract

`view/view.blood` routes the owner's state and current account status to `chat.blood`, `apps.blood` and `tools.blood`. Fixture screens live in `demo.blood`. Reproject after an account change even when the transcript revision stays the same. `relay_view` returns the UTF-8 byte count, writes only when the buffer fits, and returns a negative value on invalid input. The same package builds to a freestanding Wasm module and native static libraries. Blood handles navigation, forms, messages, drafts, transport, accounts, media and diagnostics decisions. DOM and SwiftUI render controls, collect input and execute effects such as storage, clipboard access and HTTP.

Hosts watch `/api/events` for revisions and poll when disconnected. The demo uses polling only. The signed iPhone app saves chat drafts and unconfirmed sends in a protected file excluded from backups. Web saves them in tab-scoped session storage when available. Retry uses the original client ID; reopening a chat never automatically resubmits an uncertain action. Save a note before proposing it.

## Client coverage gate

From `relay/`, run `bun run build && bun client/coverage.mjs`. The gate reads the compiler's inventory of `RowCommand`, `*Event`, `*Action` and `*Capability` variants. Each event domain must have a matching `relay_<domain>` Wasm export. Give each variant a unique `@std.Json` name within its enum and exercise it in `<domain>.sim.mjs`. For a new row command, extend `commands.sim.mjs` so the view offers it, the form binds it and the fixture Worker advances the workspace revision.

Use a domain's `*Capability` enum for its `effect` output (`storage` for drafts). Predict each variant at least once with `step(input, expectedEffect)`. Calling `step(input)` alone covers the input only. For example, removing the `'authorize'` expectation from `step({ event: 'enable' }, 'authorize')` must fail with `Missing DST coverage: media:capability:authorize`. The media journey supplies cancellation and permission callbacks. The transport journey runs the web snapshot writer against an atomic store that throws on quota exhaustion, then permits writes again.

The gate compares two fresh Wasm runs with a native Blood library using the same C interface as Swift. It checks declared actions, not every input or ordering. A decision written only in a host is invisible to this inventory. Keep decisions in Blood and check rendering, OS permissions, secure storage and external sign-in on the relevant platform.

## Replay abrupt outbox loss

Web and signed Apple clients must save a new pending receipt before clearing the composer or starting a POST. A failed first save leaves the text and attachment available for another attempt. Retrying a committed receipt reuses its ID even when a later save fails.

The drafts journey discards both web maps and restores only the last successful `sessionStorage` write through the browser adapter. A failed write can lose a newer edit or leave an already confirmed send on disk. The next receipt must retire that send without clearing an unrelated edit. This models a same-tab reload, not closing the tab.

On a Mac with Blood 0.0.26 and a booted arm64 iOS simulator, run `sh apple/outbox.sh` from `relay/client` (set `SIMULATOR_UDID` if several simulators are running). Four processes share a disposable home. The real access-enabled model queues an attachment, exits with a POST outstanding, retries under a file-size limit, then restarts and receives a GET receipt before the POST fails. The last process checks the saved edit and empty outbox. The HTTP peer is local to the process. This exercises atomic file replacement failure, not physical disk exhaustion, device locking or live delivery.

## Replay sync decisions

After `await load(bytes)`, the named `syncDecision` export in `web/view.mjs` calls the same `relay_sync` as Swift. Supply `current` (the displayed revision), `target` (the highest socket hint so far), `connected` and `signedOut`. Start revisions at −1. Pass `event` for a socket revision, or `status` (0 for a lost response), `command`, `chat`, `clientId` (for a chat POST), `state` (the incoming owner snapshot) and `outbox` (pending identities and in-flight flags) for a response.

Before dispatch, pass `intent` with a candidate client ID. `send` returns the ID to use, or an empty string to suppress the send. Use `retry` for a specific queued ID and `fresh` for an explicit new native composition. Only local matching needs text, bot and attachment presence. Never pass attachment bytes. On the first snapshot, retire `missing` retries separately from confirmed deliveries: the run is absent, not acknowledged.

Only advance the displayed revision on `apply` and successful rendering. Consume `confirmed` client IDs even on older snapshots. `accepted` also covers direct POST acknowledgments: a newer retry can replace the previous receipt. Keep `target` across reconnects. After a GET, pass `pollOK` with the latest displayed revision and target to schedule `pollMs`. On socket close use `reconnectMs`. Stop both on `signOut`.

Replay with a pending retry for run `r` and client `old` alongside an unrelated draft. Start at revision 5, deliver socket hints 9 then 6 during a GET, and return revision 6 without the receipt. Expect a catch-up GET after 100 ms. Return revision 4 containing `r.retryClientId = "old"`: the retry clears, the draft stays, and the next GET still uses `since=6`. Return revision 10 with `note: null`: decoding fails and the next GET must still use `since=6`. A valid 9 ends catch-up. A 401 followed by a delayed 200 must leave the session signed out.

## Local checks

1. Use the Scout starter. Type a draft without sending, switch to Apps, find Pack list and check Tent. Return to Messages and check the draft and count on both clients.
2. In Private memory, share only the shortlist with Writer. Switch sites in Trip planner, compare Expenses and Field notes, then propose the saved note. Approve, edit and save again. The old approval must no longer offer a simulated send.
3. Inspect a group chat. The recipient picker must offer members only, and Read Executor must be absent. Check a running reply while selecting older text and scrolling away from the end.
4. Open Connections, connect the demo server and inspect a tool. Set Scout to Ask every time, leave Writer off, submit JSON and review the exact arguments in Approvals. Approve or reject the request, then turn Scout off. Only read-only tools offer automatic runs. In a private workspace, enter server details in Relay. OAuth opens system consent and returns to the app.

From `relay/`, run `make -C client web`, `bun client/coverage.mjs`, then `bun client/browser-parity.mjs`. Coverage writes synthetic checkpoints to `client/.blood/controls.json`. Chromium and the `ios/parity.yml` XCUITest schemes render those same checkpoints. Run `sh ios/archive.sh parity` to generate the test project, then test both schemes as in the Relay workflow. Regenerate the normal project before archiving. The gate checks rendered controls, not live OAuth, OS permission grants, or delivery of push notifications.

On iPhone, tap the conversation portrait or the active Messages tab to search bots and groups. Check that switching to Apps and back preserves drafts. The signed app adds account sign-out in Settings. Check spoken VoiceOver output, keyboard avoidance and scrolling with a long live reply on a device before release.
