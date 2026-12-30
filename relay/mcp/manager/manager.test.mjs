import assert from 'node:assert/strict'
import { test } from 'node:test'
import { host, legacyHost } from '../../runtime/world-host.mjs'
import { syntheticUpstream } from '../../provider/upstream.mjs'

const schema = { type: 'object', required: ['text'], additionalProperties: false,
  properties: { text: { type: 'string', minLength: 1 }, count: { type: 'integer', minimum: 1 } } }
const http = { type: 'http', url: 'https://mcp.example.test/private', auth: { type: 'none' } }
const connect = { type: 'connect', name: 'Notes', target: http }
const grant = (connectionId, tool, mode) => ({ type: 'grant', connectionId, botId: 'scout', tool, mode })
const call = (connectionId, tool) => ({ type: 'call', connectionId, botId: 'scout', tool, args: { text: 'original', count: 2 } })
const decide = (requestId, approve = true) => ({ type: 'decide', requestId, approve })

function workspace(model) {
  const tools = ['read', 'send'].map(name => ({ name, inputSchema: schema, description: name, readOnly: name === 'read', private: 'secret' }))
  const sent = []
  const peer = { async fetch(url, options) {
    if (url === 'https://api.openai.com/v1/responses') return model.fetch(url, options)
    assert.equal(url, http.url)
    const { method, params, id } = JSON.parse(options.body)
    if (method === 'notifications/initialized') await peer.change?.()
    if (method === 'tools/call') {
      sent.push(params)
      await peer.dispatch?.()
      return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: params.arguments.text }] } })
    }
    return rpc(method, id, tools)
  } }
  const world = legacyHost(model ?? {}, {}, [], { fetch: (...args) => peer.fetch(...args), randomUrl: () => 'v'.repeat(43) })
  return {
    tools, sent, peer, world, snapshot: async () => (await world.request('state')).mcp,
    run: (cmd, status) => world.request('mcp', cmd, status),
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
  const { run, snapshot, tools, sent, world } = workspace()
  let probes = 0
  using fixture = host({ env: { RELAY_FIXTURES: '1' } }, {}, [], {
    fetch: async () => { probes++; return new Response(null, { status: 403 }) },
  })
  await fixture.request('mcp', connect, 400)
  assert.equal(probes, 0)
  assert.deepEqual((await fixture.request('state')).mcp.connections, [])
  await run(connect)
  const id = (await snapshot()).connections[0].id
  const read = call(id, 'read')
  await run(read, 400)
  await run(grant(id, 'send', 'auto'), 400)
  await run(grant(id, 'read', 'auto'))
  await run({ ...read, botId: 'writer' }, 400)
  await run({ ...read, botId: 'unknown' }, 400)
  for (const args of [undefined, {}, { text: 'x', count: 0 }, { text: 'x', extra: true }, { text: 3 }]) {
    await run({ ...read, args }, 400)
  }
  assert.deepEqual((await snapshot()).requests, [])
  assert.equal((await run(read)).request.result, 'original')
  await run(grant(id, 'send', 'ask'))
  const pending = (await run(call(id, 'send'))).request
  assert.equal(pending.status, 'pending')
  tools[0].readOnly = false
  tools[1].description = 'Changed destination'
  await run({ type: 'refresh', connectionId: id })
  await world.restart()
  await run(read, 400)
  assert.deepEqual((await snapshot()).connections[0].grants, [])
  await run(grant(id, 'send', 'ask'))
  await run(decide(pending.id), 400)
  assert.equal((await snapshot()).requests.at(-1).status, 'invalidated')
  assert.deepEqual(sent, [{ name: 'read', arguments: read.args }])
})

// Bounded to one connection, a fixed catalog and one permission change.
// Only an unchanged ask grant may keep an existing approval alive.
test('every reachable grant transition preserves admission and approval scope after restart', async () => {
  let checked = 0
  for (const tool of ['read', 'send']) {
    const modes = tool === 'read' ? ['off', 'ask', 'auto'] : ['off', 'ask']
    for (const before of modes) for (const next of ['off', 'ask', 'auto', 'invalid']) {
      const { world, run, snapshot, sent } = workspace()
      await run(connect)
      const id = (await snapshot()).connections[0].id
      const action = call(id, tool)
      await run(grant(id, tool, before))
      const first = await run(action, before === 'off' ? 400 : 200)
      const outcome = { off: undefined, ask: 'pending', auto: 'completed' }
      assert.equal(first.request?.status, outcome[before])
      const valid = modes.includes(next)
      await run(grant(id, tool, next), valid ? 200 : 400)
      await world.restart()
      const current = valid ? next : before
      const grants = current === 'off' ? [] : [{ botId: 'scout', tool, mode: current }]
      assert.deepEqual((await snapshot()).connections[0].grants, grants)
      if (before === 'ask') {
        const accept = decide(first.request.id)
        await run(accept, current === 'ask' ? 200 : 400)
        await run(accept, 400)
        assert.equal((await snapshot()).requests[0].status, current === 'ask' ? 'completed' : 'invalidated')
      }
      await run({ ...action, botId: 'writer' }, 400)
      const second = await run(action, current === 'off' ? 400 : 200)
      assert.equal(second.request?.status, outcome[current])
      const approved = before === 'ask' && current === 'ask'
      assert.equal(sent.length, Number(before === 'auto') + Number(approved) + Number(current === 'auto'))
      checked++
    }
  }
  assert.equal(checked, 20)
})

for (const changed of [true, false]) test(`lost Run checkpoint: ${changed ? 'changed arguments fail' : 'uncertain write is never repeated'}`, async () => {
  const write = { tool: 'Notes / send', id: 'write', args: '{"text":"original","count":2}' }
  const retry = { ...write, args: changed ? '{"text":"edited"}' : '{"count":2,"text":"original"}' }
  const model = syntheticUpstream('chatgpt', changed ? [write, retry] : [write, retry, { callId: 'write', echo: true }])
  const { run, peer, snapshot, world, sent } = workspace(model)
  await run(connect)
  const id = (await snapshot()).connections[0].id
  await run(grant(id, 'send', 'ask'))
  await world.request('command', { type: 'message.send', threadId: 'scout', botId: 'scout', text: 'Write' })
  await world.tick()
  const cut = world.runContexts[0].storage.interrupt('output', false, 'put')
  await assert.rejects(world.tick(), error => error === cut)
  const [request] = (await snapshot()).requests
  assert.equal(request.status, 'pending')
  using restarted = world.crash()
  let recovered = restarted
  peer.dispatch = () => {
    recovered = restarted.crash()
    throw new Error('secret')
  }
  const approval = { ...decide(request.id), args: { text: 'substituted' } }
  if (!changed) assert.equal((await restarted.request('mcp', approval)).request.status, 'uncertain')
  while (await recovered.tick()) {}
  const state = await recovered.request('state')
  assert.equal(state.runs[0].status, changed ? 'failed' : 'completed')
  assert.deepEqual(state.mcp.requests.map(r => [r.id, r.args]), [[request.id, JSON.parse(write.args)]])
  if (!changed) {
    assert.equal(state.mcp.requests[0].status, 'uncertain')
    assert.match(state.messages.at(-1).text, /uncertain/)
    await recovered.restart()
    await recovered.request('mcp', approval, 400)
  }
  assert.deepEqual(sent, changed ? [] : [{ name: 'send', arguments: JSON.parse(write.args) }])
  assert.doesNotMatch(JSON.stringify(state), /secret/)
  model.assertDone()
})

test('a waiting Run cannot spend an approval after its memory grant is revoked and restored', async () => {
  const upstream = syntheticUpstream('chatgpt', [{ tool: 'Notes / post_note', id: 'post', args: '{"text":"Trip"}' }])
  using world = legacyHost(upstream, {}, [])
  const { request } = world
  const added = await request('command', { type: 'memory.add', botId: 'writer', text: 'Trip' })
  const share = { botId: 'scout', memoryId: added.memories[0].id }
  await request('command', { type: 'memory.share', ...share })
  await request('mcp', upstream.server)
  const id = (await request('state')).mcp.connections[0].id
  await request('mcp', grant(id, 'post_note', 'ask'))
  await request('command', { type: 'message.send', threadId: 'scout', botId: 'scout', text: 'Post it' })
  await world.tick()
  await world.tick()
  const pending = await request('state')
  assert.equal(pending.runs[0].status, 'waiting')
  assert.equal(pending.mcp.requests[0].status, 'pending')
  await request('command', { type: 'memory.revoke', ...share })
  await world.restart()
  await request('command', { type: 'memory.share', ...share })
  await request('mcp', decide(pending.mcp.requests[0].id), 400)
  assert.equal((await request('state')).mcp.requests[0].status, 'invalidated')
  assert.ok(!upstream.calls.includes('tools/call'))
  upstream.assertDone()
})

test('rejection, revoke and disconnect permanently close pending approvals', async () => {
  const { run, snapshot, sent, world } = workspace()
  await run(connect)
  const id = (await snapshot()).connections[0].id
  const send = call(id, 'send')
  await run(grant(id, 'send', 'ask'))
  const rejected = (await run(send)).request.id
  assert.equal((await run(decide(rejected, false))).request.status, 'rejected')
  await run(decide(rejected), 400)
  const revoked = (await run(send)).request.id
  await run(grant(id, 'send', 'off'))
  for (const closed of [rejected, revoked]) {
    assert.equal((await run(decide(closed), 400)).error, 'Not a pending request')
  }
  await run(grant(id, 'send', 'ask'))
  await run(decide(revoked), 400)
  const removed = (await run(send)).request.id
  await run({ type: 'disconnect', connectionId: id })
  await world.restart()
  await run(decide(removed), 400)
  assert.deepEqual((await snapshot()).requests.map(r => r.status), ['rejected', 'invalidated', 'invalidated'])
  assert.deepEqual(sent, [])
})

test('revocation during HTTP setup prevents dispatch even if permission returns', async () => {
  const { run, peer, sent, snapshot } = workspace()
  await run(connect)
  const id = (await snapshot()).connections[0].id
  await run(grant(id, 'send', 'ask'))
  for (const action of ['unrelated', 'revoke', 'disconnect']) {
    const { request } = await run(call(id, 'send'))
    let duplicate
    peer.change = async () => {
      duplicate = await run(decide(request.id), 400)
      if (action === 'unrelated') return run(grant(id, 'read', 'auto'))
      if (action === 'disconnect') return run({ type: 'disconnect', connectionId: id })
      await run(grant(id, 'send', 'off'))
      await run(grant(id, 'send', 'ask'))
    }
    const reply = await run(decide(request.id))
    assert.equal(duplicate.error, 'Decision in progress')
    assert.deepEqual(sent.map(p => p.name), ['send'], action)
    assert.equal(reply.request.status, action === 'unrelated' ? 'completed' : 'invalidated')
  }
})

test('one-use OAuth state, private credentials and serialized rotation survive failed calls', async () => {
  const { run, snapshot, tools, world, peer } = workspace()
  await run({ ...connect, target: { type: 'fixture' } }, 400)
  await run({ ...connect, target: { type: 'stdio', server: 'unknown' } }, 400)
  const issuer = 'https://login.test'
  const seen = []
  let exchanges = 0, calls = 0
  peer.fetch = async (url, options) => {
    if (url === http.url) {
      if (!options.headers.authorization) return new Response(null, { status: 401 })
      const { method, id } = JSON.parse(options.body)
      if (method === 'tools/call') {
        calls++
        throw new Error('secret')
      }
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
    if (refresh) seen.push(refresh === 'secret' + '!'.repeat(seen.length))
    else exchanges++
    return Response.json({ access_token: 'secret-access', refresh_token: refresh ? refresh + '!' : 'secret', token_type: 'Bearer', expires_in: 5 })
  }
  const begin = { ...connect, target: { ...http, auth: { type: 'oauth', clientId: 'client' } } }
  for (const delay of [600000, 599999]) {
    const { authorizeUrl } = await run(begin)
    const state = new URL(authorizeUrl).searchParams.get('state')
    await world.restart()
    world.advance(delay)
    const callback = `/mcp-callback?code=one&state=${state}`
    assert.equal((await world.exchange(callback)).status, delay === 600000 ? 400 : 303)
    await world.restart()
    assert.equal((await world.exchange(callback)).status, 400)
    assert.equal(exchanges, delay === 600000 ? 0 : 1)
  }
  const id = (await snapshot()).connections[0].id
  await run(grant(id, 'read', 'auto'))
  const replies = await Promise.all([run(call(id, 'read')), run(call(id, 'read'))])
  assert.deepEqual(replies.map(r => r.request.status), ['failed', 'failed'])
  await world.restart()
  assert.equal((await run(call(id, 'read'))).request.status, 'failed')
  // Discovery also rotates the short-lived initial grant.
  assert.equal(calls, 3)
  assert.deepEqual(seen, [true, true, true, true])
  seen.length = 0
  // The command API and browser callback consume the same one-use record.
  const { authorizeUrl } = await run(begin)
  const state = new URL(authorizeUrl).searchParams.get('state')
  const path = `/mcp-callback?code=two&state=${state}`
  const callback = { type: 'oauth.callback', url: `http://localhost${path}` }
  await world.restart()
  await run(callback)
  await run(callback, 400)
  assert.equal((await world.exchange(path)).status, 400)
  assert.equal(exchanges, 2)
  assert.deepEqual(seen, [true])
  assert.equal((await snapshot()).connections.length, 2)
  assert.doesNotMatch(JSON.stringify(await snapshot()), /secret|private|verifier|v{43}/)
})
