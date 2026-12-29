// From relay/: sh provider/scenarios/build.sh && node provider/stream-sim.mjs [seed] [index]
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare'

const seed = Number(process.argv[2] ?? 42)
assert.equal(seed, seed >>> 0)
const wasm = await readFile(new URL('./scenarios/dist/scenarios.wasm', import.meta.url))
const { instance: { exports: plan } } = await WebAssembly.instantiate(wasm, {})
const count = plan.scenario_count()
assert.equal(count, 60)
for (let s = 0; s < 240; s++) assert.equal(plan.scenario_check(s), 1)
const models = ['zen:glm-5.3', 'anthropic:claude-sonnet-5-5', 'gpt-6.3-astra']
const endpoints = ['https://opencode.ai/inference/openai/v1/chat/completions', 'https://api.anthropic.com/v1/messages', 'https://api.openai.com/v1/responses']
const bundle = await build({
  bundle: true, write: false, format: 'esm', external: ['cloudflare:workers'],
  stdin: { resolveDir: import.meta.dirname, contents: `
    import { providerFor, credentialRequest, RelayCredentials as Credentials } from './index.ts'
    export class RelayCredentials extends Credentials { async accessToken() { return 'fake-chatgpt' } }
    export default { async fetch(request, env) {
      if (new URL(request.url).pathname.startsWith('/api/')) return credentialRequest(request, env)
      const actions = [], events = []
      const input = await request.json()
      async function invoke(tool, args) {
        actions.push([tool.name, args])
        return tool.readOnly ? { id: 'history', status: 'completed', result: 'retrieved-data' } : { id: 'post', status: 'pending' }
      }
      try {
        for await (const event of providerFor(env).stream(input, env, request.signal, invoke)) events.push(event)
        return Response.json({ events, actions })
      } catch (e) { return Response.json({ error: e.message, events, actions }) }
    } }
  ` },
})

function frames(provider, id, name, args) {
  const text = 'Done 🌲'
  if (provider === 0) {
    const choice = (delta, finish_reason) => ({ choices: [{ delta, finish_reason }] })
    return name ? [choice({ tool_calls: [{ index: 0, id, function: { name, arguments: args.slice(0, 4) } }] }),
      choice({ tool_calls: [{ index: 0, function: { arguments: args.slice(4) } }] }), choice({}, 'tool_calls')]
      : [choice({ content: text }), choice({}, 'stop')]
  }
  if (provider === 1) return [
    { type: 'message_start' },
    { type: 'content_block_start', index: 0, content_block: name ? { type: 'tool_use', id, name, input: {} } : { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: name ? { type: 'input_json_delta', partial_json: args } : { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: name ? 'tool_use' : 'end_turn' } },
    { type: 'message_stop' },
  ]
  return [name ? { type: 'response.function_call_arguments.delta', delta: args } : { type: 'response.output_text.delta', delta: text },
    { type: 'response.completed', response: { output: name ? [{ type: 'function_call', namespace: 'relay', call_id: id, name, arguments: args }] : [] } }]
}

let provider, fault, split, calls, failure, reads
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-12-01',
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
        assert.equal(body.tools[0].tools[1].strict, false)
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
        JSON.stringify(search ? { query: `🌲${fault === 4 ? 0 : n}` } : { q: '🌲' }))
      if (fault === 3) events.pop()
      const bytes = Buffer.from(events.map(e => `data: ${JSON.stringify(e)}\r\n\r\n`).join(''))
      return new Response(new ReadableStream({ start(controller) {
        for (let i = 0; i < bytes.length;) {
          const size = [bytes.length, 1, 1 + ((seed + i) % 17), bytes[i] === 13 ? 1 : Math.max(1, bytes.indexOf(13, i) - i)][split]
          controller.enqueue(bytes.subarray(i, i + size))
          i += size
        }
        controller.close()
      } }), { headers: { 'content-type': 'text/event-stream' } })
    } catch (error) { failure = error; return new Response(null, { status: 500 }) }
  },
}))
const send = async (path, data) => {
  const res = await mf.dispatchFetch('https://relay.test/' + path, data && { method: 'POST', body: JSON.stringify(data) })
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
