# Relay provider

Each device signs in to the same private workspace through Cloudflare Access. Open **Workspace accounts** on one device to connect a provider. The other devices read status, never the provider secrets. Saving a key confirms storage, not validity or available credit. Removing it disconnects all devices; revoke it at the provider to invalidate it elsewhere.

Choose the provider in a bot’s profile. Relay never reroutes failed requests or switches billing. A pending approval resumes on the original model even if someone edits the profile.

| Account | Stored model example | Billing and access |
| --- | --- | --- |
| ChatGPT | `gpt-6.3-astra` (also the blank default) | Direct subscription grant, subject to eligibility and limits. |
| OpenCode Zen (Console) | `zen:glm-5.3` | [Paid Chat Completions models](https://opencode.ai/docs/console/api/inference#authentication) with a Console API key. Free-tier models reject external clients. No Go subscription routing. |
| Claude | `anthropic:claude-sonnet-5-5` | [Anthropic Messages API](https://platform.claude.com/docs/en/about-claude/models/overview) billed to your API key. [Claude.ai OAuth and subscription credentials](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use) are not supported in third-party apps. |

Enter just the model ID after choosing a provider. The selected provider receives the bot context, including applicable history, memories, attachments and tool results. Review the provider’s data policy before choosing it. The owner credential object stores Zen and Anthropic API keys separately from chat state across restarts. An HTTP 401 removes only the rejected key if it has not since been replaced. A rate limit or interrupted stream leaves the key in place.

## Owner-only sign-in

**Hosting boundary:** [OpenAI’s SIWC Terms §§1 and 3.1](https://openai.com/policies/sign-in-with-chatgpt-terms/) allow requests from a remote runtime only the subscriber controls, but require persistent access and refresh token storage to be local and user-controlled, not remote or managed. A private Cloudflare deployment is not local storage. Use one runtime per owner, never a shared service or another person’s subscription. Only the owner’s activity or expressly authorized automation may initiate inference. The [open-source guide](https://developers.openai.com/siwc/token-sharing-open-source) does not confer approval to offer a paid or remotely hosted app; [request access](https://openai.com/form/sign-in-with-chatgpt-interest/) before offering one.

Cloudflare remains the default. Bind `CREDENTIALS` to the SQLite Durable Object `RelayCredentials`. Protect all routes with Relay’s owner and origin checks. Web, Mac and iPhone share a stable host UUID and one registration. For ChatGPT the managed object persists the issued client ID, verified subject, pending PKCE attempt and a SHA-256 verifier of the current device snapshot, **not tokens**. Browser-only and older sessions cannot be exported. Connect once on an updated iPhone or Mac to enable recovery.

The signing device keeps the renewable session in its local, nonsynchronizing Keychain. When Relay becomes active, checks accounts, sends, retries or handles an approval, it checks workspace status. If the Worker lost the session or needs renewal, the device posts its snapshot to `/api/credential/restore` over HTTPS. Only a new native sign-in or a matching snapshot can receive a replacement in a `no-store` response. Treat both bodies as secrets. The Worker serializes renewal and rejects superseded snapshots. Other clients can use the in-memory session until eviction or expiry. If renewal succeeds but the replacement is lost before the Keychain saves it, sign in again.

1. Choose Connect ChatGPT, then Sign in with ChatGPT. On iPhone, start the loopback listener before opening the authorization URL in `SFSafariViewController`.
2. Approve sign-in. The exact redirect is `http://127.0.0.1:1455/auth/callback`. The Apple listener forwards the full URL to `POST /api/credential/callback` as `{ "url": "…", "device": true }`. On web, if no listener is running, paste the full redirect from the browser’s connection-error page into Relay within ten minutes. Never put it in logs or chat.
3. Disconnect ChatGPT invalidates recovery for the workspace, keeps the registration and [attempts revocation](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions#end-the-renewable-session). Signing out of Relay on the connecting device also attempts revocation and removes its Keychain copy. If revocation was not confirmed, disconnect Relay in ChatGPT Settings.

[First registration](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) requires the callback’s issued client ID. Later logins use that ID, may omit it in the callback, and must match the original signed subject. Relay does not send an ID token hint. An identity-only grant cannot run inference. [Terminal refresh errors](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery#refresh-errors) require signing in again; a transport failure or server outage leaves the session available for retry.

The ChatGPT adapter accepts only direct subscription grants and sends requests to OpenAI Responses. To verify live usage after approval, send a message, check the streamed reply, and verify usage in ChatGPT settings. A mocked reply or a successful OAuth exchange alone does not prove billing.

## Optional local workspace

This starts a **separate, empty workspace** on the subscriber’s own always-on computer. It does not migrate or sync the existing Cloudflare workspace. Do not run it in a VM hosted elsewhere, a managed service, or a cloud-synced home directory. Keep the disk encrypted and exclude `~/.relay-local` from remote backups. This directory contains the workspace, API keys and rotating ChatGPT session. Disconnect before decommissioning the host. Revocation and expired refresh tokens still require sign-in.

After `bun install --frozen-lockfile` and `bun run build` in `relay/`, set `ACCESS_TEAM`, `ACCESS_AUD`, `OWNER_EMAIL` and `WORKSPACE_ORIGIN` (the exact private HTTPS origin, no trailing slash). Run `bun provider/local.mjs`. This uses standalone workerd with experimental asset support and binds only to loopback port 8787. It requires an owner-only Access ingress preserving Host, signed assertions and WebSocket upgrades. The launcher provisions nothing. The native builds pin the managed hostname in `ios/Workspace.swift`; a local deployment needs builds pinned to that same private origin as the browser. Keep the local entry point out of managed builds. The local launcher does not configure Executor, push notifications or remote stdio.

## Replaying controlled failures

From `relay/` with the repository’s pinned Blood compiler and dependencies:

```sh
bun run build
bun provider/network.sim.mjs 42
bun provider/fake-sim.mjs 42
PROVIDER_SEED=42 node --test provider/*.test.mjs
sh provider/scenarios/build.sh
node provider/stream-sim.mjs 42
node provider/session-sim.mjs 42
node provider/session-sim.mjs 42 local
```

Pass a uint32 seed and optionally a zero-based network or stream index. The Bun lanes drive commands through the router, Workspace, Run, and credential actors with simulated storage and external peers. The network lane checks public state after each alarm. The workerd lanes use SQLite and real Run alarms with controlled claims and tool RPC results. Stream checks all 60 scheduled combinations, including retries, with a synthetic ChatGPT credential. Session and journey use real signature verification against synthetic issuers. The seed controls scheduling, not signing keys or PKCE. Replays compare public outcomes without recording credentials or snapshots.

| Regression | Seed and input trace | Required observation |
| --- | --- | --- |
| Unsafe failure mapping | Network 42, index 1: send → lose Zen request | Failed Run, generic message, no assistant reply or approval |
| Late rejection | Session 42: hold inference → replace key → return 401 | Replacement survives and remains available after eviction |
| Reader leak or premature completion | Journey 42: abort idle reader; delta → `[DONE]` → completion | One cancellation, unlocked reader; no successful early reply |
| Request storage or repeated action | Journey 42: login → rotate → read → pending write → resume with reused call ID and changed arguments | `store: false`, no second dispatch |
| Stale client callback | Fake 42: hold reply → lose workspace access → deliver callback | No credential request after sign-out |

These are sampled simulations and platform integrations. They do not prove live inference, billing, external Access configuration or crash safety during an upstream rotation. Never deploy `RELAY_FIXTURES=1`; it bypasses external calls and disables sign-in.

## Executor

Use Connections to configure Executor as an MCP server and grant access per bot and tool. The disposable fixture's example task count never contacts Executor.
