import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { build } from 'esbuild'
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare'

const bundle = await build({
  bundle: true, write: false, format: 'esm', external: ['cloudflare:workers'],
  stdin: { resolveDir: import.meta.dirname, contents: `
    import { providerFor, readExecutor, credentialRequest } from './index.ts'
    export { RelayCredentials } from './index.ts'
    export default { async fetch(request, env) {
      const path = new URL(request.url).pathname
      if (path.startsWith('/api/')) return credentialRequest(request, env)
      if (path.startsWith('/fixture')) env = { RELAY_FIXTURES: '1' }
      const events = []
      const controller = new AbortController()
      try {
        if (path === '/read') return Response.json(await readExecutor(env))
        const input = { bot: 'Scout', prompt: 'Make a packing list', context: ['coast'] }
        if (path === '/mcp') input.tools = ['one', 'two'].map(connection => ({
          connection, connectionId: connection, name: 'note.post', description: 'Post', inputSchema: { type: 'object' }
        }))
        const invoke = async (tool, args) => {
          events.push({ connection: tool.connectionId, args })
          return { status: 'pending' }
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

test('Worker login, one shared refresh, Responses stream, tool dispatch and disconnect', async t => {
  let challenge, refreshes = 0, requests = 0, fail = false, denyScope = true
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-06-01',
    durableObjects: { CREDENTIALS: { className: 'RelayCredentials', useSQLite: true } },
    bindings: { EXECUTOR_TOKEN: 'fixture' },
    async outboundService(req) {
      requests++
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
        return Response.json({ id_token: 'id', scope: denyScope ? 'openid' : 'openid chatgpt.tokens.use.direct',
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
      assert.equal(body.tools[0].name, 'create_pack_list')
      const item = { type: 'function_call', name: 'create_pack_list', arguments: '{}' }
      if (body.tools.length > 1) {
        assert.equal(body.parallel_tool_calls, false)
        assert.notEqual(body.tools[1].name, body.tools[2].name)
        item.name = body.tools[2].name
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
    { type: 'delta', text: 'Ready ' }, { type: 'delta', text: '🌲' }, { type: 'pack.create' },
  ])
  assert.equal(refreshes, 1)
  const reply = await (await get('/mcp')).json()
  assert.deepEqual(reply.at(-2), { connection: 'two', args: { text: 'Meet at noon' } })
  assert.match(reply.at(-1).text, /Review note.post in Approvals/)
  assert.equal(await (await get('/read')).json(), 'Things: 1 pending Big Sur task.')
  fail = true
  assert.equal((await (await get('/read')).json()).error, 'Executor read failed')
  const partial = await (await get('/mcp')).json()
  assert.equal(partial.error, 'Incomplete ChatGPT reply')
  assert.deepEqual(partial.events.map(e => e.type), ['delta', 'delta'])
  await get(credential, 'DELETE')
  assert.equal((await get('/chat')).status, 502)
  assert.equal(requests, 9)
})
