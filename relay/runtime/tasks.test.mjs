import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { load, syncDecision } from '../client/web/view.mjs'
import { Workspace, Run, context } from './simulation.mjs'

const { contextFor, searchFor, summaryFor } = await import('../plugins/index.ts')

function setup(stream, fixtures = '1', host = context()) {
  const attempts = new Map()
  const env = { RELAY_FIXTURES: fixtures, provider: { events: ['delta', 'pack.create', 'approval'], stream },
    WORKSPACES: { getByName: () => workspace }, RUNS: { getByName(id) {
      if (!attempts.has(id)) attempts.set(id, new Run(context(), env))
      return attempts.get(id)
    } } }
  let workspace = new Workspace(host, env)
  function restart() {
    workspace = new Workspace(workspace.ctx, env)
    for (const [id, run] of attempts) attempts.set(id, new Run(run.ctx, env))
  }
  const request = async (body, path = 'command', status = 200) => {
    const response = await workspace.fetch(new Request(`https://relay.test/api/${path}`, body && { method: 'POST', body: JSON.stringify(body) }))
    assert.equal(response.status, status)
    return response.json()
  }
  return { get workspace() { return workspace }, request, restart, attempts, latest: () => [...attempts.values()].at(-1) }
}

test('a launcher deployment wakes an idle client once and rollback preserves workspace data', async t => {
  t.mock.method(crypto, 'randomUUID', () => '00000000-0000-4000-8000-000000000001')
  const { demoLauncher: launcher } = await import('../plugins/index.ts')
  const original = launcher.tiles
  const client = setup()
  const view = await load(await readFile(new URL('../client/dist/view.wasm', import.meta.url)))
  const tiles = (state, page = 'apps') => view({ state, page, thread: 'scout' }).rows.filter(r => r.kind === 'tile')
  const before = await client.request({ type: 'pack.add', label: 'Gloves' })
  const poll = revision => client.workspace.fetch(new Request(`https://relay.test/api/state?since=${revision}`))
  try {
    const defaults = tiles({ ...before, launcher: undefined })
    const order = original.map(t => t.target).reverse()
    launcher.tiles = order.map(target => ({ target, title: `Updated ${target}` }))
    client.restart()
    const next = await (await poll(before.revision)).json()
    assert.equal(next.revision, before.revision + 1)
    assert.deepEqual(tiles(next).map(r => r.target), order)
    assert.equal(tiles(next).find(r => r.target === 'pack').detail, '0/1 packed')
    assert.equal(view({ state: next, page: 'pack', thread: 'scout' }).title, 'Updated pack')
    assert.deepEqual(tiles(next, 'trip').map(r => r.target), order.filter(id => id !== 'trip'))
    client.restart()
    assert.equal((await poll(next.revision)).status, 204)
    for (const invalid of [{ version: 2, tiles: launcher.tiles }, { version: 1, tiles: [null] },
      ...[order[0], 'settings'].map(target => ({ version: 1, tiles: launcher.tiles.with(1, { target, title: 'Other' }) }))]) {
      assert.deepEqual(tiles({ ...next, launcher: invalid }), defaults)
    }
  } finally {
    launcher.tiles = original
  }
  client.restart()
  const restored = await (await poll(before.revision + 1)).json()
  assert.deepEqual(restored, { ...before, revision: before.revision + 2 })

  const live = setup(undefined, '0')
  const fresh = await live.request()
  assert.deepEqual(fresh.launcher, { version: 1, tiles: [
    { target: 'connections', title: 'Connections' },
    { target: 'memory', title: 'Saved facts' },
    { target: 'approvals', title: 'Approvals' },
  ] })
  assert.deepEqual(fresh.threads.map(t => t.id), ['scout', 'writer'])
  for (const key of ['camps', 'expenses', 'pack', 'memories', 'approvals']) assert.deepEqual(fresh[key], [])
  for (const type of ['executor.read', 'trip.select', 'pack.create', 'expense.add', 'note.edit', 'send.propose', 'approval.decide', 'send.simulate']) {
    assert.deepEqual(await live.request({ type }, 'command', 400), { error: 'Invalid command' })
  }

  await client.request({ type: 'send.propose' })
  const group = await client.request({ type: 'message.send', threadId: 'big-sur', botId: 'scout', text: 'Keep this' })
  const upgraded = setup(undefined, '0', client.workspace.ctx)
  const current = await upgraded.request()
  assert.deepEqual(current, { ...group, revision: group.revision + 1, launcher: fresh.launcher, mcp: fresh.mcp, approvals: [] })
  upgraded.restart()
  assert.deepEqual(await upgraded.request(), current)
  client.restart()
  assert.deepEqual(await client.request(), { ...group, revision: current.revision + 1 })
})

test('seeded transcript simulation', async t => {
  const wasm = await readFile(new URL('../client/dist/view.wasm', import.meta.url))
  const { default: schedules } = await import('./dist/schedules.wasm')
  let now, serial, phase
  t.mock.method(Date, 'now', () => now)
  t.mock.method(crypto, 'randomUUID', () => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`)
  async function recover(delays, trace) {
    let delivery = 0
    let calls = 0
    const recovery = setup(async function* (input, env, signal, invoke) {
      calls++
      if (input.continuation) {
        yield { type: 'delta', text: input.toolResult }
        yield { type: 'pack.create', items: calls === 2 ? ['Boots', ''] : ['Boots'] }
      } else {
        const write = await invoke(input.tools.find(t => t.name === 'post_note'), { text: 'Trip' })
        yield { type: 'approval', requestId: write.id, continuation: 'resume' }
      }
    })
    const { request } = recovery
    const storage = recovery.workspace.ctx.storage
    const setAlarm = storage.setAlarm
    let failures = 0
    storage.setAlarm = async time => {
      if (failures) { failures--; throw Error('setAlarm failed') }
      await setAlarm(time)
    }
    async function deliver(object) {
      phase = `recovery ${delivery}`
      const due = await object.ctx.storage.getAlarm()
      assert.notEqual(due, null)
      assert.ok(delivery < delays.length)
      now = Math.max(now, due) + delays[delivery++]
      await object.ctx.storage.deleteAlarm()
      await object.alarm()
      const state = await request()
      trace.push(['recovery', now, state.runs, state.messages, state.mcp.requests])
      return state
    }
    await request({ type: 'connect', target: { type: 'fixture' }, name: 'Sample' }, 'mcp')
    const connectionId = (await request()).mcp.connections[0].id
    await request({ type: 'grant', connectionId, botId: 'scout', tool: 'post_note', mode: 'ask' }, 'mcp')
    const send = { type: 'message.send', threadId: 'scout', botId: 'scout', text: 'Trip', clientId: 'trip' }
    failures = 1
    await assert.rejects(request(send), /setAlarm failed/)
    recovery.restart()
    const sent = await request(send)
    assert.equal(sent.runs.length, 1)
    await deliver(recovery.workspace)
    failures = 1
    await assert.rejects(deliver(recovery.latest()), /setAlarm failed/)
    await deliver(recovery.workspace) // drain the old dispatch watchdog before checkpoint replay
    recovery.restart()
    await deliver(recovery.latest())
    const waiting = await deliver(recovery.workspace)
    assert.equal(waiting.runs[0].status, 'waiting')
    assert.equal(await storage.getAlarm(), null)
    const decide = { type: 'decide', requestId: waiting.runs[0].requestId, approve: true }
    failures = 3
    await request(decide, 'mcp', 503)
    assert.equal((await request()).mcp.requests[0].status, 'pending')
    failures = 2
    const decision = await request(decide, 'mcp')
    assert.equal(decision.request.status, 'completed')
    recovery.restart()
    await deliver(recovery.workspace)
    const failed = await deliver(recovery.latest())
    assert.equal(failed.runs[0].status, 'failed')
    assert.deepEqual(failed.messages, sent.messages)
    assert.deepEqual(failed.pack, sent.pack)
    assert.equal(recovery.latest().ctx.storage.kv.get('output'), undefined)
    assert.equal(await recovery.latest().ctx.storage.getAlarm(), null)
    const retry = { type: 'run.retry', runId: sent.runs[0].id, clientId: 'retry' }
    await deliver(recovery.workspace) // drain dispatch watchdog
    failures = 1
    await assert.rejects(request(retry), /setAlarm failed/)
    recovery.restart()
    await request(retry)
    await deliver(recovery.workspace)
    assert.equal(recovery.attempts.size, 3)
    const completed = await deliver(recovery.latest())
    assert.equal(calls, 3)
    assert.equal(completed.runs[0].status, 'completed')
    assert.deepEqual(completed.pack.map(i => i.label), ['Boots'])
    assert.equal(completed.mcp.requests.length, 1)
    assert.equal(completed.messages.at(-1).text, 'Simulated note: Trip')
    assert.equal(delivery, delays.length)
  }
  async function simulate(seed) {
    phase = 'schedule'
    const w = new WebAssembly.Instance(schedules).exports
    w.__wasm_call_ctors()
    const output = w.blood_alloc(4096, 16)
    const size = w.transcript(seed, output, 4096)
    assert.ok(size > 0 && size <= 4096)
    const schedule = JSON.parse(new TextDecoder().decode(new Uint8Array(w.memory.buffer, output, size)))
    w.blood_free(output, 4096)
    assert.deepEqual(schedule.turns.map(turn => turn.fault ?? null), ['cancel', 'reassign', 'fail', null])
    const view = await load(wasm)
    now = 1700000000000
    serial = 0
    const trace = [], turns = [], submitted = []
    const host = setup(async function* ({ prompt, bot }) {
      yield { type: 'delta', text: 'Reply: ' }
      const turn = turns.find(turn => turn.text === prompt)
      turn.calls++
      if (turn.fault) {
        const fault = turn.fault
        delete turn.fault
        turn.expected = { cancel: 'cancelled', fail: 'failed', reassign: 'queued' }[fault]
        if (fault === 'fail') throw Error('stream lost')
        // The old stream still emits after the owner stops or redirects it.
        await host.request({ type: `run.${fault}`, runId: turn.id, botId: 'writer' })
        if (fault === 'reassign') turn.author = 'writer'
      } else turn.expected = 'completed'
      yield { type: 'delta', text: `${bot}/${prompt}` }
    })
    async function check(event) {
      const state = await host.request()
      // Simulate a restarted client that missed every POST reply. Only commands
      // actually submitted to the workspace can disappear from its outbox.
      const outbox = [...submitted, { type: 'message.send', threadId: 'scout', clientId: 'lost' }]
      const { rows } = view({ state, page: 'chat', thread: 'scout' })
      const { confirmed } = syncDecision({ status: 200, state, outbox })
      assert.deepEqual(confirmed, submitted.map(command => command.clientId))
      const keys = []
      assert.equal(state.runs.length, turns.length)
      for (const turn of turns) {
        const run = state.runs.find(r => r.id === turn.id)
        assert.equal(run.status, turn.expected, turn.text)
        assert.equal(run.botId, turn.author)
        const prompts = state.messages.filter(m => m.clientId === turn.text)
        assert.deepEqual(prompts.map(m => m.id), [run.messageId])
        const replies = state.messages.filter(m => m.replyTo === run.messageId)
        assert.equal(replies.length, Number(run.status === 'completed'))
        if (replies.length) {
          assert.equal(replies[0].author, turn.author)
          assert.equal(replies[0].text, `Reply: ${turn.author === 'writer' ? 'Writer' : 'Scout'}/${turn.text}`)
        }
        keys.push(run.messageId, replies[0]?.id ?? run.id)
      }
      assert.deepEqual(rows.filter(r => r.key && r.kind !== 'compose').map(r => r.key), keys)
      trace.push([event, now, state.revision, state.runs, state.messages, rows])
      return state
    }
    for (const { fault, dispatch } of schedule.turns) {
      const text = `turn-${turns.length}`
      phase = text
      const send = { type: 'message.send', clientId: text, text, threadId: 'scout', botId: 'scout' }
      await host.request(send) // lose acknowledgment, retry after eviction
      host.restart()
      const state = await host.request(send)
      submitted.push(send)
      turns.push({ text, id: state.runs.at(-1).id, author: 'scout', fault, expected: 'queued', calls: 0 })
      await check('resend')
      if (dispatch) {
        await host.workspace.alarm()
        await check('dispatch')
      }
    }
    for (const [step, { restart, rank, delay, duplicate }] of schedule.alarms.entries()) {
      phase = `alarm ${step}`
      if (restart) host.restart()
      const pending = []
      for (const object of [host.workspace, ...host.attempts.values()]) {
        const due = await object.ctx.storage.getAlarm()
        if (due !== null) pending.push({ object, due })
      }
      if (!pending.length) break
      const { object, due } = pending[rank % pending.length]
      now = Math.max(now, due) + delay
      await object.ctx.storage.deleteAlarm()
      await object.alarm()
      const state = await check('alarm')
      if (duplicate) {
        await object.alarm()
        await check('duplicate')
      }
      for (const run of state.runs.filter(r => ['failed', 'cancelled'].includes(r.status))) {
        const retry = { type: 'run.retry', runId: run.id, clientId: `retry-${run.id}` }
        turns.find(turn => turn.id === run.id).expected = 'queued'
        await host.request(retry)
        submitted.push(retry)
        await check('retry')
        await host.request(retry)
        await check('duplicate retry')
      }
    }
    const final = await check('settled')
    assert.deepEqual(final.runs.map(r => r.status), Array(4).fill('completed'))
    assert.deepEqual(turns.map(turn => turn.calls), [2, 2, 2, 1])
    phase = 'recovery setup'
    await recover(schedule.recovery, trace)
    return { schedule, trace }
  }
  const seeds = process.env.RELAY_SEED === undefined ? Array.from({ length: 16 }, (_, i) => i + 1) : [Number(process.env.RELAY_SEED)]
  for (const seed of seeds) {
    assert.ok(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff)
    try {
      const first = await simulate(seed)
      const second = await simulate(seed)
      phase = 'replay comparison'
      assert.deepEqual(first, second)
    } catch (error) {
      t.diagnostic(`${phase} failed. Replay: RELAY_SEED=${seed} bun run simulate`)
      throw error
    }
  }
})

test('partial revoke removes echoed replies from bot reads but not the owner transcript', async () => {
  const inputs = []
  const { request, workspace, latest } = setup(async function* (input) {
    inputs.push(input)
    yield { type: 'delta', text: `Echo: ${input.memories.join(' ')}` }
  })
  const send = async text => {
    await request({ type: 'message.send', threadId: 'writer', botId: 'writer', text })
    await workspace.alarm()
    await latest().alarm()
    return inputs.at(-1)
  }
  const [shortlist, budget] = (await request()).memories
  await request({ type: 'memory.share', memoryId: shortlist.id, botId: 'writer' })
  await send('First')
  await request({ type: 'memory.share', memoryId: budget.id, botId: 'writer' })
  await send('Both')
  const echo = `Echo: ${shortlist.text} ${budget.text}`
  const state = await request({ type: 'memory.revoke', memoryId: budget.id, botId: 'writer' })
  assert.ok(state.messages.some(m => m.text === echo))
  const next = await send('Again')
  assert.deepEqual(next.memories, [shortlist.text])
  assert.deepEqual(next.history.filter(m => m.text.startsWith('Echo:')), [
    { role: 'assistant', bot: 'Writer', text: `Echo: ${shortlist.text}` },
  ])
  assert.ok(next.history.some(m => m.role === 'user' && m.text === 'Both'))
  assert.deepEqual(contextFor(state, 'writer', 'writer'), [shortlist.text])
  assert.deepEqual(searchFor(state, 'writer', 'writer', 'echo'), [`Echo: ${shortlist.text}`])
  assert.ok(!summaryFor(state, 'writer', 'writer').includes(budget.text))
})

test('early approval, lost progress and repeated alarm delivery preserve distinct tool steps', async () => {
  const inputs = []
  const { workspace, latest, request } = setup(async function* (input, env, signal, invoke) {
    inputs.push(input)
    const weather = input.tools.find(t => t.name === 'weather')
    const city = input.continuation ? 'Carmel' : 'Monterey'
    const read = await invoke(weather, { city })
    if (input.continuation) {
      if (inputs.length === 2) throw new Error('Provider disconnected after resumed tool')
      yield { type: 'delta', text: read.result }
      yield { type: 'pack.create', items: ['Rain shell', 'Map'] }
    } else {
      const write = await invoke(input.tools.find(t => t.name === 'post_note'), { text: 'Trip' })
      yield { type: 'delta', text: 'Awaiting approval' }
      yield { type: 'approval', requestId: write.id, continuation: 'private-state' }
    }
  })
  await request({ type: 'connect', target: { type: 'fixture' }, name: 'Sample' }, 'mcp')
  const connectionId = (await request()).mcp.connections[0].id
  const grant = { type: 'grant', connectionId, botId: 'scout' }
  await request({ ...grant, tool: 'post_note', mode: 'ask' }, 'mcp')
  await request({ ...grant, tool: 'weather', mode: 'auto' }, 'mcp')
  const sent = await request({ type: 'message.send', threadId: 'scout', botId: 'scout', text: 'Trip' })
  await workspace.alarm()
  await workspace.alarm()
  const first = latest()
  workspace.progress = async () => {
    const pending = (await request()).mcp.requests.find(r => r.status === 'pending')
    if (pending) {
      await request({ type: 'run.cancel', runId: sent.runs[0].id }, 'command', 409)
      await request({ type: 'decide', requestId: pending.id, approve: true }, 'mcp')
    }
    throw new Error('Lost progress acknowledgment')
  }
  await first.alarm()
  await first.alarm()
  assert.equal((await request()).runs[0].status, 'waiting')
  await workspace.alarm()
  await latest().alarm()
  assert.equal(inputs.length, 2)
  assert.equal(inputs[1].continuation, 'private-state')
  assert.equal(inputs[1].toolResult, 'Simulated note: Trip')
  assert.equal((await request()).runs[0].status, 'failed')
  await request({ type: 'run.retry', runId: sent.runs[0].id, clientId: 'retry' })
  await workspace.alarm()
  await latest().alarm()
  assert.equal(inputs[2].continuation, 'private-state')
  const state = await request()
  assert.equal(state.mcp.requests.length, 3)
  assert.match(state.messages.at(-1).text, /Carmel/)
  assert.deepEqual(state.pack.map(i => i.label), ['Rain shell', 'Map'])
})

test('a provider failure before publishing approval leaves the retry cancellable', async () => {
  const { workspace, latest, request } = setup(async function* (input, env, signal, invoke) {
    await invoke(input.tools.find(t => t.name === 'post_note'), { text: 'Trip' })
    throw new Error('Disconnected before approval')
  })
  await request({ type: 'connect', target: { type: 'fixture' }, name: 'Sample' }, 'mcp')
  const connectionId = (await request()).mcp.connections[0].id
  await request({ type: 'grant', connectionId, botId: 'scout', tool: 'post_note', mode: 'ask' }, 'mcp')
  const sent = await request({ type: 'message.send', threadId: 'scout', botId: 'scout', text: 'Trip' })
  const runId = sent.runs[0].id
  await workspace.alarm()
  await latest().alarm()
  const state = await request()
  assert.equal(state.runs[0].status, 'failed')
  assert.equal(state.mcp.requests[0].status, 'pending')
  await request({ type: 'run.retry', runId, clientId: 'retry' })
  const cancelled = await request({ type: 'run.cancel', runId })
  assert.equal(cancelled.runs[0].status, 'cancelled')
})

test('reassignment fences the open stream even when the replacement has the same DM grants', async t => {
  let now = 1700000000000, serial = 0
  t.mock.method(Date, 'now', () => now)
  t.mock.method(crypto, 'randomUUID', () => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`)
  let opened
  const { request, workspace, latest } = setup(async function* (input, env, signal, invoke) {
    yield { type: 'delta', text: 'Reading' }
    const close = Promise.withResolvers()
    const call = (name, args) => invoke(input.tools.find(tool => tool.name === name), args)
    opened.resolve({ close: close.resolve, search: () => call('history_search', { query: 'Itinerary' }),
      weather: city => call('weather', { city }) })
    yield { type: 'delta', text: await close.promise }
  })
  async function start() {
    await workspace.alarm()
    opened = Promise.withResolvers()
    const run = latest()
    const done = run.alarm()
    const stream = await Promise.race([opened.promise, done])
    assert.ok(stream, 'provider must open before the alarm finishes')
    return { ...stream, done, assignment: run.ctx.storage.kv.get('assignment') }
  }
  await request({ type: 'connect', target: { type: 'fixture' }, name: 'Sample' }, 'mcp')
  const connectionId = (await request()).mcp.connections[0].id
  await request({ type: 'grant', connectionId, botId: 'scout', tool: 'weather', mode: 'auto' }, 'mcp')
  const send = { type: 'message.send', threadId: 'scout', botId: 'scout' }
  const prior = await request({ ...send, text: 'Itinerary' })
  await request({ type: 'run.cancel', runId: prior.runs.at(-1).id })
  const sent = await request({ ...send, text: 'Trip' })
  const old = await start()
  // Keep DM membership and tool permissions valid so only the attempt can fence these RPCs.
  await request({ type: 'run.reassign', runId: sent.runs.at(-1).id, botId: 'scout' })
  const current = await start()
  assert.notEqual(old.assignment.attempt, current.assignment.attempt)
  const running = await request()
  assert.equal(running.runs.at(-1).status, 'running')
  assert.equal(running.runs.at(-1).text, 'Reading')
  assert.equal(await workspace.claim(old.assignment), null)
  await assert.rejects(old.search(), /Inactive assignment/)
  await assert.rejects(old.weather('Monterey'), /Inactive assignment/)
  now += 250 // let the late delta pass the Run's progress throttle
  old.close(' stale')
  await old.done
  assert.deepEqual(await request(), running)
  assert.match((await current.search()).result, /Itinerary/)
  const weather = await current.weather('Carmel')
  assert.match(weather.result, /Carmel/)
  current.close(` ${weather.result}`)
  await current.done
  const final = await request()
  assert.equal(final.runs.at(-1).status, 'completed')
  assert.deepEqual(final.mcp.requests.map(r => r.id), [weather.id])
  assert.deepEqual(final.messages.slice(sent.messages.length).map(m => m.text), [`Reading ${weather.result}`])
})

test('connect failure retries the same message; DM handoff receives only the prompt', async () => {
  const inputs = []
  const { request, workspace, latest } = setup(async function* (input) {
    inputs.push(input)
    if (inputs.length === 1) throw new Error('Connect ChatGPT to continue')
    yield { type: 'delta', text: 'Done' }
  })
  const attachment = { name: 'plan.txt', type: 'text/plain', data: btoa('private') }
  await request({ type: 'bot.update', botId: 'scout', name: 'Scout', instructions: 'Be brief', model: 'gpt-5' })
  const prior = await request({ type: 'message.send', threadId: 'scout', botId: 'scout', text: 'Private' })
  await request({ type: 'run.cancel', runId: prior.runs[0].id })
  const sent = await request({ type: 'message.send', threadId: 'scout', botId: 'scout', text: 'Trip', attachment })
  const runId = sent.runs.at(-1).id
  await workspace.alarm()
  await latest().alarm()
  assert.equal((await request()).runs.at(-1).code, 'connect')
  assert.deepEqual(inputs[0].history, [{ role: 'user', text: 'Private' }])
  assert.deepEqual(inputs[0].attachment, attachment)
  assert.equal(inputs[0].instructions, 'Be brief')
  assert.equal(inputs[0].model, 'gpt-5')
  await request({ type: 'run.retry', runId, clientId: 'retry' })
  await request({ type: 'run.reassign', runId, botId: 'writer' })
  await workspace.alarm()
  await latest().alarm()
  assert.equal(inputs[1].prompt, 'Trip')
  assert.equal(inputs[1].attachment, undefined)
  assert.deepEqual(inputs[1].history, [])
  assert.deepEqual(inputs[1].memories, [])
  assert.deepEqual(inputs[1].tools, [])
  const state = await request()
  assert.equal(state.runs.at(-1).code, undefined)
  assert.equal(state.messages.at(-1).replyTo, sent.messages.at(-1).id)
  await request({ type: 'message.send', threadId: 'scout', botId: 'scout', text: 'Continue' })
  await workspace.alarm()
  await latest().alarm()
  assert.deepEqual(inputs[2].history, [
    { role: 'user', text: 'Private' },
    { role: 'user', text: 'Trip' }, { role: 'assistant', bot: 'Writer', text: 'Done' },
  ])
})

test('group retry orders late replies by prompt and excludes later turns and private DMs', async () => {
  const inputs = []
  const { request, workspace, latest } = setup(async function* (input) {
    inputs.push(input)
    if (input.prompt === 'retry me' && !inputs.slice(0, -1).some(i => i.prompt === input.prompt)) throw new Error('offline')
    yield { type: 'delta', text: `reply to ${input.prompt}` }
  })
  const send = async (text, botId = 'scout', threadId = 'big-sur') => {
    await request({ type: 'message.send', threadId, botId, text })
    await workspace.alarm()
    return latest()
  }
  await (await send('private', 'scout', 'scout')).alarm()
  const slow = await send('first', 'writer')
  const fast = await send('second')
  await (await send('retry me')).alarm()
  const runId = (await request()).runs.at(-1).id
  await (await send('future')).alarm()
  await fast.alarm()
  await slow.alarm()
  await request({ type: 'run.retry', runId, clientId: 'retry' })
  await workspace.alarm()
  await latest().alarm()
  assert.equal(inputs.at(-1).prompt, 'retry me')
  assert.deepEqual(inputs.at(-1).memories, [])
  assert.deepEqual(inputs.at(-1).history, [
    { role: 'user', text: 'first' }, { role: 'assistant', bot: 'Writer', text: 'reply to first' },
    { role: 'user', text: 'second' }, { role: 'assistant', bot: 'Scout', text: 'reply to second' },
  ])
})

test('shared memory is separate from history and revocation removes it on the next claim', async () => {
  const inputs = []
  const { request, workspace, latest } = setup(async function* (input) {
    inputs.push(input)
    yield { type: 'delta', text: 'ok' }
  })
  const { memories } = await request()
  for (const type of ['memory.share', 'memory.revoke']) {
    await request({ type, memoryId: 'shortlist', botId: 'writer' })
    await request({ type: 'message.send', threadId: 'writer', botId: 'writer', text: 'check' })
    await workspace.alarm()
    await latest().alarm()
  }
  assert.deepEqual(inputs[0].memories, [memories.find(m => m.id === 'shortlist').text])
  assert.deepEqual(inputs[1].memories, [])
  assert.ok(!inputs[1].history.some(m => m.text === 'ok'))
  for (const input of inputs) assert.doesNotMatch(JSON.stringify(input.history), /shortlist|budget/)
})
