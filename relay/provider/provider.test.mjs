import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { build } from 'esbuild'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare'
import { eventData } from '../sse.ts'

const bundle = await build({
  bundle: true, write: false, format: 'esm', external: ['cloudflare:workers'],
  stdin: { resolveDir: import.meta.dirname, contents: `
    import { providerFor, readExecutor, credentialRequest } from './index.ts'
    export { RelayCredentials } from './index.ts'
    export default { async fetch(request, env) {
      const path = new URL(request.url).pathname
      if (path.startsWith('/api/')) return credentialRequest(request, env)
      if (path.startsWith('/fixture')) env = { RELAY_FIXTURES: '1' }
      if (path.startsWith('/mock')) env = { CREDENTIALS: { getByName: () => ({ accessToken: () => 'subscription' }) } }
      const events = []
      const controller = new AbortController()
      try {
        if (path === '/read') return Response.json(await readExecutor(env))
        const input = { bot: 'Scout', prompt: 'Make a packing list', memories: [], history: [] }
        if (path === '/mcp') input.tools = ['one', 'two'].map(connection => ({
          connection, connectionId: connection, name: 'note.post', description: 'Post', inputSchema: { type: 'object' }
        }))
        if (request.method === 'POST') Object.assign(input, await request.json())
        const invoke = async (tool, args) => {
          events.push({ connection: tool.connectionId, args })
          return tool.readOnly ? { id: 'read', status: 'completed', result: '63°F' } : { id: 'write', status: 'pending' }
        }
        for await (const event of providerFor(env).stream(input, env, controller.signal, invoke)) {
          events.push(event)
          if (path.endsWith('/abort')) controller.abort()
        }
        return Response.json(events)
      } catch (error) { return Response.json({ events, error: error.message }, { status: 502 }) }
    } }
  ` },
})

test('SSE preserves data whitespace and UTF-8 across single-byte reads, and cancels open bodies', async () => {
  let cancelled = 0
  const body = new ReadableStream({
    start(c) {
      for (const byte of Buffer.from(':comment\r\ndata:  🌲\r\ndata\ndata:\tend\r\r')) c.enqueue(Uint8Array.of(byte))
    },
    cancel() { cancelled++ },
  })
  for await (const value of eventData(body)) {
    assert.equal(value, ' 🌲\n\n\tend')
    break
  }
  assert.equal(body.locked, false)
  const controller = new AbortController()
  const idle = new ReadableStream({ cancel() { cancelled++ } })
  const pending = eventData(idle, { signal: controller.signal }).next()
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(idle.locked, false)
  assert.equal(cancelled, 2)
})

test('Responses handles mixed SSE endings and stops on cancellation, malformed or incomplete events', async t => {
  let body
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-06-01',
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
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-06-01',
    durableObjects: { CREDENTIALS: { className: 'RelayCredentials', useSQLite: true } },
    bindings: { EXECUTOR_TOKEN: 'fixture' },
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
      if (req.url === 'https://mcp.executor.sh/mcp') {
        assert.equal(req.headers.get('authorization'), 'Bearer fixture')
        const { method, params } = await req.json()
        assert.equal(method, 'tools/call')
        assert.equal(params.name, 'call')
        assert.equal(params._meta['io.modelcontextprotocol/protocolVersion'], req.headers.get('mcp-protocol-version'))
        assert.deepEqual(params.arguments, { calls: {
          path: 'tools["things-cloud"].things_find_tasks', input: { contains_text: 'Big Sur', status: 'pending' },
        } })
        const value = fail ? { ok: false, error: 'private' } : { ok: true, value: [{ note: 'private' }] }
        const structuredContent = { status: 'completed', execution: { ok: true, value } }
        return Response.json({ id: 1, result: { structuredContent } })
      }
      assert.equal(req.url, 'https://api.openai.com/v1/responses')
      assert.equal(req.headers.get('authorization'), 'Bearer new')
      const body = await req.json()
      assert.equal(body.store, false)
      assert.equal(body.stream, true)
      const tools = body.tools[0].tools
      assert.equal(tools[0].name, 'create_pack_list')
      assert.equal(tools[0].strict, true)
      assert.deepEqual(tools[0].parameters.required, ['items'])
      const item = { type: 'function_call', call_id: 'c1', name: 'create_pack_list', arguments: '{"items":["Coastal windbreaker"]}' }
      if (tools.length > 1) {
        assert.equal(body.parallel_tool_calls, false)
        assert.notEqual(tools[1].name, tools[2].name)
        item.name = tools[2].name
        item.arguments = JSON.stringify({ text: 'Meet at noon' })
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
    { type: 'delta', text: 'Ready ' }, { type: 'delta', text: '🌲' }, { type: 'pack.create', items: ['Coastal windbreaker'] },
  ])
  assert.equal(refreshes, 1)
  const reply = await (await get('/mcp')).json()
  assert.deepEqual(reply.at(-2), { connection: 'two', args: { text: 'Meet at noon' } })
  assert.equal(reply.at(-1).type, 'approval')
  assert.equal(reply.at(-1).requestId, 'write')
  assert.equal(await (await get('/read')).json(), 'Things: 1 pending Big Sur task.')
  fail = true
  assert.equal((await (await get('/read')).json()).error, 'Executor read failed')
  const partial = await (await get('/mcp')).json()
  assert.equal(partial.error, 'Incomplete ChatGPT reply')
  assert.deepEqual(partial.events.map(e => e.type), ['delta', 'delta'])
  await get(credential, 'DELETE')
  assert.equal((await get('/chat')).status, 502)
  assert.equal(requests, 11)
})

test('Responses replays auto and approved calls, without executing a pending action twice', async t => {
  const bodies = [], outputs = []
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-06-01',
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
    assert.match(bodies.at(-1).tools[0].tools[2].description, /post_note/)
  }
  for (const [next, error] of [
    [[weather], 'Duplicate call ID'],
    [[call('c', 'mcp_1', { tags: ['weather'], text: 'Hello' })], 'Duplicate tool call'],
    [[weather, note], 'Unexpected parallel calls'],
    [[call('c', 'create_pack_list', { items: [] })], 'Invalid packing list'],
    [[call('c', 'create_pack_list', {})], 'Invalid packing list'],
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
