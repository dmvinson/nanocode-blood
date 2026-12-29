# Relay provider

Run `node --test provider/provider.test.mjs` from `relay/` after installing the Relay dev dependencies. Miniflare intercepts every outbound request. For local combined tests only, pass `--var RELAY_FIXTURES:1` to Wrangler. This bypasses external calls, disables sign-in and streams a deterministic reply. Do not deploy that variable.

## Owner-only sign-in

Bind `CREDENTIALS` to the SQLite Durable Object `RelayCredentials`. Protect every credential route with the same owner and origin checks as the rest of Relay. From the protected client:

1. In the web inbox, choose Connect ChatGPT, then Sign in with ChatGPT. Use a separate test subscription for staging.
2. Continue to OpenAI and approve sign-in. The browser may report a connection error at `http://127.0.0.1:1455/auth/callback`. Within ten minutes paste the full redirect into Relay’s callback field. Never put it in logs or chat.
3. To forget the grant and pending login locally, choose ChatGPT settings and Disconnect ChatGPT.

The Worker accepts only direct subscription grants, sends requests to OpenAI Responses, and has no API-key fallback. To verify live usage, request a packing list, check the streamed reply and card, and verify usage in ChatGPT settings. A mocked reply or a successful OAuth exchange alone does not prove billing.

## Executor

Set the Worker secret `EXECUTOR_TOKEN` to a dedicated, organization-pinned Executor bearer token for `https://mcp.executor.sh/mcp`. Restrict the connection to the Things Cloud `things_find_tasks` read. The host supplies the fixed search and returns only the count of pending Big Sur tasks. Relay never resumes approval requests or accepts an arbitrary tool path. Missing access or upstream failure is an error, not a zero count.
