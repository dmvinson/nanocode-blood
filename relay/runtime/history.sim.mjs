import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { context, simulation } from './simulation.mjs'
import { clock } from './clock.mjs'

// Standalone process: control the clock, IDs and alarm order. Keep the actual
// Workspace, Run, Blood kernel and plugins on both sides of a cold restart.
const seed = Number(process.argv[2] ?? process.env.SEED ?? 42)
assert.ok(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff)
console.log(`Replay: bun runtime/history.sim.mjs ${seed}`)
let rng = seed
const draw = () => rng = (Math.imul(1664525, rng) + 1013904223) >>> 0
let serial = 0
const { now, advance, timeout } = clock(Date.UTC(2026, 11, 1))
const { Workspace, Run } = simulation({
  now, timeout, fetch: respond, uuid: () => `00000000-0000-4000-8000-${(++serial).toString(16).padStart(12, '0')}`,
})
const { default: kernel } = await import('./dist/kernel.wasm')

// Bounded exhaustive check of every reachable cover up to 1M old turns.
// For each head width the suffix must remain coverable, and every zoom
// must strictly decrease the range and fit in four aligned children.
const inert = Object.fromEntries(WebAssembly.Module.imports(kernel).map(({ name }) =>
  [name, () => assert.fail(`unexpected host call: ${name}`)]))
const plan = new WebAssembly.Instance(kernel, { env: inert }).exports
for (let count = 1; count <= 1_000_000; count++) {
  let end = 0, slots = 8
  while (end < count) {
    const width = plan.relay_span(count - end, slots)
    assert.ok(slots > 0 && width > 0 && end % width === 0 && Number.isInteger(Math.log2(width) / 2))
    assert.ok(count - end <= slots-- * width)
    end += Math.min(width, count - end)
  }
  assert.equal(end, count)
  if (count > 4) {
    const child = plan.relay_span(count, 4)
    assert.ok(child < count && child * 4 >= count && Number.isInteger(Math.log2(child) / 2))
  }
}
console.log('Bounded check passed: aligned coverage with eight slots and shrinking four-way zoom for 1..1,000,000 turns')

// Older workers stored messages inline, without launcher or MCP projections.
const initial = new Workspace(context(), { RELAY_FIXTURES: '1' })
const { launcher, mcp, ...legacy } = await (await initial.fetch(new Request('https://relay.test/api/state'))).json()
const turns = 160 + draw() % 41
const target = 2 + draw() % 12
const query = `Beacon${draw()}`
const day = 86400000
for (let i = 0; i < turns; i++) {
  const id = `prompt-${i}`
  const createdAt = i === 0 ? -1 : i === 1 ? 8640000000000001 : Date.UTC(2026, 0, 1) + i * day
  const text = i === target ? `${query}: use gate 7B, not 7D. Code ${draw()}.` : `Log ${i}: ${'🌊 coast '.repeat(300 + draw() % 100)}`
  legacy.messages.push(
    { id, threadId: 'scout', author: 'user', text, createdAt },
    { id: `reply-${i}`, replyTo: id, threadId: 'scout', author: 'scout', text: `Recorded ${i}`, createdAt: createdAt + 1000 },
  )
}
const original = legacy.messages[target * 2]
const date = new Date(original.createdAt).toISOString().slice(0, 10)
const host = context()
host.storage.kv.put('state', legacy)
const attempts = new Map()
const claims = []
const recalled = new Map()
const ranges = text => [...text.matchAll(/history_zoom id=prompt-(\d+):prompt-(\d+)\]/g)].map(m => [Number(m[1]), Number(m[2])])
const path = []
const disconnect = new Error('Injected disconnect after claim')
async function* stream(input) {
  if (input.prompt === 'recall') {
    claims.push(input)
    if (claims.length === 1) throw disconnect
    for (const [name, args] of Object.entries({ history_search: { query: query.toUpperCase() }, history_zoom: { id: original.id }, history_date: { date } })) {
      recalled.set(name, yield [name, args])
    }
    recalled.set('timestamp', yield ['history_date', { id: original.id }])
    let view = input.history.map(m => m.text).join('\n')
    for (let depth = 0; depth < 6; depth++) {
      const [first, last] = ranges(view).find(([a, b]) => a <= target && b >= target)
      path.push([first, last])
      const id = `prompt-${first}:prompt-${last}`
      view = yield ['history_zoom', { id }]
      if (!view.startsWith('{')) continue
      const messages = []
      for (let page = 0; page < 10; page++) {
        const result = JSON.parse(view)
        messages.push(...result.messages)
        if (!result.cursor) break
        view = yield ['history_zoom', { id, cursor: result.cursor }]
      }
      recalled.set('expanded', JSON.stringify({ messages }))
      break
    }
  }
  return `answer: ${input.prompt}`
}
// A single provider turn runs at a time. Its only inputs after claim are
// tool results carried back over the Responses wire by the real Run.
let provider = stream, turn, providerError
async function respond(url, init) {
  try {
    assert.equal(url, 'https://api.openai.com/v1/responses')
    const { input, tools } = JSON.parse(init.body)
    const { value, done } = await turn.next(input.at(-1).output)
    const output = [], frames = []
    if (done) frames.push({ type: 'response.output_text.delta', delta: value })
    else {
      const [tool, args] = value
      const name = tool === 'post_note' ? tools[0].tools.find(t => t.description.includes(' / post_note:')).name : tool
      output.push({ type: 'function_call', name, arguments: JSON.stringify(args), call_id: `call-${input.length}` })
    }
    frames.push({ type: 'response.completed', response: { output } })
    return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
  } catch (error) {
    if (error !== disconnect) providerError = error
    throw error
  }
}
const env = {
  CREDENTIALS: { getByName: () => ({ accessToken: () => 'simulation' }) },
  WORKSPACES: { getByName: () => workspace },
  RUNS: { getByName(id) {
    if (!attempts.has(id)) attempts.set(id, context())
    return new Run(attempts.get(id), env)
  } },
}
function boot() {
  const actor = new Workspace(host, { ...env, RELAY_FIXTURES: '1' })
  const claim = actor.claim.bind(actor)
  actor.claim = async assignment => {
    const input = await claim(assignment)
    if (input) turn = provider(input, assignment)
    return input
  }
  return actor
}
let workspace = boot()
async function request(body, endpoint = 'command', status = 200) {
  const response = await workspace.fetch(new Request(`https://relay.test/api/${endpoint}`, body && { method: 'POST', body: JSON.stringify(body) }))
  assert.equal(response.status, status)
  return response.json()
}
async function dispatch(body) {
  advance(1000)
  const state = await request(body)
  await workspace.alarm()
  const id = body.runId ?? state.runs.at(-1).id
  const attempt = host.storage.kv.get(id).attempt
  assert.ok(attempts.has(attempt))
  return { id, async deliver() {
    await env.RUNS.getByName(attempt).alarm()
    if (providerError) throw providerError
  } }
}
const send = (text, botId = 'scout', threadId = botId) => dispatch({ type: 'message.send', threadId, botId, text })
const prompts = ['first', 'second', 'third']
const delayed = []
for (const prompt of prompts) delayed.push(await send(prompt))
const failed = await send('recall')
await failed.deliver()
assert.equal(claims.length, 1)
assert.equal((await request()).runs.at(-1).status, 'failed')
await (await send('future')).deliver()
while (delayed.length) await delayed.splice(draw() % delayed.length, 1)[0].deliver()
workspace = boot()
const retry = await dispatch({ type: 'run.retry', runId: failed.id, clientId: `retry-${seed}` })
await retry.deliver()
await retry.deliver()

// Observe the durable task after the injected failure and retry.
assert.equal(claims.length, 2)
const state = await request()
assert.equal(state.runs.find(r => r.id === failed.id).status, 'completed')
assert.equal(state.messages.filter(m => m.text === 'answer: recall').length, 1)
const byId = new Map(state.messages.map(m => [m.id, m]))
for (const m of legacy.messages) assert.equal(byId.get(m.id)?.text, m.text, `lost original ${m.id}`)
const recent = legacy.messages.slice(-2).map(m => m.text)
assert.deepEqual(claims[0].history.slice(-5).map(m => m.text), [...recent, ...prompts])
assert.deepEqual(claims[1].history.slice(-8).map(m => m.text), [...recent, ...prompts.flatMap(p => [p, `answer: ${p}`])])
for (const { history } of claims) {
  assert.ok(Buffer.byteLength(JSON.stringify(history)) <= 64_000)
  const spans = history.filter(m => m.bot === 'Relay history').flatMap(m => ranges(m.text))
  assert.ok(spans.length > 0, 'missing history summary')
  let covered = 0
  for (const [first, last] of spans) {
    assert.equal(first, covered)
    assert.ok(last >= first)
    covered = last + 1
  }
  assert.deepEqual(history.slice(spans.length, spans.length + 2 * (turns - covered)).map(m => m.text),
    legacy.messages.slice(covered * 2).map(m => m.text))
  assert.ok(!history.some(m => m.text === original.text || m.text.includes('future')), 'unbounded or future context')
}
assert.equal(recalled.get('timestamp'), new Date(original.createdAt).toISOString())
assert.ok(path.length > 1)
for (const name of ['history_search', 'history_zoom', 'history_date', 'expanded']) {
  assert.equal(JSON.parse(recalled.get(name)).messages.find(m => m.id === original.id)?.text, original.text, name)
}
assert.ok(!recalled.get('history_date').includes(`Recorded ${target + 1}`), 'UTC date included the next day')
console.log(`Recovered ${original.id} via search, zoom and UTC date after ${turns} turns, restart and retry`)

// Continue through the provider wire, including offsets within one long
// original. Invalid tool arguments must not turn into an unfiltered read.
provider = async function* () {
  const { id, text } = legacy.messages[0]
  let cursor, joined = ''
  do {
    const page = JSON.parse(yield ['history_zoom', { id, cursor }])
    for (const row of page.messages) {
      assert.equal(row.id, id)
      assert.equal(row.offset, joined.length)
      joined += row.text
    }
    cursor = page.cursor
  } while (cursor)
  assert.equal(joined, text)
  assert.equal(yield ['history_date', { id }], '1969-12-31T23:59:59.999Z')
  assert.equal(yield ['history_date', { id: 'prompt-1' }], 'History unavailable.')
  return 'paged'
}
await (await send('page')).deliver()
assert.equal((await request()).messages.at(-1).text, 'paged')
provider = async function* () {
  const id = original.id
  for (const args of [{ id: 'x'.repeat(129) }, { id, unknown: true }, { id, cursor: '0:01' },
    { id: 'prompt-0:prompt-9', cursor: '0:0' }, { id: `a\ufeffb` }]) {
    assert.equal(yield ['history_zoom', args], 'Invalid history arguments.')
  }
  assert.equal(yield ['history_zoom', { id: 'a\u0085b' }], 'History unavailable.')
  return 'guarded'
}
await (await send('arguments')).deliver()
assert.equal((await request()).messages.at(-1).text, 'guarded')

// Use a real grant-dependent reply as the canary. Force it into a summary,
// then reuse its original ID and an old range handle after access changes.
const share = { memoryId: 'budget', botId: 'writer' }
const secret = legacy.memories.find(m => m.id === share.memoryId).text
await request({ type: 'memory.share', ...share })
const observations = new Map()
let echo, handle
provider = async function* (input, assignment) {
  if (input.prompt === 'echo') return input.memories.join(' ')
  if (input.prompt.startsWith('probe')) {
    const results = []
    if (input.prompt === 'probe live') {
      handle = input.history.find(m => m.bot === 'Relay history' && m.text.includes(secret)).text.match(/history_zoom id=([^\]]+)/)[1]
    }
    if (input.prompt === 'probe revoke') await request({ type: 'memory.revoke', ...share })
    if (input.prompt === 'probe regrant') await request({ type: 'memory.share', ...share })
    for (const [name, args] of [
      ['history_search', { query: secret }], ['history_zoom', { id: echo.id }], ['history_date', { id: echo.id }],
      ['history_zoom', { id: handle }], ['history_search', { query }], ['history_zoom', { id: original.id }],
    ]) {
      if (input.tools.length) results.push(yield [name, args])
      else {
        // A compromised Run can still try an unadvertised RPC.
        await assert.rejects(workspace.recall(assignment, name, args), { message: 'History unavailable' })
      }
    }
    observations.set(input.prompt, { input, results })
  }
  return 'recorded'
}
await (await send('echo', 'writer')).deliver()
echo = (await request()).messages.at(-1)
assert.equal(echo.text, secret)
for (let i = 0; i < 12; i++) await (await send(`pad ${i} ${'山'.repeat(4000)}`, 'writer')).deliver()
await (await send('probe live', 'writer')).deliver()
const live = observations.get('probe live')
assert.ok(live.input.history.some(m => m.bot === 'Relay history' && m.text.includes(secret)))
assert.ok(live.results[1].includes(secret))
assert.ok(live.results[3].includes(secret))
assert.equal(live.results[2], new Date(echo.createdAt).toISOString())
assert.ok(!JSON.stringify(live).includes(query))
await (await send('group context', 'writer', 'big-sur')).deliver()
await (await send('probe group', 'writer', 'big-sur')).deliver()
const handoff = await send('probe handoff')
await (await dispatch({ type: 'run.reassign', runId: handoff.id, botId: 'writer' })).deliver()
await handoff.deliver()
await (await send('probe revoke', 'writer')).deliver()
workspace = boot()
await (await send('probe restart', 'writer')).deliver()
await (await send('probe regrant', 'writer')).deliver()
for (const label of ['group', 'handoff', 'revoke', 'restart', 'regrant']) {
  const { input, results } = observations.get(`probe ${label}`)
  if (label === 'handoff') {
    assert.deepEqual([input.history, input.tools, input.memories], [[], [], []])
  } else {
    assert.equal(results[1], 'History unavailable.')
    assert.equal(results[2], 'History unavailable.')
    assert.equal(results[5], 'History unavailable.')
  }
  const visible = JSON.stringify(label === 'revoke' ? results : { input, results })
  assert.ok(!visible.includes(secret) && !visible.includes(query), label)
}
const owner = await request()
assert.equal(owner.messages.find(m => m.id === echo.id).text, secret)
console.log('Denied group, reassigned DM, in-flight revoke and cold restart; owner original intact')

// A provider checkpoint is opaque and can contain the prior zoom output.
// Revoke while its separate MCP action awaits an owner decision.
await request({ type: 'connect', target: { type: 'fixture' }, name: 'Sample' }, 'mcp')
const connectionId = (await request()).mcp.connections[0].id
await request({ type: 'grant', connectionId, botId: 'writer', tool: 'post_note', mode: 'ask' }, 'mcp')
const continuations = []
provider = async function* (input) {
  continuations.push(input.continuation)
  const text = yield ['history_zoom', { id: echo.id }]
  assert.ok(text.includes(secret))
  yield ['post_note', { text }]
  assert.fail('pending approval resumed without a decision')
}
const invokeTool = workspace.invoke.bind(workspace)
workspace.invoke = async (...args) => {
  workspace.invoke = invokeTool
  await invokeTool(...args)
  throw new Error('Disconnected before approval event')
}
await (await send('orphan', 'writer')).deliver()
assert.equal((await request()).runs.at(-1).status, 'failed')
const approval = await send('approval', 'writer')
await approval.deliver()
assert.ok(host.storage.kv.get(`pending:${approval.id}`).continuation.includes(secret))
const pending = (await request()).mcp.requests
assert.equal(pending.length, 2)
assert.ok(pending.every(r => r.status === 'pending' && r.args.text.includes(secret)))
const revoked = await request({ type: 'memory.revoke', ...share })
assert.ok(revoked.mcp.requests.every(r => r.status === 'invalidated'))
workspace = boot()
for (const { id } of pending) await request({ type: 'decide', requestId: id, approve: true }, 'mcp', 400)
await workspace.alarm()
await env.RUNS.getByName(host.storage.kv.get(approval.id).attempt).alarm()
assert.equal((await request()).runs.at(-1).status, 'failed')
assert.deepEqual(continuations, [undefined, undefined])
console.log('Revoked pending and orphaned writes blocked; checkpoint never reached the provider')

// Repeat in a fresh process: the same seed must give the same observable results.
const digest = createHash('sha256')
  .update(JSON.stringify([claims, [...recalled], path, [...observations], await request()])).digest('hex')
if (process.env.HISTORY_REPLAY) console.log(digest)
else {
  const output = execFileSync(process.execPath, [import.meta.filename, String(seed)],
    { env: { ...process.env, HISTORY_REPLAY: '1' }, encoding: 'utf8' })
  assert.equal(output.trim().split('\n').at(-1), digest, 'replay diverged')
  console.log(`History seed ${seed}: identical results on replay`)
}
