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
const covered = new Set()
const modules = await workerModules({
  define: { 'Date.now': 'virtualNow' },
  banner: { js: 'function virtualNow() { return 2200000000000 }' },
  stdin: { resolveDir: import.meta.dirname, contents: `
    import router, { RelayCredentials as Credentials } from '../runtime/dist/worker.mjs'
    export { ScheduledRun } from './run-worker.mjs'
    import { installStreamSplits } from './upstream.mjs'
    installStreamSplits(${seed})
    export class RelayCredentials extends Credentials { async accessToken() { return 'fake-chatgpt' } }
    export default { async fetch(request, bindings, ctx) {
      if (new URL(request.url).pathname.startsWith('/api/')) return router.fetch(request, bindings, ctx)
      const input = await request.json()
      return Response.json(await bindings.RUNS.getByName(input.id).play(input))
    } }
  ` },
})

let provider, fault, split, calls, failure, reads, retry
const mf = new Miniflare(convertV4MiniflareOptions({
  modules, compatibilityDate: '2026-12-01',
  bindings: { LOCAL_TOKEN: 'stream-sim' },
  durableObjects: { CREDENTIALS: { className: 'RelayCredentials', useSQLite: true }, RUNS: { className: 'ScheduledRun', useSQLite: true } },
  async outboundService(req) {
    try {
      const n = calls++
      assert.equal(req.url, endpoints[provider])
      assert.equal(req.headers.get(provider === 1 ? 'x-api-key' : 'authorization'), ['Bearer fake-zen', 'fake-anthropic', 'Bearer fake-chatgpt'][provider])
      const body = await req.json()
      assert.equal(body.model, models[provider].split(':').at(-1))
      if (provider === 2) {
        assert.equal(body.store, false)
        assert.equal(body.parallel_tool_calls, false)
        assert.equal(body.tools[0].type, 'namespace')
        assert.equal(body.tools[0].name, 'relay')
        assert.equal(body.tools[0].tools[0].strict, false)
      }
      const messages = JSON.stringify(body.messages ?? body.input)
      assert.match(messages, /Relay history: handle-7/)
      assert.doesNotMatch(body.instructions ?? body.system ?? body.messages[0].content, /handle-7/)
      if (retry) {
        assert.equal(n, 0)
        return new Response(frames(provider, '', null, '', 'Recovered 🌲').map(e => `data: ${JSON.stringify(e)}\r\n\r\n`).join(''),
          { headers: { 'content-type': 'text/event-stream', 'x-sim-split': String(split) } })
      }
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
    reads = !fault && split === 0 ? 12 : !fault && split === 3 ? 13 : 1
    const limit = reads === 13
    async function play(pass) {
      retry = false
      calls = 0
      const account = ['zen', 'anthropic'][provider]
      if (account) await send('api/credential/' + account, { key: 'fake-' + account })
      const id = `${index}-${pass}`
      const reply = await send('stream', { ...input, id, model: models[provider] })
      const actions = Array.from({ length: Math.min(12, reads) }, (_, n) => ['history_search', { query: `🌲${n}` }])
      actions.push(['notes', 'post', { q: '🌲' }])
      assert.deepEqual(reply.actions, actions.slice(0, limit ? 12 : fault === 0 ? reads + 1 : fault === 4 ? 1 : 0))
      assert.doesNotMatch(JSON.stringify(reply), /fake-|private-upstream/)
      assert.equal(reply.publications.length, 1)
      const [output] = reply.publications
      if (fault || limit) {
        assert.equal(output.failed, true)
        assert.equal(output.text, fault === 1 ? `Connect ${['OpenCode Zen', 'Claude', 'ChatGPT'][provider]} to continue`
          : 'Could not finish the reply. Check provider sign-in and try again.')
        assert.equal(calls, limit ? 13 : fault === 4 ? 2 : 1)
        if (account) assert.equal((await send('api/credential'))[account], fault !== 1)
        if (account && fault === 1) await send('api/credential/' + account, { key: 'fake-' + account })
        retry = true
        calls = 0
        const recovered = await send('stream', { ...input, id: id + '-retry', model: models[provider] })
        assert.deepEqual(recovered.actions, [])
        assert.deepEqual(recovered.publications, [{ text: 'Recovered 🌲', failed: false, pack: false }])
        assert.equal(calls, 1)
      } else {
        const { approval } = output
        assert.equal(approval.requestId, 'write')
        const resumed = await send('stream', { ...input, id: id + '-resume', tools: [...input.tools].reverse(), model: models[(provider + 1) % 3], continuation: approval.continuation, toolResult: 'approved-result' })
        assert.deepEqual(resumed.actions, [])
        assert.deepEqual(resumed.publications, [{ text: 'Done 🌲', failed: false, pack: false }])
        assert.equal(calls, reads + 2)
      }
      return reply
    }
    assert.deepEqual(await play(0), await play(1))
    assert.ok(provider < 3 && fault < 5 && split < 4)
    covered.add(`${provider}:${fault}:${split}`)
  }
  if (process.argv[3] === undefined) assert.equal(covered.size, 60)
  console.log(`stream-sim seed=${seed} passed ${index - start} scenarios`)
} catch (error) {
  console.error(`Replay: node provider/stream-sim.mjs ${seed} ${index} (provider=${provider} fault=${fault} split=${split})`)
  throw error
} finally { await mf.dispose() }
