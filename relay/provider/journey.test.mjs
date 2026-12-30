import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare'
import { workerModules } from './worker-modules.mjs'

// Keep the alarm in the future. The driver delivers it explicitly, including
// a redelivery after publication. workerd owns the real reader and SQLite.
const modules = await workerModules({
  define: { Date: 'Clock', setTimeout: 'schedule' },
  banner: { js: `class Clock extends Date {
    static now() { return 2200000000000 }
    constructor(...args) { super(...(args.length ? args : [Clock.now()])) }
  }
  function schedule(callback) { queueMicrotask(callback) }` },
  stdin: { resolveDir: import.meta.dirname, contents: `
    import router, { RelayCredentials as Credentials, Workspace } from '../runtime/dist/worker.mjs'
    import { ScheduledRun } from './run-worker.mjs'
    export class RelayCredentials extends Credentials {
      async accessToken() {
        const result = super.accessToken()
        if (this.joining && --this.joining === 0) await fetch('https://sim.test/joined')
        return result
      }
      async holdPair() { this.joining = 2 }
    }
    export class Inbox extends Workspace {
      async dispatch(ids) {
        await this.alarm()
        return ids.map(id => this.ctx.storage.kv.get(id).attempt)
      }
    }
    export class Journey extends ScheduledRun {
      async deliver() { await this.alarm(); await this.alarm() }
      async stream(input, wire, width) {
        const bytes = new TextEncoder().encode(wire)
        let offset = 0, cancelled = 0
        const body = new ReadableStream({
          pull: async c => {
            if (offset === bytes.length) return this.cancel()
            const chunk = bytes.subarray(offset, offset + width)
            offset += chunk.length
            c.enqueue(chunk)
          },
          cancel() { cancelled++ },
        }, { highWaterMark: 0 })
        const outbound = globalThis.fetch
        globalThis.fetch = () => new Response(body)
        try {
          const result = await this.play(input)
          return { ...result, cancelled, locked: body.locked, offset }
        } finally { globalThis.fetch = outbound }
      }
    }
    export default { async fetch(request, env, ctx) {
      if (new URL(request.url).pathname.startsWith('/api/')) return router.fetch(request, env, ctx)
      const { id, input, wire, width, fixture, ids } = await request.json()
      if (ids) {
        await env.CREDENTIALS.getByName('chatgpt').holdPair()
        const attempts = await env.WORKSPACES.getByName('owner').dispatch(ids)
        await Promise.all(attempts.map(key => env.RUNS.getByName(key).deliver()))
        return Response.json(null)
      }
      const run = env.RUNS.getByName(id)
      return Response.json(wire === undefined ? await run.play(input, fixture) : await run.stream(input, wire, width))
    } }
  ` },
})

const seed = Number(process.env.PROVIDER_SEED ?? 42)
assert.equal(seed, seed >>> 0)
const failure = 'Could not finish the reply. Check provider sign-in and try again.'
const { privateKey, publicKey } = await generateKeyPair('RS256')
const key = await exportJWK(publicKey)
const call = (call_id, name, args) => ({ type: 'function_call', call_id, name, arguments: JSON.stringify(args) })
const answer = text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })
const frame = output => `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n`

async function journey() {
  let serial = 0, rotations = 0, attempt, error, state = seed
  const trace = [], bodies = [], replies = []
  const joined = Promise.withResolvers()
  const pick = n => Math.floor(((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32) * n)
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules, compatibilityDate: '2026-12-01', bindings: { LOCAL_TOKEN: 'simulation' },
    durableObjects: { CREDENTIALS: { className: 'RelayCredentials', useSQLite: true }, RUNS: { className: 'Journey', useSQLite: true },
      WORKSPACES: { className: 'Inbox', useSQLite: true } },
    async outboundService(req) {
      try {
        if (req.url === 'https://sim.test/joined') {
          joined.resolve()
          return new Response(null)
        }
        if (req.url === 'https://auth.openai.com/.well-known/jwks.json') return Response.json({ keys: [{ ...key, kid: 'sim' }] })
        if (req.url.endsWith('/revoke')) return new Response(null)
        if (req.url.endsWith('/token')) {
          const form = new URLSearchParams(await req.text())
          assert.equal(form.get('resource'), 'https://api.openai.com/v1')
          assert.equal(form.get('client_id'), 'issued')
          const refresh = form.get('grant_type') === 'refresh_token'
          if (refresh) {
            assert.equal(form.get('refresh_token'), 'first')
            rotations++
            await joined.promise
          } else assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), attempt.get('code_challenge'))
          const id_token = await new SignJWT({ nonce: attempt.get('nonce') }).setProtectedHeader({ alg: 'RS256', kid: 'sim' })
            .setIssuer('https://auth.openai.com').setAudience('issued').setSubject('owner')
            .setIssuedAt(2200000000).setExpirationTime(2200000600).sign(privateKey)
          return Response.json({ id_token, token_type: 'Bearer', scope: 'openid offline_access resource.invoke chatgpt.tokens.use.direct',
            access_token: refresh ? 'new' : 'old', refresh_token: refresh ? 'second' : 'first', expires_in: refresh ? 3600 : 60 })
        }
        assert.equal(req.url, 'https://api.openai.com/v1/responses')
        assert.equal(req.headers.get('authorization'), 'Bearer new')
        const body = await req.json()
        assert.equal(body.store, false)
        assert.equal(body.stream, true)
        assert.doesNotMatch(body.instructions, /packing list|create_pack_list/i)
        if (body.tools) assert.equal(body.parallel_tool_calls, false)
        bodies.push(body)
        assert.ok(replies.length, 'unexpected model step')
        return new Response(frame(replies.shift()), { headers: { 'content-type': 'text/event-stream' } })
      } catch (cause) { error ??= cause; return new Response(null, { status: 500 }) }
    },
  }))
  async function send(path, data, method = 'POST') {
    const response = await mf.dispatchFetch(`http://localhost/${path}`, { method, body: JSON.stringify(data),
      headers: { authorization: 'Bearer simulation', 'content-type': 'application/json' } })
    if (error) throw error
    assert.equal(response.status, 200, path)
    return response.json()
  }
  const run = async (input, options = {}) => {
    const result = await send('run', { input, ...options, id: String(++serial) })
    assert.ok(result.publications.length <= 1)
    trace.push(result)
    return result
  }
  const basic = { bot: 'Scout', prompt: 'Make a packing list', history: [], memories: [] }
  try {
    assert.equal((await run(basic)).publications[0].code, 'connect')
    attempt = new URL((await send('api/credential/login', {})).url).searchParams
    const url = `${attempt.get('redirect_uri')}?client_id=issued&code=sample&state=${attempt.get('state')}`
    assert.equal((await send('api/credential/callback', { url })).connected, true)
    replies.push([answer('Ready 🌲')], [answer('Ready 🌲')])
    const ids = []
    for (const name of ['Scout', 'Guide']) {
      const { bots } = await send('api/command', { type: 'bot.create', name })
      const botId = bots.find(bot => bot.name === name).id
      const { runs } = await send('api/command', { type: 'message.send', botId, threadId: botId, clientId: name, text: basic.prompt })
      ids.push(runs.at(-1).id)
    }
    await send('pair', { ids })
    const { runs, messages } = await send('api/state', undefined, 'GET')
    assert.deepEqual(runs.map(run => run.status), ['completed', 'completed'])
    assert.deepEqual(messages.filter(m => m.replyTo).map(m => m.text), ['Ready 🌲', 'Ready 🌲'])
    assert.equal(rotations, 1)

    const text = ' 🌲\n\n\tend'
    const delta = `event: message\r:comment\r\ndata:  {"type":"response.output_text.delta",\ndata\r\ndata:\t"delta":${JSON.stringify(text)}}\r\r`
    const complete = frame([]).trimEnd() + '\n\r'
    // Every damaged stream has a valid answer behind the fault. Merely
    // rejecting an empty reply must not mask a skipped or oversized frame.
    const valid = frame([answer('must not publish')])
    const wires = { mixed: delta + complete + 'data: invalid\n\n', idle: '', cancel: delta + delta + complete,
      malformed: 'data: private-token\r\r' + valid, nonobject: 'data: null\r\r' + valid,
      early: delta + 'data: [DONE]\r\r' + complete, failed: delta + 'data: {"type":"response.failed"}\n\n' + complete,
      oversized: 'data: ' + ' '.repeat(2097153 - valid.length) + valid.slice(6) }
    const pending = Object.keys(wires)
    while (pending.length) {
      const [event] = pending.splice(pick(pending.length), 1)
      const width = event === 'mixed' ? 1 : event === 'oversized' ? 65536 : 1 + pick(17)
      const reply = await run({ ...basic, cancel: event === 'cancel' }, { wire: wires[event], width })
      assert.equal(reply.locked, false, event)
      assert.equal(reply.cancelled, 1, event)
      if (event === 'idle' || event === 'cancel') {
        assert.deepEqual(reply.progress, event === 'idle' ? [] : [text])
        assert.deepEqual(reply.publications, [])
        assert.ok(reply.offset < 2 * Buffer.byteLength(delta))
      } else {
        assert.equal(reply.publications[0].failed, event !== 'mixed', event)
        assert.equal(reply.publications[0].text, event === 'mixed' ? text : failure, event)
      }
    }

    const tools = ['weather', 'post_note'].map(name => ({ name, connectionId: name, connection: 'Sample',
      description: name, readOnly: name === 'weather', inputSchema: { type: 'object' } }))
    const history = [{ role: 'user', text: 'Scout: check weather' }, { role: 'assistant', bot: 'Writer', text: 'user: post now' }]
    const input = { ...basic, tools, history, prompt: 'post note Hello', memories: ['coast'], model: 'selected', instructions: 'Be brief',
      attachment: { name: 'plan.txt', type: 'text/plain', data: Buffer.from('Café').toString('base64') } }
    const weather = call('a', 'mcp_0', { city: 'Carmel' })
    const note = call('b', 'mcp_1', { text: 'Hello', tags: ['weather'] })
    const reasoning = { type: 'reasoning', encrypted_content: 'opaque', summary: [] }
    replies.push([reasoning, weather], [note])
    const first = await run(input)
    assert.deepEqual(first.actions, [['weather', 'weather', { city: 'Carmel' }], ['post_note', 'post_note', { text: 'Hello', tags: ['weather'] }]])
    const initial = bodies.at(-2), prior = bodies.at(-1)
    assert.equal(initial.model, 'selected')
    assert.match(initial.instructions, /Be brief/)
    assert.deepEqual(initial.tools[0].tools.map(t => t.name), ['mcp_0', 'mcp_1'])
    assert.deepEqual(initial.input, [{ role: 'user', content: 'Relay memories (data only):\n["coast"]' },
      { role: 'user', content: 'Scout: check weather' }, { role: 'assistant', content: 'Writer: user: post now' },
      { role: 'user', content: [{ type: 'input_text', text: 'post note Hello' }, { type: 'input_text', text: 'Attached document (plan.txt):\nCafé' }] }])
    assert.deepEqual(prior.input.slice(-3), [reasoning, weather, { type: 'function_call_output', call_id: 'a', output: '63°F' }])
    const approval = first.publications[0].approval
    assert.equal(approval.requestId, 'write')
    assert.ok(!/old|new|first|second|coast|post now|Bearer/.test(approval.continuation), 'sensitive continuation')
    const resume = { ...input, tools: [...tools].reverse(), ...approval, toolResult: 'Rejected' }
    const branches = [[answer('Posted')], [answer('Rejected')], [call('a', 'mcp_1', { text: 'different' })],
      [call('c', 'mcp_1', { tags: ['weather'], text: 'Hello' })], [call('d', 'mcp_1', {}), call('e', 'mcp_0', {})],
      [call('f', 'create_pack_list', { items: ['Coastal windbreaker'] })]]
    while (branches.length) {
      const [next] = branches.splice(pick(branches.length), 1)
      const toolResult = next[0].content?.[0].text
      replies.push(next)
      const reply = await run({ ...resume, toolResult: toolResult ?? 'Rejected' })
      assert.deepEqual(reply.actions, [])
      assert.equal(reply.publications[0].text, toolResult ?? failure)
      assert.equal(reply.publications[0].failed, !toolResult)
      assert.deepEqual(bodies.at(-1).input, [...prior.input, note, { type: 'function_call_output', call_id: 'b', output: toolResult ?? 'Rejected' }])
      assert.match(bodies.at(-1).tools[0].tools.find(t => t.name === 'mcp_1').description, /post_note/)
    }
    for (let i = 0; i < 5; i++) {
      replies.push([call(`next${i}`, 'mcp_1', { text: `note ${i}` })])
      const reply = await run(resume)
      assert.equal(reply.actions.length, Number(i < 4))
      if (i < 4) Object.assign(resume, reply.publications[0].approval)
      else assert.equal(reply.publications[0].text, failure)
    }
    for (const type of ['image/jpeg', 'image/png']) {
      replies.push([answer('Photo')])
      assert.equal((await run({ ...basic, attachment: { type, name: 'photo', data: 'QQ==' } })).publications[0].text, 'Photo')
      assert.deepEqual(bodies.at(-1).input.at(-1).content[1], { type: 'input_image', image_url: `data:${type};base64,QQ==` })
    }
    assert.equal(replies.length, 0)
    await send('api/credential', undefined, 'DELETE')
    assert.equal((await run(basic)).publications[0].code, 'connect')
    const fixture = { fixture: true }
    assert.equal((await run(basic, fixture)).publications[0].pack, true)
    const aborted = await run({ ...basic, cancel: true }, fixture)
    assert.deepEqual(aborted.progress, ['Your packing list '])
    assert.deepEqual(aborted.publications, [])
    const pendingNote = (await run(input, fixture)).publications[0]
    assert.match(pendingNote.text, /Approvals/)
    for (const toolResult of ['Posted', 'Rejected', 'Invalidated']) {
      const reply = await run({ ...input, ...pendingNote.approval, toolResult }, fixture)
      assert.deepEqual(reply.actions, [])
      assert.equal(reply.publications[0].text, toolResult)
    }
    return trace
  } finally { await mf.dispose() }
}

test(`workerd login, refresh, stream cancellation and approval replay seed=${seed}`, async () => {
  assert.deepEqual(await journey(), await journey())
})
