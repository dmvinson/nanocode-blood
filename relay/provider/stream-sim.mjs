// From relay/: bun run build:worker && sh provider/scenarios/build.sh && node provider/stream-sim.mjs [seed] [index]
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { workerModules } from './worker-modules.mjs'
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare'
import { endpoints, frames, models } from './upstream.mjs'

const seed = Number(process.argv[2] ?? 42)
assert.equal(seed, seed >>> 0)
const wasm = await readFile(new URL('./scenarios/dist/scenarios.wasm', import.meta.url))
const { instance: { exports: plan } } = await WebAssembly.instantiate(wasm, {})
const count = plan.scenario_count()
assert.equal(count, 60)
for (let s = 0; s < 240; s++) assert.equal(plan.scenario_check(s), 1)
const modules = await workerModules({
  stdin: { resolveDir: import.meta.dirname, contents: `
    import router, { RelayCredentials as Credentials } from '../runtime/dist/worker.mjs'
    import { invoke } from '../runtime/dist/bridge.mjs'
    import { installStreamSplits } from './upstream.mjs'
    installStreamSplits(${seed})
    export class RelayCredentials extends Credentials { async accessToken() { return 'fake-chatgpt' } }
    export default { async fetch(request, bindings, ctx) {
      if (new URL(request.url).pathname.startsWith('/api/')) return router.fetch(request, bindings, ctx)
      const actions = [], events = []
      const input = await request.json()
      const WORKSPACES = { getByName: () => ({
        async recall(assignment, name, args) {
          actions.push([name, args])
          return { id: 'history', status: 'completed', result: 'retrieved-data' }
        },
        async invoke(assignment, step, connection, name, args) {
          actions.push([name, args])
          return { id: 'post', status: 'pending' }
        },
      }) }
      const env = { ...bindings, WORKSPACES }
      try {
        await invoke({ env, ctx, local: {} }, 'relay_stream', [input, request.signal, events])
        return Response.json({ events, actions })
      } catch (e) { return Response.json({ error: e.message, events, actions }) }
    } }
  ` },
})

let provider, fault, split, calls, failure, reads
const mf = new Miniflare(convertV4MiniflareOptions({
  modules, compatibilityDate: '2026-12-01',
  bindings: { LOCAL_TOKEN: 'stream-sim' },
  durableObjects: { CREDENTIALS: { className: 'RelayCredentials', useSQLite: true } },
  async outboundService(req) {
    try {
      const n = calls++
      assert.equal(req.url, endpoints[provider])
      assert.equal(req.headers.get(provider === 1 ? 'x-api-key' : 'authorization'), ['Bearer fake-zen', 'fake-anthropic', 'Bearer fake-chatgpt'][provider])
      const body = await req.json()
      assert.equal(body.model, models[provider].split(':').at(-1))
      if (provider === 2) {
        assert.equal(body.tools[0].type, 'namespace')
        assert.equal(body.tools[0].name, 'relay')
        assert.equal(body.tools[0].tools[0].strict, false)
      }
      const messages = JSON.stringify(body.messages ?? body.input)
      assert.match(messages, /Relay history: handle-7/)
      assert.doesNotMatch(body.instructions ?? body.system ?? body.messages[0].content, /handle-7/)
      if (n >= 1) assert.match(messages, /retrieved-data/)
      if (n === reads + 1 && !fault) assert.match(messages, /approved-result/)
      assert.ok(n <= reads + 1)
      if (fault === 1 || fault === 2) return new Response('private-upstream', { status: fault === 1 ? 401 : 429 })
      const search = n < reads || fault === 4
      const events = frames(provider, `id-${n}`, search ? 'history_search' : n === reads ? 'mcp_1' : null,
        JSON.stringify(search ? { query: `🌲${fault === 4 ? 0 : n}` } : { q: '🌲' }), 'Done 🌲')
      if (fault === 3) events.pop()
      return new Response(events.map(e => `data: ${JSON.stringify(e)}\r\n\r\n`).join(''),
        { headers: { 'content-type': 'text/event-stream', 'x-sim-split': String(split) } })
    } catch (error) { failure = error; return new Response(null, { status: 500 }) }
  },
}))
const send = async (path, data) => {
  const res = await mf.dispatchFetch('http://localhost/' + path, {
    headers: { authorization: 'Bearer stream-sim', 'content-type': 'application/json' },
    method: data ? 'POST' : 'GET', body: JSON.stringify(data),
  })
  if (failure) throw failure
  assert.equal(res.status, 200)
  return res.json()
}
const input = { bot: 'Scout', prompt: 'Find and post', memories: [], history: [{ role: 'assistant', bot: 'Relay history', text: 'handle-7' }],
  tools: ['history_search', 'post'].map((name, i) => ({ name, connectionId: i ? 'notes' : 'relay:history', connection: 'Relay',
    description: name, inputSchema: { type: 'object' }, readOnly: !i })) }
const start = Number(process.argv[3] ?? 0)
assert.ok(Number.isInteger(start) && start >= 0 && start < count)
let index = start
try {
  for (; index < (process.argv[3] ? start + 1 : count); index++) {
    provider = plan.scenario_provider(seed, index)
    fault = plan.scenario_fault(seed, index)
    split = plan.scenario_split(seed, index)
    reads = !fault && split === 0 ? 12 : 1
    calls = 0
    const account = ['zen', 'anthropic'][provider]
    if (account) await send('api/credential/' + account, { key: 'fake-' + account })
    const reply = await send('stream', { ...input, model: models[provider] })
    const actions = Array.from({ length: reads }, (_, n) => ['history_search', { query: `🌲${n}` }])
    actions.push(['post', { q: '🌲' }])
    assert.deepEqual(reply.actions, actions.slice(0, fault === 0 ? reads + 1 : fault === 4 ? 1 : 0))
    assert.doesNotMatch(JSON.stringify(reply), /fake-|private-upstream/)
    if (fault) {
      assert.ok(reply.error)
      assert.equal(calls, fault === 4 ? 2 : 1)
      if (fault === 4) assert.equal(reply.error, 'Duplicate tool call')
      if (account) assert.equal((await send('api/credential'))[account], fault !== 1)
    } else {
      const approval = reply.events.at(-1)
      assert.equal(approval.type, 'approval')
      const resumed = await send('stream', { ...input, model: models[(provider + 1) % 3], continuation: approval.continuation, toolResult: 'approved-result' })
      assert.deepEqual(resumed, { actions: [], events: [{ type: 'delta', text: 'Done 🌲' }] })
      assert.equal(calls, reads + 2)
    }
  }
  console.log(`stream-sim seed=${seed} passed ${index - start} scenarios`)
} catch (error) {
  console.error(`Replay: node provider/stream-sim.mjs ${seed} ${index} (provider=${provider} fault=${fault} split=${split})`)
  throw error
} finally { await mf.dispose() }
