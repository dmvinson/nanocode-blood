# Relay provider

Run `node --test provider/*.test.mjs` from `relay/` after installing the Relay dev dependencies. Miniflare intercepts every outbound request, including OpenAI’s public key lookup. For local combined tests only, pass `--var RELAY_FIXTURES:1` to Wrangler. This bypasses external calls, disables sign-in and streams a deterministic reply. Do not deploy that variable.

## Owner-only sign-in

**Hosting boundary:** [OpenAI’s SIWC Terms §§1 and 3.1](https://openai.com/policies/sign-in-with-chatgpt-terms/) allow requests from a remote runtime only the subscriber controls, but require persistent access and refresh token storage to be local and user-controlled, not remote or managed. A private Cloudflare deployment is not local storage. Use one runtime per owner, never a shared service or another person’s subscription. Only the owner’s activity or expressly authorized automation may initiate inference. The [open-source guide](https://developers.openai.com/siwc/token-sharing-open-source) does not confer approval to offer a paid or remotely hosted app; [request access](https://openai.com/form/sign-in-with-chatgpt-interest/) before offering one.

Bind `CREDENTIALS` to the SQLite Durable Object `RelayCredentials`. Protect all credential and inference routes with Relay’s owner and origin checks. Web and iPhone control the same runtime, so they share its stable host UUID and one registration. The object persists the issued client ID, verified subject and pending PKCE attempt, **not tokens**. Restart or eviction loses the in-memory session and requires sign-in again. Upgrades discard legacy persisted tokens and require fresh identity verification.

1. Choose Connect ChatGPT, then Sign in with ChatGPT. On iPhone, start the loopback listener before opening the authorization URL in `SFSafariViewController`.
2. Approve sign-in. The exact redirect is `http://127.0.0.1:1455/auth/callback`. The iPhone listener forwards the full URL to `POST /api/credential/callback` as `{ "url": "…" }`. On web, if no listener is running, paste the full redirect from the browser’s connection-error page into Relay within ten minutes. Never put it in logs or chat.
3. Disconnect ChatGPT clears the local session and pending login, not the registration. To revoke remotely, disconnect in ChatGPT Settings.

[First registration](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) requires the callback’s issued client ID. Later logins use that ID, may omit it in the callback, and must match the original signed subject. Relay does not send an ID token hint. An identity-only grant cannot run inference. [Terminal refresh errors](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery#refresh-errors) require signing in again; a transport failure or server outage leaves the session available for retry.

The Worker accepts only direct subscription grants, sends requests to OpenAI Responses, and has no API-key fallback. To verify live usage, request a packing list, check the streamed reply and card, and verify usage in ChatGPT settings. A mocked reply or a successful OAuth exchange alone does not prove billing.

## Executor

Set the Worker secret `EXECUTOR_TOKEN` to a dedicated, organization-pinned Executor bearer token for `https://mcp.executor.sh/mcp`. Restrict the connection to the Things Cloud `things_find_tasks` read. The host supplies the fixed search and returns only the count of pending Big Sur tasks. Relay never resumes approval requests or accepts an arbitrary tool path. Missing access or upstream failure is an error, not a zero count.
