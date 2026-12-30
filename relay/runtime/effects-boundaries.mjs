import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { Readable, Writable } from 'node:stream'
import { syntheticUpstream } from '../provider/upstream.mjs'
import { clock } from './clock.mjs'
import { context, simulation } from './simulation.mjs'

// Only the identity provider and ingress assertions are synthetic. Route the
// callback through the actual credential actor and retry a failed revocation.
export async function identity(observe) {
  const time = clock(1800000000000)
  const requests = []
  let serial = 0, nonce, ready
  const { worker, RelayCredentials } = simulation({
    observe, now: time.now, timeout: time.timeout, sleep: time.advance,
    uuid: () => `id-${++serial}`, randomUrl: n => 'a'.repeat(n),
    'jwt.verify': () => ({ email: 'owner@example.invalid' }),
    'jose.verify': () => ({ sub: 'owner', nonce }),
    fetch(url) {
      requests.push(new URL(url).pathname)
      if (url.endsWith('/revoke')) return new Response(null, { status: requests.length === 2 ? 503 : 200 })
      const header = Buffer.from(JSON.stringify({ kid: 'simulation' })).toString('base64url')
      return Response.json({ id_token: `${header}.e30.fake`, token_type: 'bearer', expires_in: 3600,
        scope: 'openid offline_access resource.invoke chatgpt.tokens.use.direct',
        access_token: 'synthetic', refresh_token: 'synthetic' })
    },
  })
  const ctx = context()
  ctx.blockConcurrencyWhile = fn => (ready = fn())
  const credentials = new RelayCredentials(ctx, {})
  await ready
  const env = { ACCESS_TEAM: 'test', ACCESS_AUD: 'test', OWNER_EMAIL: 'owner@example.invalid',
    CREDENTIALS: { getByName: () => credentials }, ASSETS: { fetch: () => new Response('index') } }
  async function request(path, method, body) {
    const response = await worker.fetch(new Request(`https://relay.test/${path}`, {
      headers: { 'Cf-Access-Jwt-Assertion': 'synthetic', 'content-type': 'application/json' },
      method, body: JSON.stringify(body),
    }), env)
    assert.equal(response.status, 200, path)
    return response
  }
  assert.equal(await (await request('', 'GET')).text(), 'index')
  const login = await (await request('api/credential/login', 'POST')).json()
  const params = new URL(login.url).searchParams
  nonce = params.get('nonce')
  const url = `http://127.0.0.1:1455/auth/callback?state=${params.get('state')}&code=test&client_id=client`
  assert.deepEqual(await (await request('api/credential/callback', 'POST', { url })).json(), { connected: true })
  assert.deepEqual(await (await request('api/credential', 'DELETE')).json(), { connected: false, revoked: true })
  assert.deepEqual(requests, ['token', 'revoke', 'revoke'].map(op => `/api/accounts/oauth/${op}`))
  assert.equal(time.now(), 1800000000300)
}

// Deliver a duplicate assignment, then cancel through the workspace while
// the run's claim is in flight. Its controller must abort and its alarm clear.
export async function cancellation(observe) {
  let serial = 0, pending, code
  const { Workspace, Run } = simulation({ observe, now: () => 1234, uuid: () => `id-${++serial}` })
  const ctx = context()
  ctx.waitUntil = task => { pending = task }
  const workspace = new Workspace(ctx, { RELAY_FIXTURES: '1', RUNS: { getByName: () => run } })
  async function command(body) {
    const response = await workspace.fetch(new Request('https://relay.test/api/command', {
      method: 'POST', body: JSON.stringify(body),
    }))
    assert.equal(response.status, 200)
    return (await response.json()).runs[0]
  }
  const task = await command({ type: 'message.send', threadId: 'scout', botId: 'scout', text: 'test' })
  const run = new Run(context(), { WORKSPACES: { getByName: () => ({ async claim() {
    const cancelled = await command({ type: 'run.cancel', runId: task.id })
    assert.equal(cancelled.status, 'cancelled')
    await pending
  } }) } })
  await workspace.alarm()
  await workspace.alarm()
  assert.equal(await run.ctx.storage.getAlarm(), 1234)
  await run.alarm()
  assert.ok(pending)
  assert.equal(run.local.controller.signal.aborted, true)
  assert.equal(await run.ctx.storage.getAlarm(), null)
  await workspace.webSocketClose({ close(value) { code = value } })
  assert.equal(code, 1000)
}

// The normal 202 has no body, so a no-op cancellation would also succeed.
export async function notification(observe) {
  const upstream = syntheticUpstream()
  let cancelled = 0
  const { invoke } = simulation({
    observe, timeout: clock(0).timeout,
    async fetch(url, init) {
      const reply = await upstream.fetch(url, init)
      if (reply.status !== 202) return reply
      return new Response(new ReadableStream({ cancel() { cancelled++ } }), { status: 202 })
    },
  })
  const tools = await invoke({ env: {} }, 'relay_mcp_transport', [upstream.server.target])
  assert.equal(tools[0].name, 'post_note')
  assert.equal(cancelled, 1, 'MCP notification body must be cancelled')
}

// Substitute the container lifecycle only. The production transport, sandbox
// entrypoint, child process, pipes and MCP protocol all execute.
export async function stdio(observe) {
  const { invoke } = simulation({ observe, timeout: clock(0).timeout })
  let child, exited, started, destroyed = false
  const container = {
    images: { stdio: 'test' },
    start(options) { started = options },
    exec([bin, ...args], { signal }) {
      child = spawn(bin, args, { signal, stdio: ['pipe', 'pipe', 'ignore'] })
      exited = once(child, 'close')
      return { stdin: Writable.toWeb(child.stdin), stdout: Readable.toWeb(child.stdout) }
    },
    async destroy() { child.kill(); await exited; destroyed = true },
  }
  const service = { env: {
    SERVERS: { demo: [process.execPath, `${import.meta.dir}/../mcp/stdio/demo.mjs`] },
    SANDBOX: { newUniqueId: () => 'one', get: () => ({
      run: (...args) => invoke({ ctx: { container } }, 'relay_stdio_run', args),
    }) },
  } }
  const env = { MCP_STDIO_SERVERS: ['demo'], MCP_STDIO: { call: (...args) => invoke(service, 'relay_stdio_call', args) } }
  try {
    const reply = await invoke({ env }, 'relay_mcp_transport', [{ type: 'stdio', server: 'demo' },
      { tool: 'echo', args: { text: 'hello' } }])
    assert.equal(reply, 'hello')
    assert.deepEqual(started, { image: 'test', enableInternet: false })
    assert.ok(destroyed)
  } finally {
    if (child && !destroyed) { child.kill(); await exited }
  }
}
