# Relay

Messages and Apps use the same owner-only Cloudflare workspace. The browser and Apple hosts render a shared Blood client. Blood also compiles to WebAssembly for task transitions and app rules. The Worker handles authentication, storage, alarms, and provider I/O.

## Try the local build

Use Node 26, Make, Clang and LLD (including `wasm-ld`), and [Blood 0.0.26](https://github.com/anomalyco/blood/releases/tag/v0.0.26). Keep the compiler's `std-store` next to its executable and add that directory to `PATH`. From `relay/`:

```sh
npm ci
npm run check
npm run demo
```

Open the printed loopback URL. The demo uses a disposable workspace, generated local authentication and fixture responses. Anyone with access to that local demo can use it. Keep real data out of it. Closing the browser leaves the Worker running; restarting the demo resets the workspace.

1. Ask Scout for a packing list. Leave a draft in the composer, open Pack List from Apps, check an item, then go back to Messages.
2. Share Scout's shortlist with Writer. The budget stays private. Change the Big Sur campsite and compare Expenses and Field Notes.
3. Propose a simulated send, approve it and edit the note. The prior approval no longer authorizes delivery. No message leaves the demo.

## What the checks cover

`node acceptance.mjs` uses a separate local Wrangler workspace and restarts the Worker against the same SQLite storage. It exercises signed-out access, parallel runs, reconnection, app state, sharing, revocation, editing an approved draft and retrying simulated delivery. Run it after building the client and both Worker modules.

`sh isolation/check.sh` builds two versions of a Blood probe. In local workerd a control can read a sample budget and reach a loopback fetch handler. The restricted plugin can only count packing items. Both versions run under one loader without redeploying. This test loader is separate from the application: Relay only runs bundled plugins.

## Keep the live workspace separate

The checked-in configuration disables workers.dev and preview URLs. For an isolated staging setup, protect the hostname with Cloudflare Access and configure `ACCESS_TEAM` (team slug), `ACCESS_AUD` (application audience) and `OWNER_EMAIL`. The Worker checks the signed assertion before serving either assets or data. Never set `LOCAL_TOKEN` or `RELAY_FIXTURES` on a hosted Worker. Keep credentials out of the repo and the app state.

Local tests cannot establish that Access, ChatGPT subscription billing, or the Executor account work on a deployed Worker. Verify those separately before using real data. Do not connect a paid API key as a fallback.
