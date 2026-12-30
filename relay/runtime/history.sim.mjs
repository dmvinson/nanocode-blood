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
const { Workspace, Run, invoke } = simulation({
  now, timeout, uuid: () => `00000000-0000-4000-8000-${(++serial).toString(16).padStart(12, '0')}`,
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
console.log('Verified contiguous aligned coverage and shrinking zoom for 1..1,000,000 turns')

const actor = { ctx: context(), env: {}, local: {} }
const legacy = await invoke(actor, 'relay_initial_state', [true])
const turns = 160 + draw() % 41
const target = 2 + draw() % 12
const query = `beacon${draw()}`
const day = 86400000
for (let i = 0; i < turns; i++) {
  const id = `prompt-${i}`
  const createdAt = Date.UTC(2026, 0, 1) + i * day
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
class Disconnect extends Error {}
async function* stream(input, invoke) {
  if (input.prompt === 'recall') {
    claims.push(input)
    if (claims.length === 1) throw new Disconnect('Injected disconnect after claim')
    for (const [name, args] of Object.entries({ history_search: { query }, history_zoom: { id: original.id }, history_date: { date } })) {
      const tool = input.tools.find(t => t.connectionId === 'relay:history' && t.name === name)
      if (tool) recalled.set(name, (await invoke(tool, args)).result)
    }
    const zoom = input.tools.find(t => t.name === 'history_zoom')
    const timestamp = input.tools.find(t => t.name === 'history_date')
    recalled.set('timestamp', (await invoke(timestamp, { id: original.id })).result)
    let view = input.history.map(m => m.text).join('\n')
    for (let depth = 0; depth < 6; depth++) {
      const [first, last] = ranges(view).find(([a, b]) => a <= target && b >= target)
      path.push([first, last])
      const id = `prompt-${first}:prompt-${last}`
      view = (await invoke(zoom, { id })).result
      if (!view.startsWith('{')) continue
      const messages = []
      for (let page = 0; page < 10; page++) {
        const result = JSON.parse(view)
        messages.push(...result.messages)
        if (!result.cursor) break
        view = (await invoke(zoom, { id, cursor: result.cursor })).result
      }
      recalled.set('expanded', JSON.stringify({ messages }))
      break
    }
  }
  yield { type: 'delta', text: `answer: ${input.prompt}` }
}
// A scripted provider can attempt unadvertised tools and disconnect after a
// write. Keep enqueue/cancel durable and route every call through Workspace.
class ScriptedRun extends Run {
  async alarm() {
    const kv = this.ctx.storage.kv
    if (kv.get('done')) return super.alarm()
    const assignment = kv.get('assignment')
    const input = await workspace.claim(assignment)
    if (!input) return
    let step = assignment.step ?? 0
    const toolCall = ({ connectionId, name }, args) => connectionId === 'relay:history'
      ? workspace.recall(assignment, name, args)
      : workspace.invoke(assignment, step++, connectionId, name, args)
    const output = { text: '' }
    try {
      for await (const event of provider(input, toolCall)) {
        if (event.type === 'delta') output.text += event.text
        else output.approval = { requestId: event.requestId, continuation: event.continuation, step }
      }
    } catch (error) {
      if (!(error instanceof Disconnect)) throw error
      output.failed = true
    }
    await workspace.finish(assignment, output, false)
    kv.put('done', true)
  }
}
let provider = stream
const env = {
  RELAY_FIXTURES: '1',
  WORKSPACES: { getByName: () => workspace },
  RUNS: { getByName(id) {
    if (!attempts.has(id)) attempts.set(id, context())
    return new ScriptedRun(attempts.get(id), env)
  } },
}
let workspace = new Workspace(host, env)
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
  return { id, deliver: () => env.RUNS.getByName(attempt).alarm() }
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
workspace = new Workspace(host, env)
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

// Use a real grant-dependent reply as the canary. Force it into a summary,
// then reuse its original ID and an old range handle after access changes.
const share = { memoryId: 'budget', botId: 'writer' }
const secret = legacy.memories.find(m => m.id === share.memoryId).text
await request({ type: 'memory.share', ...share })
const observations = new Map()
let echo, handle
provider = async function* (input, invoke) {
  if (input.prompt === 'echo') {
    yield { type: 'delta', text: input.memories.join(' ') }
    return
  }
  if (input.prompt.startsWith('probe')) {
    const results = []
    if (input.prompt === 'probe live') {
      handle = input.history.find(m => m.bot === 'Relay history' && m.text.includes(secret)).text.match(/history_zoom id=([^\]]+)/)[1]
    }
    if (input.prompt === 'probe revoke') await request({ type: 'memory.revoke', ...share })
    for (const [name, args] of [
      ['history_search', { query: secret }], ['history_zoom', { id: echo.id }], ['history_date', { id: echo.id }],
      ['history_zoom', { id: handle }], ['history_search', { query }], ['history_zoom', { id: original.id }],
    ]) {
      // A provider can attempt a call even when no tool was advertised.
      try { results.push((await invoke({ connectionId: 'relay:history', name }, args)).result) }
      catch (error) { results.push(error.message) }
    }
    observations.set(input.prompt, { input, results })
  }
  yield { type: 'delta', text: 'recorded' }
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
workspace = new Workspace(host, env)
await (await send('probe restart', 'writer')).deliver()
for (const label of ['group', 'handoff', 'revoke', 'restart']) {
  const { input, results } = observations.get(`probe ${label}`)
  if (label === 'handoff') {
    assert.deepEqual([input.history, input.tools, input.memories], [[], [], []])
    assert.ok(results.every(result => result === 'History unavailable'))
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
const { memories, history } = await invoke(actor, 'relay_history_context', [owner, 'writer', 'writer'])
assert.ok(![...memories, ...history.map(m => m.text)].join('\n').includes(secret))
console.log('Denied group, reassigned DM, in-flight revoke and cold restart; owner original intact')

// A provider checkpoint is opaque and can contain the prior zoom output.
// Revoke while its separate MCP action awaits an owner decision.
await request({ type: 'memory.share', ...share })
await request({ type: 'connect', target: { type: 'fixture' }, name: 'Sample' }, 'mcp')
const connectionId = (await request()).mcp.connections[0].id
await request({ type: 'grant', connectionId, botId: 'writer', tool: 'post_note', mode: 'ask' }, 'mcp')
const continuations = []
provider = async function* (input, invoke) {
  continuations.push(input.continuation)
  const zoom = await invoke(input.tools.find(t => t.name === 'history_zoom'), { id: echo.id })
  const write = await invoke(input.tools.find(t => t.name === 'post_note'), { text: zoom.result })
  if (input.prompt === 'orphan') throw new Disconnect('Disconnected before approval event')
  yield { type: 'approval', requestId: write.id, continuation: zoom.result }
}
await (await send('orphan', 'writer')).deliver()
const approval = await send('approval', 'writer')
await approval.deliver()
assert.ok(host.storage.kv.get(`pending:${approval.id}`).continuation.includes(secret))
const pending = (await request()).mcp.requests
assert.equal(pending.length, 2)
assert.ok(pending.every(r => r.status === 'pending' && r.args.text.includes(secret)))
const revoked = await request({ type: 'memory.revoke', ...share })
assert.ok(revoked.mcp.requests.every(r => r.status === 'invalidated'))
workspace = new Workspace(host, env)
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
