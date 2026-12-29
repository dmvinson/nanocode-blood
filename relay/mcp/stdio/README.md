# Optional stdio servers

Relay needs no Docker daemon or extra packages by default. The optional `relay-mcp-stdio` Worker exposes only service-binding RPC. It starts a separate [Cloudflare sandbox](https://developers.cloudflare.com/sandbox/) for each discovery or call using the native Container API. It passes a deployment-defined argument vector to `exec`, never a shell string. Tool inputs travel as JSON on stdin. No Worker secrets, internet access or persistent files are provided.

Use offline servers that support Relay’s shared MCP `initialize` protocol through 2025-11-25. Each operation starts a new session, limits stdout to 2 MiB and aborts the child after 30 seconds. The Worker destroys the container after success or failure, without retrying a tool. The image also exits after 60 seconds.

## Configure a server

1. Install the reviewed program in this directory’s Dockerfile. Keep it runnable by the unprivileged `bun` user. The included `demo` server exposes an offline echo tool.
2. Add an entry like `"demo": ["bun", "/opt/relay/demo.mjs"]` to `vars.SERVERS` in this directory’s Wrangler configuration. Do not put credentials in the image or argument list. Deploy this separate Worker only to an account with Containers enabled. Keep it private with no routes.
3. Merge the following into the main Relay Worker configuration for the environment using the service. Only names in both configurations can run. Use Relay’s connection and grant controls to authorize individual tools.

```json
{
  "services": [{ "binding": "MCP_STDIO", "service": "relay-mcp-stdio" }],
  "vars": { "MCP_STDIO_SERVERS": ["demo"] }
}
```

## Verify locally from `relay/`

Run `bun run build:worker` first to compile the Relay kernel and bindings. `bun test ./mcp/stdio/stdio.test.mjs` uses a real child process and substitutes local objects for Cloudflare bindings. To run those tests against the image and validate the service bundle with Docker and Buildx:

```sh
docker build -t relay-stdio-test mcp/stdio
RELAY_STDIO_TEST_IMAGE=relay-stdio-test bun test ./mcp/stdio/stdio.test.mjs
bun run wrangler deploy --dry-run --config mcp/stdio/wrangler.jsonc
```

These checks do not exercise Cloudflare’s hosted container runtime.
