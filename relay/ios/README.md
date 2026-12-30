# Relay for iPhone

On an Apple silicon Mac with Xcode selected, install XcodeGen (`brew install xcodegen`)
and put the [Blood 0.0.26 macOS arm64 release](https://github.com/anomalyco/blood/releases/tag/v0.0.26)
on `PATH` with `std-store` alongside `blood`. Run `./relay/ios/archive.sh` from the repo root.
Tested with Xcode 27.3 and XcodeGen 2.49.1.

The script generates the project and an icon from the client's coast image, then writes
`relay/ios/dist/Relay.xcarchive`. It builds the existing Swift host and Blood view for
arm64 iPhones running iOS 18+. The archive is **unsigned** and cannot be installed directly.
For a simulator build after generation, run from `relay/ios`:

```sh
xcodebuild build -project Relay.xcodeproj -scheme Relay \
  -destination 'generic/platform=iOS Simulator' ARCHS=arm64 \
  BLOOD="$(command -v blood)" CODE_SIGNING_ALLOWED=NO
```

Before TestFlight, create the App Store Connect record for `com.dmvinson.relay`.
Use a separate signed archive invocation with
`BLOOD` set to the compiler path, the Apple team and an unused build number. Do not
ship launch environment credentials.

## Connect from the phone

Protect the entire [Worker hostname](../README.md) with Cloudflare Access, including
the root and `/api/*`. Configure the team, audience and owner email on the Worker.
Use an Access method that works in an embedded browser, such as email one-time PIN.
Some identity providers block embedded sign-in. Use a dedicated hostname with a
Secure `CF_Authorization` cookie scoped to that host and `/`.

Relay opens Cloudflare Access for `relay-private.dmvinson326.workers.dev` on first launch.
Enter your email and the one-time PIN. After canceling or disconnecting, tap Sign in to retry.
Check the browser hostname before entering credentials. When Access returns to the
workspace root, Relay saves the workspace cookie in the device-only Keychain. It restores
the session across launches until expiry, server rejection or Disconnect. It never saves
the PIN. Add MCP servers in Settings → Connections. OAuth opens a system consent
sheet and returns to Relay. Cloudflare Access may ask you to sign in again in
that sheet because the app's Keychain session is separate from Safari's.

## Completion alerts

Enable Push Notifications for the app identifier and regenerate the provisioning profile before signing. Set `APNS_TEAM_ID`, `APNS_KEY_ID` and `APNS_TOPIC` (the bundle identifier) on the Worker. Supply the Apple push key as the `APNS_PRIVATE_KEY` secret, separate from the App Store Connect key. Use `APNS_SANDBOX=1` only for development builds. TestFlight uses production APNs. Without these credentials, registration returns 503 and chat still works.

Alerts are opt-in under Settings. They contain no message text. Verify delivery on a physical device with Relay in the background, then turn alerts off and verify another completed task produces no alert.
