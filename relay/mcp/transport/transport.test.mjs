import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { build } from 'esbuild'
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare'

// This harness returns synthetic private records to the test only. No request leaves Miniflare.
const bundle = await build({
  bundle: true, write: false, format: 'esm', external: ['*.wasm'],
  stdin: { resolveDir: import.meta.dirname, contents: `
    import { invoke } from '../../runtime/dist/bridge.mjs'
    import { installStreamSplits } from '../../provider/upstream.mjs'
    installStreamSplits(0)
    export default { async fetch(request) {
      const [method, target, value, args] = await request.json()
      const actor = { ctx: {}, env: {}, local: {} }
      const entry = { begin: 'relay_mcp_begin', complete: 'relay_mcp_complete', list: 'relay_mcp_transport', call: 'relay_mcp_transport' }[method]
      const input = method === 'call' ? { tool: value, args } : value
      try { return Response.json({ result: await invoke(actor, entry, [target, input]), target }) }
      catch (error) { return Response.json({ error: error.message, target }) }
    } }
  ` },
})

function worker(t, outboundService) {
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: [
      { type: 'ESModule', path: 'runtime/dist/transport.js', contents: bundle.outputFiles[0].text },
      { type: 'CompiledWasm', path: 'runtime/dist/kernel.wasm' },
      { type: 'CompiledWasm', path: 'plugins/dist/plugins.wasm' },
    ], compatibilityDate: '2026-12-01', outboundService,
  }))
  t.after(() => mf.dispose())
  return async (...args) => (await mf.dispatchFetch('https://relay.test/', { method: 'POST', body: JSON.stringify(args) })).json()
}

const url = 'https://mcp.example.test/mcp?connection=scout'
const bearer = { type: 'http', url, auth: { type: 'bearer', token: 'private-token' } }
const redirect = 'https://relay.test/mcp-callback'
const issuer = 'https://auth.example.test/tenant'
const info = { protocolVersion: '2025-06-18', capabilities: { tools: {} } }
const rpc = (id, result) => ({ jsonrpc: '2.0', id, result })
const schema = { type: 'object', required: ['place'], properties: { place: { type: 'string', enum: ['🌲', 'sea'] } } }

test('negotiates a scoped session, paginates JSON and SSE, preserves schemas, then closes', async t => {
  const methods = []
  const run = worker(t, async req => {
    assert.equal(req.url, url)
    assert.equal(req.headers.get('authorization'), 'Bearer private-token')
    assert.equal(req.headers.get('accept'), 'application/json, text/event-stream')
    const { id, method, params } = req.method === 'DELETE' ? { method: 'DELETE' } : await req.json()
    methods.push(method)
    if (method === 'initialize') {
      assert.equal(req.headers.has('mcp-session-id'), false)
      assert.equal(params.protocolVersion, '2025-11-25')
      return Response.json(rpc(id, info), { headers: { 'mcp-session-id': 'session-abc' } })
    }
    assert.equal(req.headers.get('mcp-session-id'), 'session-abc')
    assert.equal(req.headers.get('mcp-protocol-version'), '2025-06-18')
    if (method === 'DELETE') return new Response(null, { status: 405 })
    if (method === 'notifications/initialized') {
      assert.equal(id, undefined)
      return new Response(null, { status: 202 })
    }
    if (!params.cursor) return Response.json(rpc(id, { tools: [{ name: 'write', inputSchema: { type: 'object' } }], nextCursor: 'opaque+/=' }))
    assert.equal(params.cursor, 'opaque+/=')
    const result = { tools: [{ name: 'find', description: 'Find', inputSchema: schema, annotations: { readOnlyHint: true } }] }
    const bytes = Buffer.from(`:hello\r\n\r\ndata: ${JSON.stringify(rpc(99, {}))}\n\ndata: {"jsonrpc":"2.0",\r\ndata: "id":${id},"result":${JSON.stringify(result)}}\r\n\r\n`)
    return new Response(bytes, { headers: { 'content-type': 'text/event-stream; charset=utf-8', 'x-sim-split': '1' } })
  })
  assert.deepEqual((await run('list', bearer)).result, [
    { name: 'write', description: '', inputSchema: { type: 'object' }, readOnly: false },
    { name: 'find', description: 'Find', inputSchema: schema, readOnly: true },
  ])
  assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'DELETE'])
})

test('MCP accepts mixed SSE delimiters and rejects malformed, truncated and oversized bodies privately', async t => {
  let prefix = '', ending = '\n\r', json = false
  const run = worker(t, async req => {
    const { method, id } = await req.json()
    if (method === 'initialize') return Response.json(rpc(id, info))
    if (!id) return new Response(null, { status: 202 })
    const reply = JSON.stringify(rpc(id, { tools: [] }))
    if (json) return new Response(prefix + reply, { headers: { 'content-type': 'application/json' } })
    const notification = JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' })
    return new Response(`${prefix}data:${notification}\r\r:keepalive\r\ndata:${reply}${ending}`,
      { headers: { 'content-type': 'text/event-stream' } })
  })
  assert.deepEqual((await run('list', bearer)).result, [])
  ending = '\r'
  const invalid = async () => assert.equal((await run('list', bearer)).error, 'Invalid or incomplete MCP response')
  await invalid()
  ending = '\r\r'
  prefix = 'data: private-key\r\r'
  await invalid()
  prefix = `:${'x'.repeat(1024 * 1024)}\n\n`.repeat(2)
  await invalid()
  json = true
  prefix = ' '.repeat(2 * 1024 * 1024)
  await invalid()
})

test('custom headers stay on the configured endpoint; rejects secret echoes, redirects and protocol failures', async t => {
  const target = { type: 'http', url, auth: { type: 'headers', headers: { 'X-Api-Key': 'private-key' } } }
  let mode = 'text', calls = 0, requests = 0
  const run = worker(t, async req => {
    requests++
    assert.equal(req.url, url)
    assert.equal(req.headers.get('x-api-key'), 'private-key')
    const { method, id, params } = await req.json()
    if (method === 'initialize') return Response.json(rpc(id, info))
    if (!id) return new Response(null, { status: 202 })
    if (method === 'tools/list') {
      if (mode === 'cycle') return Response.json(rpc(id, { tools: [], nextCursor: 'again' }))
      return Response.json(rpc(id, { tools: [{ name: 'read', inputSchema: { ...schema, title: 'private-key' } }] }))
    }
    calls++
    assert.deepEqual(params, { name: 'find', arguments: { place: 'sea' } })
    if (mode === 'redirect') return Response.redirect('https://elsewhere.test/', 307)
    if (mode === 'rpc') return Response.json({ id, jsonrpc: '2.0', error: { code: -1, message: 'private-key' } })
    if (mode === 'echo') return Response.json(rpc(id, { structuredContent: { nested: ['private-key'] } }))
    return Response.json(rpc(id, { content: [{ type: 'text', text: 'water' }, { type: 'text', text: 'sand' }] }))
  })
  for (const bad of ['http://mcp.test', 'https://127.1/', 'https://[::1]/', 'https://user:pass@my.test/']) {
    assert.ok((await run('list', { ...target, url: bad })).error)
  }
  assert.ok((await run('list', { ...target, auth: { type: 'headers', headers: { Host: 'evil.test' } } })).error)
  assert.equal(requests, 0)
  const call = () => run('call', target, 'find', { place: 'sea' })
  assert.equal((await call()).result, 'water\nsand')
  assert.match((await run('list', target)).error, /private credentials/)
  mode = 'cycle'
  assert.match((await run('list', target)).error, /pagination/)
  for (mode of ['redirect', 'rpc', 'echo']) {
    const { error } = await call()
    assert.ok(error && !error.includes('private-key'))
  }
  assert.equal(calls, 4)
  assert.equal(requests, 19)
})

test('OAuth challenge, registration, PKCE, callback binding and rotation survive a failed tool call', async t => {
  const target = { type: 'http', url, auth: { type: 'oauth' } }
  let challenge, exchanges = 0, calls = 0
  const run = worker(t, async req => {
    if (req.url === url && !req.headers.has('authorization')) return new Response(null, { status: 401, headers: {
      'www-authenticate': 'Bearer resource_metadata="https://mcp.example.test/meta", scope="read"',
    } })
    if (req.url === url) {
      assert.equal(req.headers.get('authorization'), 'Bearer rotated-access')
      const { method, id } = await req.json()
      if (method === 'initialize') return Response.json(rpc(id, info))
      if (!id) return new Response(null, { status: 202 })
      calls++
      if (calls === 1) return new Response('rotated-access', { status: 503 })
      return Response.json(rpc(id, { structuredContent: { count: 3 } }))
    }
    assert.equal(req.headers.has('authorization'), false)
    if (req.url === 'https://mcp.example.test/meta') return Response.json({
      resource: 'https://mcp.example.test/mcp', authorization_servers: [issuer], scopes_supported: ['read', 'write'],
    })
    if (req.url === 'https://auth.example.test/.well-known/oauth-authorization-server/tenant') return Response.json({
      issuer, authorization_endpoint: issuer + '/authorize', registration_endpoint: issuer + '/register',
      token_endpoint: issuer + '/token', code_challenge_methods_supported: ['S256'],
    })
    if (req.url === issuer + '/register') {
      const body = await req.json()
      assert.equal(body.token_endpoint_auth_method, 'none')
      assert.deepEqual(body.redirect_uris, [redirect])
      return Response.json({ client_id: 'issued' })
    }
    assert.equal(req.url, issuer + '/token')
    const form = new URLSearchParams(await req.text())
    exchanges++
    assert.equal(form.get('resource'), url)
    assert.equal(form.get('client_id'), 'issued')
    if (form.get('grant_type') === 'authorization_code') {
      assert.equal(form.get('redirect_uri'), redirect)
      assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), challenge)
      return Response.json({ access_token: 'first-access', refresh_token: 'first-refresh', token_type: 'Bearer', expires_in: 5 })
    }
    assert.equal(form.get('refresh_token'), 'first-refresh')
    return Response.json({ access_token: 'rotated-access', refresh_token: 'rotated-refresh', token_type: 'Bearer', expires_in: 3600 })
  })
  const { pending, authorizeUrl } = (await run('begin', target, redirect)).result
  const params = new URL(authorizeUrl).searchParams
  challenge = params.get('code_challenge')
  assert.equal(params.get('scope'), 'read')
  assert.equal(params.get('resource'), url)
  assert.equal(params.get('code_challenge_method'), 'S256')
  assert.ok(!authorizeUrl.includes(pending.verifier))
  const callback = `${redirect}?code=example&state=${params.get('state')}`
  for (const bad of [callback + 'wrong', callback.replace('relay.test', 'other.test'), callback + '&iss=elsewhere', callback + '&code=second']) {
    assert.match((await run('complete', pending, bad)).error, /callback/)
  }
  assert.equal(exchanges, 0)
  const { result } = await run('complete', pending, callback)
  assert.ok((await run('list', { ...result, url: url + '2' })).error)
  assert.equal(exchanges, 1)
  const failed = await run('call', result, 'read', {})
  assert.equal(failed.error, 'MCP HTTP 503')
  assert.equal(failed.target.auth.grant.refresh, 'rotated-refresh')
  assert.equal((await run('call', failed.target, 'read', {})).result, '{"count":3}')
  assert.equal(exchanges, 2)
  assert.equal(calls, 2)
})

test('public client falls back to root resource metadata and issuer-path OIDC, rejecting PKCE downgrade', async t => {
  const paths = []
  let methods = ['S256']
  const run = worker(t, async req => {
    const path = new URL(req.url).pathname
    paths.push(path)
    if (req.url === url) return new Response(null, { status: 401 })
    if (path === '/.well-known/oauth-protected-resource') return Response.json({
      resource: 'https://mcp.example.test', authorization_servers: [issuer], scopes_supported: ['read'],
    })
    if (path === '/tenant/.well-known/openid-configuration') return Response.json({
      issuer, code_challenge_methods_supported: methods, authorization_endpoint: issuer + '/login', token_endpoint: issuer + '/token',
    })
    return new Response(null, { status: 404 })
  })
  const start = () => run('begin', { type: 'http', url, auth: { type: 'oauth', clientId: 'public-id' } }, redirect)
  const auth = new URL((await start()).result.authorizeUrl)
  assert.equal(auth.searchParams.get('client_id'), 'public-id')
  assert.equal(auth.searchParams.get('scope'), 'read')
  assert.deepEqual(paths, ['/mcp', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-authorization-server/tenant', '/.well-known/openid-configuration/tenant', '/tenant/.well-known/openid-configuration'])
  methods = ['plain']
  assert.match((await start()).error, /S256/)
})
