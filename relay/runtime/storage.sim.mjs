import assert from 'node:assert/strict'
import { host, legacyHost } from './world-host.mjs'
import { project } from './schedules.mjs'
import { syntheticUpstream } from '../provider/upstream.mjs'

const seed = Number(process.argv[2] ?? 42)
assert.ok(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff)
const plans = project('storage', seed)

// Measure the production handler at the KV boundary, including cold polls.
async function polls() {
  using world = host({ env: { RELAY_FIXTURES: '1' } }, {}, [])
  const kv = world.inbox.storage.kv
  const { get, list } = kv
  let scans = 0, rows = 0
  kv.list = options => {
    const result = list(options)
    if (['message:', 'run:'].includes(options.prefix)) { scans++; rows += result.size }
    return result
  }
  kv.get = key => {
    if (/^(message|run):/.test(key)) rows++
    return get(key)
  }
  const initial = await world.request('state?since=0')
  let current = initial
  for (let i = 0; i < 16; i++) {
    current = await world.request('command', { type: 'message.send', threadId: 'scout', botId: 'scout',
      text: `poll ${i}`, clientId: `poll-${i}` })
  }
  const poll = `state?since=${current.revision}`
  scans = rows = 0
  await world.request(poll, undefined, 204)
  await world.restart()
  await world.request(poll, undefined, 204)
  await world.request(poll, undefined, 204)
  console.log(`Three current polls: ${scans} history scans, ${rows} rows`)
  assert.deepEqual([scans, rows], [0, 0])
  const socket = await world.request('events', undefined, 101, { upgrade: 'websocket' })
  assert.deepEqual(socket.frames, [current.revision])
  assert.deepEqual([scans, rows], [0, 0])
  assert.deepEqual(await world.request(`state?since=${initial.revision}`), current)
  assert.deepEqual([scans, rows], [2, current.messages.length + current.runs.length])
  kv.put('launcher', 'previous deployment')
  await world.restart()
  assert.deepEqual(await world.request(poll), { ...current, revision: current.revision + 1 })
  await world.request(`state?since=${current.revision + 1}`, undefined, 204)
  assert.deepEqual(socket.frames, [current.revision, current.revision + 1])
}

await polls()

async function simulate({ fault, site, run, after, op, resend }) {
  const reply = { prompt: 'storage', chunks: ['Tool unavailable.'] }
  const upstream = syntheticUpstream('chatgpt', fault === 'BeforeOutput' ? [reply, reply] : [reply])
  const trace = []
  using scope = new DisposableStack()
  let world = scope.use(legacyHost(upstream, {}, trace))
  const request = (...args) => world.request(...args)
  const tick = () => world.tick()
  const restart = () => world.restart()
  let witnessed
  async function interrupt(ctx, action) {
    // This actor's pending work must neither block the crash nor reach the
    // reopened store, even if its continuation runs in the same Bun process.
    const gate = Promise.withResolvers()
    const late = gate.promise.then(() => ctx.storage.kv.put('late', true))
    ctx.waitUntil(late)
    const stop = ctx.storage.interrupt(site, after, op)
    await assert.rejects(action, error => error === stop)
    witnessed = fault === 'Full' ? `Full:${site}` : fault
    world = scope.use(world.crash())
    gate.resolve()
    await late
    const recovered = run ? world.runContexts[0] : world.inbox
    assert.notEqual(recovered, ctx)
    assert.equal(ctx.storage.kv.get('late'), true)
    assert.equal(recovered.storage.kv.get('late'), undefined)
  }
  let kv = world.inbox.storage.kv
  const rows = () => kv.list({ prefix: '' })
  const send = (status = 200) => request('command', {
    type: 'message.send', threadId: 'scout', botId: 'scout', text: 'storage', clientId: 'storage',
  }, status)
  const initial = await request('state')
  const previous = kv.get('ws:actor:1')
  let reopened
  if (['Full', 'BeforeSubmit', 'AfterSubmit'].includes(fault)) {
    const socket = await request('events', undefined, 101, { upgrade: 'websocket' })
    const before = rows()
    const frames = socket.frames.length
    await interrupt(world.inbox, send)
    kv = world.inbox.storage.kv
    if (fault === 'Full') assert.equal(socket.frames.length, frames)
    assert.equal(world.inbox.getWebSockets().length, 0)
    assert.equal(Number.isFinite(await world.inbox.storage.getAlarm()), fault === 'AfterSubmit')
    assert.equal(world.runContexts.length, 0)
    if (fault === 'AfterSubmit') {
      reopened = await request('state')
      assert.equal(reopened.revision, initial.revision + 1)
      assert.equal(reopened.runs.length, 1)
      assert.ok(kv.get('client:storage'))
    } else {
      assert.deepEqual(rows(), before)
      assert.deepEqual(await request('state'), initial)
    }
  }
  const queued = reopened ?? await send()
  assert.equal(queued.runs.length, 1)
  assert.equal(queued.runs[0].status, 'queued')
  assert.equal(queued.messages.length, 1)
  assert.equal(queued.messages[0].text, 'storage')
  assert.equal(queued.runs[0].messageId, queued.messages[0].id)
  trace.push(queued)
  if (fault === 'CorruptImage' || fault === 'CorruptClient') {
    const original = kv.get(site)
    assert.ok(original)
    const poll = `state?since=${queued.revision}`
    if (fault === 'CorruptImage') await request(poll, undefined, 204)
    kv.put(site, fault === 'CorruptImage' ? '!' : {})
    if (fault === 'CorruptImage') await assert.rejects(() => request(poll), WebAssembly.RuntimeError)
    await restart()
    if (fault === 'CorruptImage') {
      const damaged = rows()
      await assert.rejects(() => request(poll), WebAssembly.RuntimeError)
      await assert.rejects(() => request('state'), WebAssembly.RuntimeError)
      assert.deepEqual(rows(), damaged)
    } else {
      await send(409)
      assert.deepEqual(await request('state'), queued)
      assert.deepEqual(kv.get(site), {})
    }
    kv.put(site, original) // operator restores the known-good record
    witnessed = fault
  } else if (fault === 'LegacyRows') {
    kv.delete(site)
    const task = kv.get('run:0')
    delete task.messageId // old rows rely on the durable assignment
    kv.put('run:0', task)
    witnessed = fault
  } else if (fault === 'Downgrade') {
    // A pre-graph writer advanced the rows but left the old image behind.
    assert.notEqual(previous, kv.get(site))
    kv.put(site, previous)
    witnessed = fault
  }
  await restart()
  assert.deepEqual(await request('state'), queued)
  if (resend && !reopened) assert.deepEqual(await send(), queued)
  assert.ok(await tick())
  assert.equal(world.runContexts.length, 1)
  let runKV = world.runContexts[0].storage.kv
  assert.equal(runKV.get('assignment').id, queued.runs[0].id)
  if (run) {
    // The watchdog is durable before generation. The generation and terminal
    // batches straddle Workspace.finish, which commits in a separate actor.
    await interrupt(world.runContexts[0], tick)
    kv = world.inbox.storage.kv
    runKV = world.runContexts[0].storage.kv
    assert.equal(Number.isFinite(await world.runContexts[0].storage.getAlarm()), fault !== 'AfterCleanup')
    assert.deepEqual(upstream.calls, ['model'])
    assert.equal(runKV.get('done'), fault === 'AfterCleanup' ? true : undefined)
    const state = await request('state')
    trace.push(state)
    const published = fault === 'AfterPublish' || fault === 'AfterCleanup'
    assert.equal(state.runs[0].status, published ? 'completed' : 'running')
    assert.equal(state.messages.length, published ? 2 : 1)
    if (fault === 'BeforeOutput' || fault === 'AfterCleanup') {
      assert.equal(runKV.get('output'), undefined)
      assert.equal(runKV.get('provider.receipt'), undefined)
    } else {
      assert.equal(runKV.get('output').text, 'Tool unavailable.')
      assert.ok(runKV.get('provider.receipt'))
      if (fault === 'LegacyOutput') runKV.delete(site)
      if (fault === 'CorruptReceipt') runKV.put(site, '!')
      if (fault === 'CorruptOutput') {
        const output = runKV.get('output')
        runKV.put('output', {})
        await restart()
        // Workspace redelivery may precede the Run's recovery alarm.
        await assert.rejects(async () => { while (await tick()) {} }, /Invalid run checkpoint/)
        assert.deepEqual(await request('state'), state)
        assert.equal(runKV.get('done'), undefined)
        assert.deepEqual(runKV.get('output'), {})
        runKV.put('output', output)
      }
    }
    if (['LegacyOutput', 'CorruptReceipt', 'CorruptOutput'].includes(fault)) await restart()
    if (resend) assert.deepEqual(await send(), state)
  }
  while (await tick()) {
    const state = await request('state')
    assert.deepEqual(state.messages[0], queued.messages[0])
    assert.equal(state.runs.length, 1)
    assert.equal(state.runs[0].id, queued.runs[0].id)
    assert.equal(state.messages.length, state.runs[0].status === 'completed' ? 2 : 1)
    trace.push(state)
  }
  assert.deepEqual(upstream.calls, fault === 'BeforeOutput' ? ['model', 'model'] : ['model'])
  upstream.assertDone()
  assert.equal(runKV.get('done'), true)
  assert.equal(runKV.get('output'), undefined)
  assert.equal(runKV.get('provider.receipt'), undefined)
  const final = await request('state')
  assert.equal(final.runs[0].status, 'completed')
  assert.ok(final.revision > queued.revision)
  assert.equal(final.messages.length, 2)
  assert.equal(final.messages[1].replyTo, queued.messages[0].id)
  assert.equal(final.messages[1].text, 'Tool unavailable.')
  await restart()
  assert.deepEqual(await request('state'), final)
  assert.deepEqual(await send(), final)
  assert.equal(await tick(), false)
  return { witnessed, trace, calls: upstream.calls, final, rows: rows(), run: runKV.list({ prefix: '' }) }
}

const recovered = []
const replay = project('storage', seed)
for (const [index, plan] of plans.entries()) {
  console.log(`Replay: bun runtime/storage.sim.mjs ${seed}`, JSON.stringify(plan))
  const result = await simulate(plan)
  assert.deepEqual([replay[index], await simulate(replay[index])], [plan, result])
  recovered.push(result.witnessed)
}
assert.deepEqual(recovered, [
  'Full:client:storage', 'Full:ws:actor:1', 'Full:message:0', 'Full:run:0', 'Full:state',
  'CorruptImage', 'LegacyRows', 'Downgrade', 'BeforeOutput', 'AfterOutput',
  'LegacyOutput', 'CorruptReceipt', 'AfterPublish', 'CorruptOutput', 'CorruptClient',
  'BeforeSubmit', 'AfterSubmit', 'AfterCleanup',
])
