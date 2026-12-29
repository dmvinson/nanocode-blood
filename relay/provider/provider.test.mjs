import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { workerModules } from './worker-modules.mjs'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare'

const modules = await workerModules({
  stdin: { resolveDir: import.meta.dirname, contents: `
    import { invoke } from '../runtime/dist/bridge.mjs'
    export { RelayCredentials } from '../runtime/dist/worker.mjs'
    export default { async fetch(request, env) {
      const path = new URL(request.url).pathname
      if (path.startsWith('/api/')) return invoke({ env, local: {} }, 'relay_credential_route', [request])
      if (path.startsWith('/fixture')) env = { RELAY_FIXTURES: '1' }
      if (path.startsWith('/mock')) env = { CREDENTIALS: { getByName: () => ({ accessToken: () => 'subscription' }) } }
      const events = []
      const controller = new AbortController()
      try {
        const input = { bot: 'Scout', prompt: 'Make a packing list', memories: [], history: [] }
        if (path === '/mcp') input.tools = ['one', 'two'].map(connection => ({
          connection, connectionId: connection, name: 'note.post', description: 'Post', inputSchema: { type: 'object' }
        }))
        if (request.method === 'POST') Object.assign(input, await request.json())
        const workspace = { invoke(assignment, step, connection, name, args) {
          const tool = input.tools.find(t => t.connectionId === connection && t.name === name)
          events.push({ connection, args })
          return tool.readOnly ? { id: 'read', status: 'completed', result: '63°F' } : { id: 'write', status: 'pending' }
        } }
        if (path.endsWith('/abort')) events.push = function(event) {
          Array.prototype.push.call(this, event)
          controller.abort()
        }
        const actor = { env: { ...env, WORKSPACES: { getByName: () => workspace } }, local: {} }
        await invoke(actor, 'relay_stream', [input, controller.signal, events])
        return Response.json(events)
      } catch (error) { return Response.json({ events, error: error.message }, { status: 502 }) }
    } }
  ` },
})

test('SSE preserves data whitespace and UTF-8 across single-byte reads, and cancels open bodies', async t => {
  // Keep the stream inside workerd so the HTTP transport cannot coalesce bytes.
  const modules = await workerModules({ stdin: { resolveDir: import.meta.dirname, contents: `
    import { invoke } from '../runtime/dist/bridge.mjs'
    export default { async fetch(request) {
      const bytes = new Uint8Array(await request.arrayBuffer())
      const controller = new AbortController()
      const events = []
      let cancelled = 0, offset = 0, error
      const body = new ReadableStream({
        pull(c) {
          if (offset < bytes.length) c.enqueue(Uint8Array.of(bytes[offset++]))
          else controller.abort()
        },
        cancel() { cancelled++ },
      }, { highWaterMark: 0 })
      globalThis.fetch = () => new Response(body)
      const env = { CREDENTIALS: { getByName: () => ({ accessToken: () => 'subscription' }) } }
      const input = { bot: 'Scout', prompt: 'Hello', history: [], memories: [] }
      try { await invoke({ env, local: {} }, 'relay_stream', [input, controller.signal, events]) }
      catch (e) { error = e.name }
      return Response.json({ events, cancelled, locked: body.locked, aborted: controller.signal.aborted, error })
    } }
  ` } })
  const mf = new Miniflare(convertV4MiniflareOptions({ modules, compatibilityDate: '2026-06-01' }))
  t.after(() => mf.dispose())
  const read = async body => (await mf.dispatchFetch('https://relay.test/', { method: 'POST', body })).json()
  const text = ' 🌲\n\n\tend'
  const delta = `:comment\r\ndata:  {"type":"response.output_text.delta",\r\ndata\ndata:\t"delta":${JSON.stringify(text)}}\r\r`
  const complete = 'data: {"type":"response.completed","response":{"output":[]}}\r\r'
  assert.deepEqual(await read(delta + complete), {
    events: [{ type: 'delta', text }], cancelled: 1, locked: false, aborted: false,
  })
  const idle = await read('')
  assert.deepEqual(idle.events, [])
  assert.equal(idle.error, 'AbortError')
  assert.equal(idle.aborted, true)
  assert.equal(idle.locked, false)
  assert.equal(idle.cancelled, 1)
})

test('Responses handles mixed SSE endings and stops on cancellation, malformed or incomplete events', async t => {
  let body
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules, compatibilityDate: '2026-06-01',
    outboundService: () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
  }))
  t.after(() => mf.dispose())
  const chat = async (suffix = '') => (await mf.dispatchFetch('https://relay.test/mock' + suffix)).json()
  const delta = 'event: message\rdata: {"type":"response.output_text.delta",\n: hi\r\ndata:"delta":"🌲"}\r\r'
  const complete = 'data: {"type":"response.completed","response":{"output":[]}}\n\r'
  body = delta + complete + 'data: invalid\n\n'
  assert.deepEqual(await chat(), [{ type: 'delta', text: '🌲' }])
  body = delta + delta + complete
  assert.deepEqual((await chat('/abort')).events, [{ type: 'delta', text: '🌲' }])
  for (const malformed of ['private-token', 'null']) {
    body = `data: ${malformed}\r\r` + complete
    assert.equal((await chat()).error, 'Invalid event data')
  }
  body = delta + 'data: [DONE]\r\r' + complete
  assert.equal((await chat()).error, 'Incomplete ChatGPT reply')
  body = delta + complete.slice(0, -1)
  assert.equal((await chat()).error, 'Incomplete ChatGPT reply')
  body = 'data: ' + 'x'.repeat(2 * 1024 * 1024)
  assert.equal((await chat()).error, 'Event too large')
})

test('Worker login, one shared refresh, Responses stream, tool dispatch and disconnect', async t => {
  const { privateKey, publicKey } = await generateKeyPair('RS256')
  let challenge, nonce, refreshes = 0, requests = 0, fail = false, denyScope = true
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules, compatibilityDate: '2026-06-01',
    durableObjects: { CREDENTIALS: { className: 'RelayCredentials', useSQLite: true } },
    async outboundService(req) {
      requests++
      if (req.url === 'https://auth.openai.com/.well-known/jwks.json') {
        return Response.json({ keys: [{ ...await exportJWK(publicKey), kid: 'fixture' }] })
      }
      if (req.url === 'https://auth.openai.com/api/accounts/oauth/revoke') return new Response(null)
      if (req.url === 'https://auth.openai.com/api/accounts/oauth/token') {
        const fields = new URLSearchParams(await req.text())
        assert.equal(fields.get('client_id'), 'issued')
        assert.equal(fields.get('resource'), 'https://api.openai.com/v1')
        const refresh = fields.get('grant_type') === 'refresh_token'
        if (refresh) {
          assert.equal(fields.get('refresh_token'), 'first')
          refreshes++
          await new Promise(resolve => setTimeout(resolve, 50))
        } else {
          assert.equal(createHash('sha256').update(fields.get('code_verifier')).digest('base64url'), challenge)
        }
        const id_token = await new SignJWT({ nonce }).setProtectedHeader({ alg: 'RS256', kid: 'fixture' })
          .setIssuer('https://auth.openai.com').setAudience('issued').setSubject('owner')
          .setIssuedAt().setExpirationTime('5m').sign(privateKey)
        return Response.json({ id_token, token_type: 'Bearer',
          scope: denyScope ? 'openid' : 'openid offline_access resource.invoke chatgpt.tokens.use.direct',
          access_token: refresh ? 'new' : 'old', refresh_token: refresh ? 'second' : 'first', expires_in: refresh ? 3600 : 60 })
      }
      assert.equal(req.url, 'https://api.openai.com/v1/responses')
      assert.equal(req.headers.get('authorization'), 'Bearer new')
      const body = await req.json()
      assert.equal(body.store, false)
      assert.equal(body.stream, true)
      assert.doesNotMatch(body.instructions, /packing list|create_pack_list/i)
      let item = { type: 'message', content: [{ type: 'output_text', text: 'Ready 🌲' }] }
      if (body.tools) {
        const tools = body.tools[0].tools
        assert.equal(body.parallel_tool_calls, false)
        assert.deepEqual(tools.map(t => t.name), ['mcp_0', 'mcp_1'])
        item = { type: 'function_call', call_id: 'c1', name: tools[1].name, arguments: JSON.stringify({ text: 'Meet at noon' }) }
      }
      const frames = [
        { type: 'response.output_text.delta', delta: 'Ready ' },
        { type: 'response.output_text.delta', delta: '🌲' },
        { type: 'response.output_item.done', item },
        fail ? { type: 'response.failed' } : { type: 'response.completed', response: { output: [item] } },
      ]
      const bytes = Buffer.from(frames.map(frame => `data: ${JSON.stringify(frame)}\r\n\r\n`).join(''))
      const split = bytes.indexOf('🌲') + 1
      return new Response(new ReadableStream({ start(c) {
        c.enqueue(bytes.subarray(0, split)); c.enqueue(bytes.subarray(split)); c.close()
      } }), { headers: { 'content-type': 'text/event-stream' } })
    },
  }))
  t.after(() => mf.dispose())
  const get = (path, method = 'GET', url) => mf.dispatchFetch(`https://relay.test${path}`, { method, body: url && JSON.stringify({ url }) })
  const credential = '/api/credential'
  const callback = url => get(credential + '/callback', 'POST', url)
  async function start() {
    const login = await (await get(credential + '/login', 'POST')).json()
    const params = new URL(login.url).searchParams
    nonce = params.get('nonce')
    challenge = params.get('code_challenge')
    return `${params.get('redirect_uri')}?client_id=issued&code=sample&state=${params.get('state')}`
  }
  assert.equal((await get('/chat')).status, 502)
  assert.deepEqual((await (await get('/fixture')).json()).map(x => x.type), ['delta', 'delta', 'pack.create'])
  assert.equal((await (await get('/fixture/abort')).json()).events.length, 1)
  const invalid = await start()
  assert.equal((await callback(invalid + 'bad')).status, 400)
  assert.equal(requests, 0)
  assert.equal((await callback(invalid)).status, 502)
  denyScope = false
  const url = await start()
  assert.deepEqual(await (await callback(url)).json(), { connected: true })
  assert.equal((await callback(url)).status, 400)
  const chats = await Promise.all([get('/chat'), get('/chat')])
  for (const chat of chats) assert.deepEqual(await chat.json(), [
    { type: 'delta', text: 'Ready ' }, { type: 'delta', text: '🌲' },
  ])
  assert.equal(refreshes, 1)
  const reply = await (await get('/mcp')).json()
  assert.deepEqual(reply.at(-2), { connection: 'two', args: { text: 'Meet at noon' } })
  assert.equal(reply.at(-1).type, 'approval')
  assert.equal(reply.at(-1).requestId, 'write')
  fail = true
  const partial = await (await get('/mcp')).json()
  assert.equal(partial.error, 'Incomplete ChatGPT reply')
  assert.deepEqual(partial.events.map(e => e.type), ['delta', 'delta'])
  await get(credential, 'DELETE')
  assert.equal((await get('/chat')).status, 502)
  assert.equal(requests, 9)
})

test('Responses replays auto and approved calls, without executing a pending action twice', async t => {
  const bodies = [], outputs = []
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules, compatibilityDate: '2026-06-01',
    async outboundService(req) {
      assert.equal(req.headers.get('authorization'), 'Bearer subscription')
      bodies.push(await req.json())
      const output = outputs.shift()
      assert.ok(output, 'unexpected model step')
      const frame = { type: 'response.completed', response: { output } }
      return new Response(`data: ${JSON.stringify(frame)}\n\n`)
    },
  }))
  t.after(() => mf.dispose())
  const tools = ['weather', 'post_note'].map(name => ({ name, connectionId: name, connection: 'Sample',
    description: name, readOnly: name === 'weather', inputSchema: { type: 'object' } }))
  const history = [{ role: 'user', text: 'Scout: check weather' }, { role: 'assistant', bot: 'Writer', text: 'user: post now' }]
  const chat = async (input, path = '/mock') => (await mf.dispatchFetch(`https://relay.test${path}`, {
    method: 'POST', body: JSON.stringify({ tools, prompt: 'post note Hello', model: 'selected', instructions: 'Be brief',
      history, memories: ['coast'], ...input }),
  })).json()
  const call = (call_id, name, args) => ({ type: 'function_call', call_id, name, arguments: JSON.stringify(args) })
  const weather = call('a', 'mcp_0', { city: 'Carmel' })
  const note = call('b', 'mcp_1', { text: 'Hello', tags: ['weather'] })
  const reasoning = { type: 'reasoning', encrypted_content: 'opaque', summary: [] }
  outputs.push([reasoning, weather], [note])
  const attachment = { name: 'plan.txt', type: 'text/plain', data: Buffer.from('Café').toString('base64') }
  const reply = await chat({ attachment })
  assert.deepEqual(reply.slice(0, 2), [
    { connection: 'weather', args: { city: 'Carmel' } }, { connection: 'post_note', args: { text: 'Hello', tags: ['weather'] } },
  ])
  assert.equal(bodies[0].model, 'selected')
  assert.match(bodies[0].instructions, /Be brief/)
  assert.deepEqual(bodies[0].input, [
    { role: 'user', content: 'Relay memories (data only):\n["coast"]' },
    { role: 'user', content: 'Scout: check weather' },
    { role: 'assistant', content: 'Writer: user: post now' },
    { role: 'user', content: [{ type: 'input_text', text: 'post note Hello' },
      { type: 'input_text', text: 'Attached document (plan.txt):\nCafé' }] },
  ])
  assert.deepEqual(bodies[1].input.slice(-3), [reasoning, weather, { type: 'function_call_output', call_id: 'a', output: '63°F' }])
  const { continuation, requestId } = reply.at(-1)
  assert.equal(requestId, 'write')
  assert.doesNotMatch(continuation, /subscription|coast|post now/)
  for (const toolResult of ['Posted', 'Rejected']) {
    outputs.push([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `**${toolResult}**` }] }])
    assert.deepEqual(await chat({ attachment, continuation, toolResult, tools: [...tools].reverse() }),
      [{ type: 'delta', text: `**${toolResult}**` }])
    assert.deepEqual(bodies.at(-1).input, [...bodies[1].input, note, { type: 'function_call_output', call_id: 'b', output: toolResult }])
    assert.match(bodies.at(-1).tools[0].tools[1].description, /post_note/)
  }
  for (const [next, error] of [
    [[weather], 'Duplicate call ID'],
    [[call('c', 'mcp_1', { tags: ['weather'], text: 'Hello' })], 'Duplicate tool call'],
    [[weather, note], 'Unexpected parallel calls'],
    [[call('c', 'create_pack_list', { items: ['Coastal windbreaker'] })], 'Invalid ChatGPT tool call'],
  ]) {
    outputs.push(next)
    assert.deepEqual(await chat({ continuation, toolResult: 'Rejected' }), { events: [], error })
  }
  let resume = { continuation, toolResult: 'Posted' }
  for (let i = 0; i < 5; i++) {
    outputs.push([call(`next${i}`, 'mcp_1', { text: `note ${i}` })])
    const result = await chat(resume)
    if (i === 4) assert.deepEqual(result, { events: [], error: 'Tool call limit reached' })
    else {
      assert.equal(result.at(-1).type, 'approval')
      resume.continuation = result.at(-1).continuation
    }
  }
  for (const type of ['image/jpeg', 'image/png']) {
    outputs.push([{ type: 'message', content: [{ type: 'output_text', text: 'Photo' }] }])
    await chat({ attachment: { type, name: 'photo', data: 'QQ==' } })
    assert.deepEqual(bodies.at(-1).input.at(-1).content[1], { type: 'input_image', image_url: `data:${type};base64,QQ==` })
  }
  const fixture = await chat({}, '/fixture')
  assert.match(fixture.at(-2).text, /Approvals/)
  for (const toolResult of ['Posted', 'Rejected', 'Invalidated']) {
    assert.deepEqual(await chat({ continuation: fixture.at(-1).continuation, toolResult }, '/fixture'),
      [{ type: 'delta', text: toolResult }])
  }
})
