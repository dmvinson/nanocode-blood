import assert from 'node:assert/strict'
import { test } from 'node:test'
import '../../plugins/wasm-loader.mjs'
const { invoke } = await import('../../runtime/dist/bridge.mjs')

const schema = { type: 'object', required: ['text'], additionalProperties: false,
  properties: { text: { type: 'string', minLength: 1 }, count: { type: 'integer', minimum: 1 } } }
const connect = { type: 'connect', name: 'Notes', target: { type: 'stdio', server: 'local' } }
const http = { type: 'http', url: 'https://mcp.example.test/private', auth: { type: 'oauth' } }
const grant = (connectionId, tool, mode) => ({ type: 'grant', connectionId, botId: 'scout', tool, mode })
const call = (connectionId, tool) => ({ type: 'call', connectionId, botId: 'scout', tool, args: { text: 'original', count: 2 } })
const decide = (requestId, approve = true) => ({ type: 'decide', requestId, approve })

function workspace(fixtures = false) {
  const data = new Map()
  const kv = {
    put: (key, value) => data.set(key, structuredClone(value)), get: key => structuredClone(data.get(key)),
    delete: key => data.delete(key), list: ({ prefix }) => structuredClone([...data].filter(([key]) => key.startsWith(prefix))),
  }
  const tools = ['read', 'send'].map(name => ({ name, inputSchema: schema, description: name, readOnly: name === 'read', private: 'secret' }))
  const transport = { async list() { return tools }, async call(target, tool, args) { return args.text } }
  const ctx = { storage: { kv }, getWebSockets: () => [] }
  const env = { RELAY_FIXTURES: fixtures ? '1' : '0', MCP_STDIO: transport, MCP_STDIO_SERVERS: ['local'] }
  const restart = () => ({ ctx, env, local: {} })
  let actor = restart()
  return {
    tools, transport, restart() { actor = restart() }, snapshot: () => invoke(actor, 'relay_mcp_snapshot', []),
    run: (cmd, key = '') => invoke(actor, 'relay_mcp_execute', [cmd, ['scout', 'writer'], 'https://relay.test/mcp-callback', key]),
  }
}

function rpc(method, id, tools) {
  if (method === 'notifications/initialized') return new Response(null, { status: 202 })
  const result = method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } }
    : method === 'tools/list' ? { tools: tools.map(tool => ({ ...tool, annotations: { readOnlyHint: tool.readOnly } })) }
    : { content: [] }
  return Response.json({ jsonrpc: '2.0', id, result })
}

test('only explicit read grants can auto-run; schema, bot and current catalog are enforced', async () => {
  const { run, snapshot, tools } = workspace()
  await assert.rejects(workspace(true).run({ ...connect, target: http }))
  await run(connect)
  const id = (await snapshot()).connections[0].id
  const read = call(id, 'read')
  await assert.rejects(run(read))
  await assert.rejects(run(grant(id, 'send', 'auto')))
  await run(grant(id, 'read', 'auto'))
  await assert.rejects(run({ ...read, botId: 'writer' }))
  for (const args of [{}, { text: 'x', count: 0 }, { text: 'x', extra: true }, { text: 3 }]) {
    await assert.rejects(run({ ...read, args }))
  }
  assert.equal((await run(read)).request.result, 'original')
  tools[0].readOnly = false
  await run({ type: 'refresh', connectionId: id })
  await assert.rejects(run(read))
  assert.deepEqual((await snapshot()).connections[0].grants, [])
})

test('approval binds the stored arguments, including across an ambiguous dispatch and restart', async () => {
  const { run, transport, snapshot, restart } = workspace()
  await run(connect)
  const id = (await snapshot()).connections[0].id
  await run(grant(id, 'send', 'ask'))
  const send = call(id, 'send')
  const { request } = await run(send, 'attempt:1')
  assert.equal(request.status, 'pending')
  await assert.rejects(run({ ...send, args: { text: 'edited' } }, 'attempt:1'))
  const sent = []
  let recovered
  transport.call = async (_, tool, args) => {
    sent.push({ tool, args })
    restart()
    recovered = (await run(send, 'attempt:1')).request.status
    throw new Error('secret')
  }
  const approval = { ...decide(request.id), args: { text: 'substituted' } }
  assert.equal((await run(approval)).request.status, 'uncertain')
  assert.equal(recovered, 'uncertain')
  restart()
  await assert.rejects(run(approval))
  assert.equal((await run({ ...send, args: { count: 2, text: 'original' } }, 'attempt:1')).request.id, request.id)
  assert.deepEqual(sent, [{ tool: 'send', args: send.args }])
  assert.doesNotMatch(JSON.stringify(await snapshot()), /secret/)
})

test('rejection, revoke and disconnect permanently close pending approvals', async () => {
  const { run, snapshot } = workspace()
  await run(connect)
  const id = (await snapshot()).connections[0].id
  const send = call(id, 'send')
  await run(grant(id, 'send', 'ask'))
  const rejected = (await run(send)).request.id
  assert.equal((await run(decide(rejected, false))).request.status, 'rejected')
  await assert.rejects(run(decide(rejected)))
  const revoked = (await run(send)).request.id
  await run(grant(id, 'send', 'off'))
  await run(grant(id, 'send', 'ask'))
  await assert.rejects(run(decide(revoked)))
  const removed = (await run(send)).request.id
  await run({ type: 'disconnect', connectionId: id })
  await assert.rejects(run(decide(removed)))
  assert.equal((await snapshot()).requests.filter(r => r.status === 'invalidated').length, 2)
})

test('revocation during HTTP setup prevents dispatch even if permission returns', async t => {
  const { run, tools, snapshot } = workspace()
  const sent = []
  let change
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    const { method, params, id } = JSON.parse(options.body)
    if (method === 'notifications/initialized') await change?.()
    if (method === 'tools/call') sent.push(params.name)
    return rpc(method, id, tools)
  })
  await run({ ...connect, target: { ...http, auth: { type: 'none' } } })
  const id = (await snapshot()).connections[0].id
  await run(grant(id, 'send', 'ask'))
  for (const action of ['unrelated', 'revoke', 'disconnect']) {
    const { request } = await run(call(id, 'send'))
    change = async () => {
      if (action === 'unrelated') return run(grant(id, 'read', 'auto'))
      if (action === 'disconnect') return run({ type: 'disconnect', connectionId: id })
      await run(grant(id, 'send', 'off'))
      await run(grant(id, 'send', 'ask'))
    }
    const reply = await run(decide(request.id))
    assert.deepEqual(sent, ['send'], action)
    assert.equal(reply.request.status, action === 'unrelated' ? 'completed' : 'invalidated')
  }
})

test('one-use OAuth state, private credentials and serialized rotation survive failed calls', async t => {
  const { run, snapshot, tools, restart } = workspace()
  await assert.rejects(run({ ...connect, target: { type: 'fixture' } }))
  await assert.rejects(run({ ...connect, target: { type: 'stdio', server: 'unknown' } }))
  const issuer = 'https://login.test'
  const seen = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === http.url) {
      if (!options.headers.authorization) return new Response(null, { status: 401 })
      const { method, id } = JSON.parse(options.body)
      if (method === 'tools/call') throw new Error('secret')
      return rpc(method, id, tools)
    }
    if (url === 'https://mcp.example.test/.well-known/oauth-protected-resource/private') {
      return Response.json({ resource: http.url, authorization_servers: [issuer] })
    }
    if (url === issuer + '/.well-known/oauth-authorization-server') return Response.json({
      issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token', code_challenge_methods_supported: ['S256'],
    })
    if (url !== issuer + '/token') throw new Error('Unexpected OAuth endpoint')
    const refresh = new URLSearchParams(options.body).get('refresh_token')
    if (refresh) seen.push(refresh)
    return Response.json({ access_token: 'secret-access', refresh_token: refresh ? refresh + '!' : 'secret', token_type: 'Bearer', expires_in: 5 })
  })
  const { authorizeUrl } = await run({ ...connect, target: { ...http, auth: { type: 'oauth', clientId: 'client' } } })
  const state = new URL(authorizeUrl).searchParams.get('state')
  restart()
  const callback = { type: 'oauth.callback', url: `https://relay.test/mcp-callback?code=one&state=${state}` }
  await run(callback)
  await assert.rejects(run(callback))
  const id = (await snapshot()).connections[0].id
  await run(grant(id, 'read', 'auto'))
  await Promise.all([run(call(id, 'read')), run(call(id, 'read'))])
  restart()
  assert.equal((await run(call(id, 'read'))).request.status, 'failed')
  // Discovery also rotates the short-lived initial grant.
  assert.deepEqual(seen, ['secret', 'secret!', 'secret!!', 'secret!!!'])
  assert.doesNotMatch(JSON.stringify(await snapshot()), /secret|private|verifier/)
})
