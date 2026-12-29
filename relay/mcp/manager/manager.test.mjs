import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import '../../plugins/wasm-loader.mjs'
const { Manager } = await import('./index.ts')

const schema = { type: 'object', required: ['text'], additionalProperties: false,
  properties: { text: { type: 'string', minLength: 1 }, count: { type: 'integer', minimum: 1 } } }
const connect = { type: 'connect', name: 'Notes', target: { type: 'fixture' } }
const http = { type: 'http', url: 'https://mcp.example.test/private', auth: { type: 'oauth' } }
const grant = (connectionId, tool, mode) => ({ type: 'grant', connectionId, botId: 'scout', tool, mode })
const call = (connectionId, tool) => ({ type: 'call', connectionId, botId: 'scout', tool, args: { text: 'original', count: 2 } })
const decide = (requestId, approve = true) => ({ type: 'decide', requestId, approve })

function workspace(fixtures = true) {
  const data = new Map()
  const kv = {
    put: (key, value) => data.set(key, structuredClone(value)), get: key => structuredClone(data.get(key)),
    delete: key => data.delete(key), list: ({ prefix }) => structuredClone([...data].filter(([key]) => key.startsWith(prefix))),
  }
  const tools = ['read', 'send'].map(name => ({ name, inputSchema: schema, description: name, readOnly: name === 'read', private: 'secret' }))
  const transport = { async list() { return tools }, async call(target, tool, args) { return args.text } }
  const restart = () => new Manager({ storage: { kv } }, transport, { fixtures, servers: ['local'], changed() {} })
  let manager = restart()
  return {
    tools, transport, restart() { manager = restart() }, snapshot: () => manager.snapshot(),
    run: (cmd, key) => manager.execute(cmd, ['scout', 'writer'], 'https://relay.test/mcp-callback', key),
  }
}

test('only explicit read grants can auto-run; schema, bot and current catalog are enforced', async () => {
  const { run, snapshot, tools } = workspace()
  await assert.rejects(run({ ...connect, target: http }))
  await run(connect)
  const id = snapshot().connections[0].id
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
  assert.deepEqual(snapshot().connections[0].grants, [])
})

test('approval binds the stored arguments, including across an ambiguous dispatch and restart', async () => {
  const { run, transport, snapshot, restart } = workspace()
  await run(connect)
  const id = snapshot().connections[0].id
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
  assert.doesNotMatch(JSON.stringify(snapshot()), /secret/)
})

test('rejection, revoke and disconnect permanently close pending approvals', async () => {
  const { run, snapshot } = workspace()
  await run(connect)
  const id = snapshot().connections[0].id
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
  assert.equal(snapshot().requests.filter(r => r.status === 'invalidated').length, 2)
})

test('revocation during HTTP setup prevents dispatch even if permission returns', async t => {
  const bundle = await build({ entryPoints: [new URL('../index.ts', import.meta.url).pathname], bundle: true, write: false, format: 'esm' })
  const { transport: create } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
  const { run, transport, snapshot } = workspace(false)
  await run({ ...connect, target: { ...http, auth: { type: 'none' } } })
  const id = snapshot().connections[0].id
  await run(grant(id, 'send', 'ask'))
  transport.call = create({}).call
  const sent = []
  let change
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    const { method, params, id } = JSON.parse(options.body)
    if (method === 'notifications/initialized') {
      await change()
      return new Response(null, { status: 202 })
    }
    if (method === 'tools/call') sent.push(params.name)
    const result = method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} } } : { content: [] }
    return Response.json({ jsonrpc: '2.0', id, result })
  })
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

test('one-use OAuth state, private credentials and serialized rotation survive failed calls', async () => {
  const { run, snapshot, transport, restart } = workspace(false)
  await assert.rejects(run(connect))
  await assert.rejects(run({ ...connect, target: { type: 'stdio', server: 'unknown' } }))
  transport.begin = async () => ({ authorizeUrl: 'https://login.test/', pending: { state: 'one', verifier: 'secret' } })
  transport.complete = async pending => ({ ...http, auth: { type: 'oauth', grant: pending.verifier } })
  await run({ ...connect, target: http })
  restart()
  const callback = { type: 'oauth.callback', url: 'https://relay.test/mcp-callback?state=one' }
  await run(callback)
  await assert.rejects(run(callback))
  const id = snapshot().connections[0].id
  await run(grant(id, 'read', 'auto'))
  const seen = []
  transport.call = async target => {
    seen.push(target.auth.grant)
    await Promise.resolve()
    target.auth.grant += '!'
    throw new Error('secret')
  }
  await Promise.all([run(call(id, 'read')), run(call(id, 'read'))])
  restart()
  assert.equal((await run(call(id, 'read'))).request.status, 'failed')
  assert.deepEqual(seen, ['secret', 'secret!', 'secret!!'])
  assert.doesNotMatch(JSON.stringify(snapshot()), /secret|private|verifier/)
})
