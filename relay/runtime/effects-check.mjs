// Replay the generated Worker twice with two interleaved hosts. No global
// overrides: the clock, ID, signature and outbound response must all come
// from the same world, including after suspensions and actor reconstruction.
import assert from 'node:assert/strict'
import { context, simulation } from './simulation.mjs'
import { cancellation, identity, stdio } from './effects-boundaries.mjs'
import { blood } from './inventory.mjs'
import { run } from './world.mjs'
import { legacyHost } from './world-host.mjs'
import { syntheticUpstream } from '../provider/upstream.mjs'

const request = () => new Request('https://relay.test/api/command', {
  method: 'POST', body: JSON.stringify({ type: 'pack.add', label: 'Gloves' }),
})

async function replay(id, time, status) {
  const trace = [], calls = [], signatures = [], deadlines = []
  let serial = 0
  const { Workspace, Run } = simulation({
    now: () => time,
    uuid: () => serial++ ? `${id}-${serial}` : id,
    sleep: async () => {},
    signJWT(_, header, claims) { signatures.push([header.kid, claims.iat]); return id },
    timeout(ms) { deadlines.push(ms); return new AbortController().signal },
    async fetch(req) {
      calls.push([new URL(req.url).pathname, req.headers.get('authorization')])
      return new Response(null, { status })
    },
    observe(name, phase, group) { trace.push([name, phase, group]) },
  })
  const ctx = context()
  const env = { RELAY_FIXTURES: '1', APNS_TOPIC: 'test', APNS_TEAM_ID: 'test', APNS_KEY_ID: id, APNS_PRIVATE_KEY: 'synthetic' }
  const state = await (await new Workspace(ctx, env).fetch(request())).json()
  assert.deepEqual(state.pack, [{ id, label: 'Gloves', done: false }])
  ctx.storage.kv.put('apns', [{ token: id, registration: id }])
  const deliveries = []
  ctx.waitUntil = task => deliveries.push(task)
  const workspace = new Workspace(ctx, env)
  const run = new Run(context(), env)
  env.WORKSPACES = { getByName: () => workspace }
  env.RUNS = { getByName: () => run }
  await workspace.fetch(new Request('https://relay.test/api/command', { method: 'POST',
    body: JSON.stringify({ type: 'message.send', threadId: 'scout', botId: 'scout', text: id }) }))
  await workspace.alarm()
  await run.alarm()
  const [outcome] = await Promise.all(deliveries)
  assert.deepEqual(signatures, [[id, Math.floor(time / 1000)]])
  assert.deepEqual(deadlines, [10000])
  assert.deepEqual(calls, [[`/3/device/${id}`, `bearer ${id}`]])
  assert.equal(outcome, status === 410 ? 'failed' : 'ok')
  assert.equal(ctx.storage.kv.get('apns').length, status === 410 ? 0 : 1)
  for (const [name, group] of Object.entries({ now: 'clock', uuid: 'entropy', 'kv.put': 'storage',
    signJWT: 'identity', timeout: 'clock', fetchAllSettled: 'network' })) {
    const events = trace.filter(event => event[0] === name)
    assert.ok(events.length > 0 && events.length % 2 === 0, name)
    events.forEach((event, i) => assert.deepEqual(event, [name, i % 2 ? 'return' : 'start', group]))
  }
  return trace
}

const pair = () => Promise.all([replay('east', 1800000000123, 410), replay('west', 1900000000456, 200)])
assert.deepEqual(await pair(), await pair())

// Lose the submit response and deploy a broken host before dispatch. The
// alarm must survive failed startup and the client's retry after rollback.
const send = { type: 'message.send', threadId: 'scout', botId: 'scout', text: 'startup', clientId: 'phone' }
const upstream = syntheticUpstream('chatgpt', [{ prompt: send.text, chunks: ['ready'] }])
using original = legacyHost(upstream, {}, [])
const queued = await original.request('command', send)
const saved = original.snapshot()
for (const [fault, expected] of [
  [{ fecht() {} }, /Invalid world binding: fecht/], [{ now: null }, /Invalid world binding: now/],
  [{ now: () => NaN }, /Invalid world result: now/],
  [{ 'kv.get'() { throw Error('storage unavailable') } }, /storage unavailable/],
]) {
  const trace = []
  await assert.rejects(async () => {
    using world = legacyHost(upstream, {}, trace, fault, saved)
    await world.request('command', send)
  }, expected)
  if (fault['kv.get']) assert.ok(trace.some(([phase, name]) => phase === 'throw' && name === 'kv.get'))
  assert.equal(upstream.calls.length, 0)
}
const unbound = simulation({})
await assert.rejects(new unbound.Workspace(context(saved.inbox), {}).fetch(new Request('https://relay.test/api/command', {
  method: 'POST', body: JSON.stringify(send),
})), /Unbound world effect: now/)
using restored = legacyHost(upstream, {}, [], {}, saved)
assert.deepEqual(await restored.request('command', send), queued)
while (await restored.tick()) {}
const final = await restored.request('command', send)
assert.deepEqual(final.runs.map(r => r.status), ['completed'])
assert.deepEqual(final.messages.map(m => m.text), ['startup', 'ready'])

// Require one designated witness per injectable operation. A successful call
// elsewhere cannot cover a skipped boundary or a rejected operation here.
const { effectImports } = await import('./dist/simulation.mjs')

// Check declared production dependencies, including unused permissions. The
// native replay links view and schedules through test_deps only.
for (const [name, dependencies] of Object.entries({
  'relay.protocol': [],
  'relay.domain': ['relay.protocol'],
  'relay.view': ['relay.protocol'],
  'relay.schedules': [],
  'relay.kernel': ['atoms', 'relay.domain', 'relay.protocol', 'tardigrade', 'tardigrade.agent', 'tardigrade.libraries', 'tardigrade.model'],
})) {
  const pkg = blood(import.meta.dirname, 'pkg', 'info', name)
  assert.deepEqual(pkg.deps.sort(), dependencies, name)
  assert.deepEqual(pkg.caps, [], name)
  if (name !== 'relay.protocol' && name !== 'relay.domain') continue
  assert.equal(pkg.allow_ffi, false, name)
  const items = blood(import.meta.dirname, 'map', '--sig', '--all', name).sigs
  assert(items.some(item => item.kind === 'fn'), `No decisions found in ${name}`)
  for (const item of items) {
    assert.notEqual(item.kind, 'service', item.name)
    assert.doesNotMatch(item.sig, /\b(needs|extern)\b/, item.name)
  }
}
// Wasm preserves the import symbol, but erases which Blood service grants it.
const services = blood(import.meta.dirname, 'map', '--sig', '--all', 'relay.kernel').sigs
  .filter(item => item.kind === 'service').map(item => item.name)
const owners = new Map()
for (const { name, text } of blood(import.meta.dirname, 'show', ...services).items) {
  for (const [, symbol] of text.matchAll(/=\s*"(cf_\w+)"/g)) {
    assert(!owners.has(symbol), `Duplicate service binding: ${symbol}`)
    owners.set(symbol, name.split('.').at(-1))
  }
}
const groups = { clock: 'Clock', entropy: 'Entropy', identity: 'Identity', network: 'Network',
  socket: 'Sockets', actor: 'Dispatch', schedule: 'Schedule', stream: 'Streams', sandbox: 'Sandbox' }
const specific = { local: 'ActorState', isLocal: 'ActorState', env: 'Environment', bound: 'Environment',
  'kv.get': 'StorageRead', 'kv.list': 'StorageRead', 'kv.put': 'StorageWrite', 'kv.delete': 'StorageWrite' }
for (const [name, [symbol, group]] of Object.entries(effectImports)) {
  const expected = specific[name] ?? groups[group]
  assert(expected, `Missing capability for ${name}`)
  assert.equal(owners.get(symbol), expected, `Wrong Blood capability for ${name}`)
  owners.delete(symbol)
}
for (const [symbol, owner] of owners)
  assert.equal(owner, 'Values', `Unexpected capability for ${symbol}`)

const scenarios = [
  ['world', observe => run(42, [], observe), `abort.new aborted alarm.delete alarm.set alarm.start any background
    bound cancel deferred env fetch fetchAllSettled isLocal json kv.delete kv.get kv.list kv.put local now read
    reader resolve rpc rpc.start settle signJWT signal socket.broadcast socket.open socket.close body.cancel timeout uuid`],
  ['identity', identity, 'assets do.fetch exclusive jose.verify jwt.verify randomUrl sleep'],
  ['cancellation', cancellation, 'abort alarm.get waitUntil'],
  ['stdio', stdio, `container container.destroy container.exec container.start pipes sandbox.run service writer.close writer.write`],
]
const assigned = scenarios.flatMap(([, , names]) => names.split(/\s+/))
assert.deepEqual(assigned.sort(), Object.keys(effectImports).sort(), 'Every effect needs exactly one witness')

for (const [scenario, execute, names] of scenarios) {
  const pending = new Map(), returned = new Set()
  await execute((name, phase, group, symbol) => {
    assert.deepEqual(effectImports[name], [symbol, group], `Misattributed ${scenario} effect: ${name}`)
    const count = pending.get(name) ?? 0
    if (phase === 'start') return pending.set(name, count + 1)
    assert.ok(count > 0 && (phase === 'return' || phase === 'throw'), `Unpaired ${name} ${phase}`)
    if (count === 1) pending.delete(name)
    else pending.set(name, count - 1)
    if (phase === 'return') returned.add(name)
  })
  assert.equal(pending.size, 0, `Unfinished ${scenario} effects: ${[...pending.keys()]}`)
  for (const name of names.split(/\s+/)) assert.ok(returned.has(name), `Missing ${scenario} witness: ${name}`)
}
console.log(`Worker effects: ${assigned.length} checked across ${scenarios.length} scenarios`)
