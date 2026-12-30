// Run after bun run build. No network or wall clock.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { load } from '../client/web/view.mjs'
import { context, simulation } from './simulation.mjs'
import { clock } from './clock.mjs'

const { default: kernel } = await import('./dist/kernel.wasm')
const view = await load(await readFile(new URL('../client/dist/view.wasm', import.meta.url)))

// Exhaust the reachable summary domain of the compiled Blood policy. The
// oldest ambient index ranges from count-1 (packed front) to size-1.
const inert = Object.fromEntries(WebAssembly.Module.imports(kernel).map(({ name }) =>
  [name, () => assert.fail(`unexpected host call: ${name}`)]))
const { relay_evict: evict } = new WebAssembly.Instance(kernel, { env: inert }).exports
let checked = 0
for (let n = 0; n <= 128; n++) for (let count = 0; count <= Math.min(8, n); count++) {
  for (let last = count - 1; last < (count ? n : 0); last++) for (const turn of [0, 1]) {
    const index = evict(n, count, last, turn)
    if (turn) assert.equal(index, n === 128 ? 127 : -1)
    else if (count === 8 || n === 128) assert.equal(index, count ? last : -2)
    else assert.equal(index, -1)
    assert.ok(index >= -2 && index < n && n + Number(index === -1) <= 128)
    checked++
  }
}
console.log(`Bounded eviction check passed: ${checked} tuples assuming ≤128 entries, ≤8 ambient, newest first`)

async function replay(seed, approve) {
  let rng = seed, serial = 0, writes = 0, maxBytes = 0
  const pick = n => ((rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0) >>> 8) % n
  const { now, advance, timeout } = clock(1_800_000_000_000)
  const { worker, Workspace, Run } = simulation({
    fetch, now, timeout, uuid: () => `00000000-0000-4000-8000-${(++serial).toString(16).padStart(12, '0')}`,
  })
  const pending = []
  function host() {
    const ctx = context()
    ctx.waitUntil = p => pending.push(p)
    const put = ctx.storage.kv.put
    ctx.storage.kv.put = (key, value) => {
      if (key === 'diagnostics:v1') {
        writes++
        maxBytes = Math.max(maxBytes, JSON.stringify(value).length)
      }
      put(key, value)
    }
    return ctx
  }
  const secret = `CANARY-${seed}-https://private.invalid/?access_token=hidden`
  const ctx = host(), runs = new Map()
  const delay = 1 + pick(500), chunks = 2 + pick(50)
  let calls = 0, drop = true
  const env = { LOCAL_TOKEN: secret, RELAY_FIXTURES: '1',
    CREDENTIALS: { getByName: () => ({ accessToken: () => 'simulation' }) },
    WORKSPACES: { getByName: () => workspace }, RUNS: { getByName(id) {
      if (!runs.has(id)) runs.set(id, new Run(host(), { ...env, RELAY_FIXTURES: '0' }))
      if (drop) { drop = false; return { enqueue: async () => { throw Error(secret) } } }
      return runs.get(id)
    } },
  }
  // Keep the account adapter and Run timing real. Advance the clock only as
  // the consumer pulls each SSE frame, including the final completion.
  async function fetch(url, init) {
    assert.equal(url, 'https://api.openai.com/v1/responses')
    const body = JSON.parse(init.body)
    calls++
    advance(delay)
    // A transport exception that happens to match our UI copy is not a 401.
    if (calls === 1) throw Error('Connect ChatGPT to continue')
    const output = []
    if (calls === 2) {
      const tool = body.tools[0].tools.find(t => t.description.includes(' / post_note:'))
      output.push({ type: 'function_call', name: tool.name, call_id: secret, arguments: JSON.stringify({ text: secret }) })
    } else {
      assert.equal(body.input.at(-1).type, 'function_call_output')
      assert.equal(body.input.at(-1).call_id, secret)
    }
    let sent = 0
    return new Response(new ReadableStream({
      pull(controller) {
        if (sent) advance(211)
        const done = output.length || sent === chunks
        const frame = done ? { type: 'response.completed', response: { output } }
          : { type: 'response.output_text.delta', delta: 'X' }
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`))
        if (done) controller.close()
        sent++
      },
    }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
  }
  let workspace = new Workspace(ctx, env)
  const request = (path, body, headers = {}) => worker.fetch(new Request('http://localhost/api/' + path, {
    method: body ? 'POST' : 'GET', body: JSON.stringify(body), headers: {
      'content-type': 'application/json', authorization: `Bearer ${secret}`, 'X-Relay-Auth-Ms': '9999', ...headers,
    },
  }), env)
  async function read(path, body) {
    const res = await request(path, body)
    assert.equal(res.status, 200)
    if (path === 'diagnostics') assert.match(res.headers.get('cache-control'), /no-store/)
    return res.json()
  }
  assert.equal((await request('diagnostics', undefined, { authorization: 'wrong' })).status, 401)
  assert.equal((await request('diagnostics', undefined, { origin: 'https://other.invalid' })).status, 403)
  assert.equal((await request('diagnostics', {})).status, 404)
  await read('mcp', { type: 'connect', name: 'Sample', target: { type: 'fixture' } })
  const connectionId = (await read('state')).mcp.connections[0].id
  await read('mcp', { type: 'grant', connectionId, botId: 'scout', tool: 'post_note', mode: 'ask' })
  const send = { type: 'message.send', threadId: 'scout', botId: 'scout', text: secret, clientId: secret }
  const runId = (await read('command', send)).runs.at(-1).id
  await read('command', send)
  const deliver = async () => {
    advance(1 + pick(25))
    await workspace.alarm()
    await [...runs.values()].at(-1).alarm()
  }
  await workspace.alarm() // failed dispatch
  advance(5000)
  await deliver()
  const failed = (await read('state')).runs.at(-1)
  assert.equal(failed.status, 'failed')
  assert.notEqual(failed.code, 'connect')
  await read('command', { type: 'run.retry', runId, clientId: 'retry-' + secret })
  await read('command', send) // late duplicate must not be assigned to the retry
  await deliver()
  const waiting = (await read('state')).runs.at(-1)
  assert.equal(waiting.status, 'waiting')
  await read('mcp', { type: 'decide', requestId: waiting.requestId, approve })
  const finish = workspace.finish.bind(workspace)
  workspace.progress = async () => { throw Error(secret) }
  workspace.finish = async () => { throw Error('offline') }
  await assert.rejects(deliver(), /offline/)
  workspace.finish = finish
  advance(15000)
  await [...runs.values()].at(-1).alarm()
  await Promise.all(pending)
  assert.equal(calls, 3)
  const state = await read('state')
  assert.equal(state.runs.at(-1).status, 'completed')
  assert.ok(JSON.stringify(view({ state, thread: 'scout', page: 'chat' }).rows).includes('X'.repeat(chunks)))
  assert.ok(!('diagnostics' in state))
  const { events } = await read('diagnostics')
  assert.ok(!JSON.stringify(events).includes('CANARY') && !JSON.stringify(events).includes('post_note'))
  const trace = events.filter(e => e.run)
  assert.ok(trace.every(e => e.run === runId))
  assert.equal(new Set(trace.map(e => e.attempt).filter(Boolean)).size, 3)
  assert.ok(trace.filter(e => e.outcome === 'replay').every(e => !e.attempt))
  const has = (stage, outcome) => trace.some(e => e.stage === stage && e.outcome === outcome)
  assert.ok(has('provider', 'failed') && !has('provider', 'connect'))
  assert.ok(has('dispatch', 'uncertain') && has('dispatch', 'ok') && has('send', 'replay') && has('retry', 'queued'))
  assert.ok(trace.some(e => e.stage === 'claim' && e.ms > 5000))
  assert.ok(has('tool', 'pending') && has('approval', approve ? 'completed' : 'rejected') && has('resume', 'queued'))
  assert.ok(has('progress', 'uncertain') && has('publish', 'recovered') && has('notification', 'skipped'))
  assert.equal(trace.find(e => e.stage === 'auth').ms, 0)
  assert.equal(trace.find(e => e.stage === 'firstDelta').ms, delay)
  assert.equal(trace.find(e => e.stage === 'provider').ms, delay + 211 * chunks)
  assert.equal(writes, 6) // claim and publication only, independent of stream length
  workspace = new Workspace(ctx, env)
  assert.ok((await read('diagnostics')).events.some(e => e.stage === 'publish' && e.outcome === 'completed'))
  for (let i = 0; i < 36; i++) {
    advance(1)
    const id = (await read('command', { ...send, clientId: `more-${i}` })).runs.at(-1).id
    await read('command', { type: 'run.cancel', runId: id })
  }
  const full = (await read('diagnostics')).events
  assert.ok(maxBytes < 32768)
  assert.equal(full.length, 128)
  assert.ok(!full.some(e => e.run === runId))
  for (let i = 0; i < 12; i++) await read('state')
  assert.deepEqual((await read('diagnostics')).events, full)
  advance(86_400_000)
  assert.deepEqual((await read('diagnostics')).events, [])
  return { events, full, state: await read('state') }
}

const seed = Number(process.argv[2] ?? 42)
assert.ok(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff)
for (const approve of [false, true]) {
  const [first, second] = await Promise.all([replay(seed, approve), replay(seed, approve)])
  assert.deepEqual(first, second)
  console.log(`Diagnostics seed ${seed}, approve=${approve}: identical traces on replay`)
}
