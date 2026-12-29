# Relay client

Run commands from `relay/client`. Install Blood 0.0.26 and Clang 16+ with `wasm-ld` on PATH. On the Mac use an Apple Silicon machine with Xcode and the macOS 15+ and iOS 18+ SDKs.

```sh
blood check && blood lint view
make test                         # web build and Node tests against the compiled module
make mac                          # apple/dist/mac/Relay.app
sh apple/build.sh preview         # Mac only: rebuild local Blood views on save
make sim                          # apple/dist/sim/Relay.app
```

`make web` writes the Worker assets to `dist/`. Only that directory belongs in web deployment. Apple libraries, C headers and ad hoc signed apps stay under `apple/dist/`.

Install the web bundler with `npm ci` in `relay/`. Run `npm run dev` there for local Wrangler with client rebuilds, or `npm run watch:web` for just the builder. Both watch `client/web/`, `client/view/` and `client/workspace.blood`. A compiler or bundler failure leaves the last successful page available. Restart dev for changes to the Worker’s Blood kernel or plugins.

The main page embeds one release of the scripts, styles, image and Blood view. Visible tabs check `/release.txt` every minute (every two seconds on loopback) and on return to the tab. Test by editing a note, switching to Apps, then changing the page title in `web/index.html`. The old title should remain until you save the note and leave the editor. The new title should appear once, without changing the route. Active runs, drafts, unconfirmed sends and open credential forms also defer reload. The standalone accounts page never interrupts sign-in.

To replay a missed stream event in a disposable browser fixture, start with idle Scout on `#apps`. Withhold the socket notification, return a different 64-character lowercase hex digest from `/release.txt`, and dispatch `visibilitychange`. Answer the next `/api/state` GET with the current snapshot at revision + 1 and `runs: [{id:'missed', botId:'scout', threadId:'scout', text:'still streaming', status:'running'}]`. The GET must precede any reload. Open `#chat/scout` and check that “still streaming” appears in the same document. Clear `runs`, increment the revision and dispatch `online`, then `visibilitychange` after sync. Expect one reload on `#chat/scout`, even if the fixture keeps serving the old page.

The Mac preview keeps the current model while replacing the local Blood view and diagnostics. A failed compile, changed C header or undecodable screen leaves the previous view running. Restart for Swift or ABI changes. Neither iOS nor the private Mac target includes the preview loader.

For the private Mac app instead of the local preview, run `xcodegen generate` in `relay/ios`, open `Relay.xcodeproj`, select the **RelayMac** scheme and your signing team, and set `BLOOD` to the absolute compiler path. Archive for Apple silicon. The app uses Cloudflare Access, saves the workspace session in Keychain, and opens the default browser for ChatGPT sign-in. Use Developer ID signing and notarization for distribution outside the Mac App Store.

For an isolated local demo, run `npm ci && npm run build && npm run demo` from `relay/`. Open the demo origin in a browser. Use `#apps`, `#pack`, `#trip`, `#expenses`, `#notes` or `#chat/scout` for direct entry. On Apple platforms, with the same demo reachable on the Mac's localhost and a booted iPhone simulator:

```sh
open --env RELAY_URL=http://localhost:3000 apple/dist/mac/Relay.app
xcrun simctl install booted apple/dist/sim/Relay.app
SIMCTL_CHILD_RELAY_URL=http://localhost:3000 xcrun simctl launch booted dev.relay.preview
```

For a local Worker outside the demo, the native host defaults to `http://localhost:8787` and reads the optional local bearer from `RELAY_TOKEN` in the launch environment. Set `RELAY_PAGE=pack` to launch directly into Pack list. Web uses the same-origin session. The native previews do not implement interactive Cloudflare Access sign-in or shipping credentials. Do not expose the demo proxy publicly.

## Screen contract

`view/view.blood` decodes the owner's state and route, projects thread and app rows, calculates summaries and binds commands. `relay_view` returns the UTF-8 byte count, writes only when the buffer fits, and returns a negative value on invalid input. The same package builds to a freestanding WASM module and native static libraries. DOM and SwiftUI provide platform controls, navigation, search, clipboard, draft buffers and HTTP. No provider credentials go into Blood.

Hosts watch `/api/events` for revisions and poll when disconnected. The demo uses polling only. The signed iPhone app saves chat drafts and unconfirmed sends in a protected file excluded from backups. Web saves them in tab-scoped session storage when available. Retry uses the original client ID; reopening a chat never automatically resubmits an uncertain action. Save a note before proposing it.

## Local checks

1. Use the Scout starter. Type a draft without sending, switch to Apps, find Pack list and check Tent. Return to Messages and check the draft and count on both clients.
2. In Private memory, share only the shortlist with Writer. Switch sites in Trip planner, compare Expenses and Field notes, then propose the saved note. Approve, edit and save again. The old approval must no longer offer a simulated send.
3. Inspect a group chat. The recipient picker must offer members only, and Read Executor must be absent. Check a running reply while selecting older text and scrolling away from the end.
4. Open Settings → Connections on iPhone or Apps → Connections (`#connections`) elsewhere, connect the demo server and inspect a tool. Set Scout to Ask every time, leave Writer off, submit JSON and review the exact arguments in Approvals. Approve or reject the request, then turn Scout off. Only read-only tools offer automatic runs. Use the browser for real server credentials and OAuth.

On iPhone, tap the conversation portrait or the active Messages tab to search bots and groups. Check that switching to Apps and back preserves drafts. The signed app adds account sign-out in Settings. Check spoken VoiceOver output, keyboard avoidance and scrolling with a long live reply on a device before release.
