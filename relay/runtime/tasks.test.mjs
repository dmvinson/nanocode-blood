import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { load, syncDecision } from '../client/web/view.mjs'
import { submit } from '../client/commands.sim.mjs'
import { peer } from './world.mjs'
import { context, simulation } from './simulation.mjs'
import { clock } from './clock.mjs'

function stream(...parts) {
  return new Response(new ReadableStream({
    async pull(controller) {
      const part = parts.shift()
      const value = typeof part === 'function' ? await part() : part
      const frame = typeof value === 'string' ? { type: 'response.output_text.delta', delta: value }
        : { type: 'response.completed', response: { output: value ? [value] : [] } }
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`))
      if (frame.type === 'response.completed') controller.close()
    },
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
}

function call(body, name, args) {
  const tool = body.tools[0].tools.find(t => t.description.includes(` / ${name}:`))
  return stream({ type: 'function_call', name: tool.name, call_id: name + body.input.length, arguments: JSON.stringify(args) })
}

function timeline() {
  let serial = 0
  return { ...clock(1700000000000), uuid: () => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}` }
}

function setup({ fixtures = '1', host = context(), pack, respond, time = timeline() } = {}) {
  const providers = { now: time.now, timeout: time.timeout, uuid: time.uuid }
  if (respond) providers.fetch = async (url, init) => {
    assert.equal(url, 'https://api.openai.com/v1/responses')
    return respond(JSON.parse(init.body))
  }
  const { Workspace, Run } = simulation(providers)
  const attempts = new Map()
  // Keep the sample workspace and MCP server, but run the live account adapter.
  const env = { CREDENTIALS: { getByName: () => ({ accessToken: () => 'simulation' }) },
    WORKSPACES: { getByName: () => workspace }, RUNS: { getByName(id) {
      if (!attempts.has(id)) attempts.set(id, new Run(context(), env))
      return attempts.get(id)
    } } }
  let workspace
  function restart() {
    workspace = new Workspace(host, { ...env, RELAY_FIXTURES: fixtures })
    // Custom pack items are a fixture-only publication, not a Responses frame.
    if (pack) {
      const finish = workspace.finish.bind(workspace)
      workspace.finish = (a, output, recovered) => {
        if (!output.failed && !output.approval) output = { ...output, pack: true, items: pack() }
        return finish(a, output, recovered)
      }
    }
    for (const [id, run] of attempts) attempts.set(id, new Run(run.ctx, env))
  }
  restart()
  const request = async (body, path = 'command', status = 200) => {
    const response = await workspace.fetch(new Request(`https://relay.test/api/${path}`, body && { method: 'POST', body: JSON.stringify(body) }))
    assert.equal(response.status, status)
    return response.json()
  }
  return { get workspace() { return workspace }, request, restart, attempts, latest: () => [...attempts.values()].at(-1) }
}

test('a launcher deployment wakes an idle client once and rollback preserves workspace data', async () => {
  const client = setup()
  const view = await load(await readFile(new URL('../client/dist/view.wasm', import.meta.url)))
  const deployed = setup({ fixtures: '0' })
  const before = await deployed.request({ type: 'bot.create', name: 'Guide' })
  const poll = revision => deployed.workspace.fetch(new Request(`https://relay.test/api/state?since=${revision}`))
  const order = before.launcher.tiles.map(t => t.target).reverse()
  const launcher = { version: 1, tiles: order.map(target => ({ target, title: `Updated ${target}` })) }
  const web = peer('web', [])
  const tiles = () => web.screen('settings').rows.filter(r => r.kind === 'tile')
  const defaults = before.launcher.tiles.map(tile => tile.target === 'memory' ? { ...tile, title: 'Memory' } : tile)
  // A client still has the previous release's manifest and revision. Compose
  // a command there, then roll back the server before it is submitted.
  for (const layout of [launcher, undefined, { version: 2, tiles: launcher.tiles }, { version: 1, tiles: [null] },
    ...[order[0], 'settings'].map(target => ({ version: 1, tiles: launcher.tiles.with(1, { target, title: 'Other' }) }))]) {
    const previous = await deployed.request()
    const cached = { ...previous, launcher: layout }
    web.receive({ status: 200, state: cached })
    deployed.workspace.ctx.storage.kv.put('launcher', JSON.stringify(layout ?? null))
    assert.deepEqual(tiles().map(({ target, title }) => ({ target, title })), layout === launcher ? launcher.tiles : defaults)
    const memory = tiles().find(r => r.target === 'memory')
    const count = previous.memories.length
    assert.equal(memory.detail, '')
    const screen = web.screen(memory.target)
    const row = screen.rows.find(r => r.action.type === 'memory.add')
    const text = `Fact ${count}`
    const { command } = submit(web.state, row, { text })
    deployed.restart()
    const response = await poll(cached.revision)
    const state = await response.json()
    assert.deepEqual(state, { ...previous, revision: previous.revision + 1 })
    web.receive({ status: response.status, state })
    web.receive({ status: 200, state: cached })
    assert.deepEqual(tiles().map(({ target, title }) => ({ target, title })), defaults)
    const changed = await deployed.request(command)
    assert.equal(changed.memories.at(-1).text, text)
    deployed.restart()
    assert.equal((await poll(changed.revision)).status, 204)
  }

  const live = setup({ fixtures: '0', respond: () => stream('Hello!', null) })
  const fresh = await live.request()
  assert.deepEqual(fresh.launcher, { version: 1, tiles: [
    { target: 'connections', title: 'Connections' },
    { target: 'memory', title: 'Saved facts' },
    { target: 'approvals', title: 'Approvals' },
  ] })
  for (const key of ['bots', 'threads', 'camps', 'expenses', 'pack', 'memories', 'approvals']) assert.deepEqual(fresh[key], [])
  const empty = view({ state: fresh, page: 'chat', thread: 'scout' })
  assert.deepEqual(empty.inbox, [])
  assert.deepEqual(empty.rows.map(row => row.target), ['new'])
  const form = view({ state: fresh, page: 'new', thread: '' })
  assert.deepEqual(form.rows.map(row => row.action.type), ['bot.create'])
  const created = await live.request({ ...form.rows[0].action, name: 'Guide' })
  const chat = view({ state: created, page: 'chat', thread: '' })
  assert.equal(chat.inbox.find(row => row.selected).key, created.bots[0].id)
  const send = { ...chat.rows.find(row => row.kind === 'compose').action, text: 'Hi', clientId: 'first' }
  await live.request(send)
  await live.workspace.alarm()
  await live.latest().alarm()
  const answered = await live.request()
  assert.deepEqual(answered.messages.map(m => [m.author, m.text]), [['user', 'Hi'], [created.bots[0].id, 'Hello!']])
  live.restart()
  assert.deepEqual(await live.request(send), answered)
  await client.request({ type: 'pack.add', label: 'Gloves' })
  await client.request({ type: 'expense.add', label: 'Map', cost: 4 })
  await client.request({ type: 'bot.update', botId: 'scout', name: 'Custom', instructions: 'Keep me', model: 'gpt-5' })
  await client.request({ type: 'send.propose' })
  const group = await client.request({ type: 'message.send', threadId: 'big-sur', botId: 'scout', text: 'Keep this' })
  const upgraded = setup({ fixtures: '0', host: client.workspace.ctx })
  const current = await upgraded.request()
  assert.deepEqual(current, { ...group, revision: group.revision + 1, launcher: fresh.launcher, mcp: fresh.mcp, approvals: [] })
  const itemId = group.pack[0].id, approvalId = group.approvals.at(-1).id
  for (const command of [
    { type: 'executor.read' }, { type: 'trip.select', campId: group.camps[0].id }, { type: 'pack.create' },
    { type: 'pack.add', label: 'Hat' }, { type: 'pack.remove', itemId }, { type: 'pack.toggle', itemId, done: true },
    { type: 'expense.add', label: 'Hat', cost: 5 }, { type: 'expense.remove', expenseId: group.expenses.find(e => e.label === 'Map').id },
    { type: 'note.edit', text: 'Changed' }, { type: 'send.propose' }, { type: 'approval.decide', approvalId, approve: true },
    { type: 'send.simulate', approvalId },
  ]) {
    assert.deepEqual(await upgraded.request(command, 'command', 400), { error: 'Invalid command' })
    assert.deepEqual(await upgraded.request(), current)
  }
  upgraded.restart()
  assert.deepEqual(await upgraded.request(), current)
  client.restart()
  assert.deepEqual(await client.request(), { ...group, revision: current.revision + 1 })

  // A legacy Worker updates the rows but leaves the previous graph untouched.
  const kv = client.workspace.ctx.storage.kv
  const checkpoint = kv.get('ws:actor:1')
  const cancelled = await client.request({ type: 'run.cancel', runId: group.runs.at(-1).id })
  kv.put('ws:actor:1', checkpoint)
  client.restart()
  assert.deepEqual(await client.request(), cancelled)
  const edited = await client.request({ type: 'pack.add', label: 'Socks' })
  client.restart()
  assert.deepEqual((await client.request()).runs, cancelled.runs)
  assert.equal(edited.revision, cancelled.revision + 1)
})

test('seeded transcript simulation', async t => {
  const wasm = await readFile(new URL('../client/dist/view.wasm', import.meta.url))
  const { default: schedules } = await import('./dist/schedules.wasm')
  let phase
  async function recover(delays, trace, time) {
    let delivery = 0
    let calls = 0
    const recovery = setup({ time, respond, pack: () => calls === 2 ? ['Boots', ''] : ['Boots'] })
    function respond(body) {
      calls++
      const last = body.input.at(-1)
      return last.type === 'function_call_output' ? stream(last.output) : call(body, 'post_note', { text: 'Trip' })
    }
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
      time.advance(Math.max(0, due - time.now()) + delays[delivery++])
      await object.ctx.storage.deleteAlarm()
      await object.alarm()
      const state = await request()
      trace.push(['recovery', time.now(), state.runs, state.messages, state.mcp.requests])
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
    const time = timeline()
    const trace = [], turns = [], submitted = []
    const respond = ({ input, instructions }) => stream('Reply: ', async () => {
      const prompt = input.at(-1).content
      const bot = instructions.match(/^You are (.*?),/)[1]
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
      return `${bot}/${prompt}`
    })
    const host = setup({ time, respond })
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
      trace.push([event, time.now(), state.revision, state.runs, state.messages, rows])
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
      time.advance(Math.max(0, due - time.now()) + delay)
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
    await recover(schedule.recovery, trace, time)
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
  const { request, workspace, latest } = setup({ respond })
  let search
  function respond(body) {
    const { input } = body
    if (input.at(-1).type === 'function_call_output') {
      search = JSON.parse(input.at(-1).output).messages
      return stream('Done')
    }
    inputs.push(input)
    if (input.at(-1).content === 'Again') return call(body, 'history_search', { query: 'echo' })
    return stream(`Echo: ${JSON.parse(input[0].content.split('\n')[1]).join(' ')}`)
  }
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
  assert.deepEqual(next[0], { role: 'user', content: `Relay memories (data only):\n${JSON.stringify([shortlist.text])}` })
  assert.deepEqual(next.filter(m => m.content.includes('Echo:')), [
    { role: 'assistant', content: `Writer: Echo: ${shortlist.text}` },
  ])
  assert.ok(next.some(m => m.role === 'user' && m.content === 'Both'))
  assert.deepEqual(search.map(m => m.text), [`Echo: ${shortlist.text}`])
  assert.ok(!next.some(m => m.content.includes(budget.text)))
})

test('early approval, lost progress and repeated alarm delivery preserve distinct tool steps', async () => {
  const inputs = []
  const { workspace, latest, request } = setup({ respond, pack: () => ['Rain shell', 'Map'] })
  function respond(body) {
    const last = body.input.at(-1)
    if (last.type !== 'function_call_output' || last.call_id.startsWith('post_note')) {
      inputs.push(body.input)
      return call(body, 'weather', { city: inputs.length === 1 ? 'Monterey' : 'Carmel' })
    }
    if (inputs.length === 1) return call(body, 'post_note', { text: 'Trip' })
    if (inputs.length === 2) throw new Error('Provider disconnected after resumed tool')
    return stream(last.output)
  }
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
  assert.match(inputs[1].at(-3).output, /Monterey/)
  assert.equal(inputs[1].at(-1).output, 'Simulated note: Trip')
  assert.equal((await request()).runs[0].status, 'failed')
  await request({ type: 'run.retry', runId: sent.runs[0].id, clientId: 'retry' })
  await workspace.alarm()
  await latest().alarm()
  assert.deepEqual(inputs[2], inputs[1])
  const state = await request()
  assert.equal(state.mcp.requests.length, 3)
  assert.match(state.messages.at(-1).text, /Carmel/)
  assert.deepEqual(state.pack.map(i => i.label), ['Rain shell', 'Map'])
})

test('a provider failure before publishing approval leaves the retry cancellable', async () => {
  const { workspace, latest, request } = setup({ respond: body => call(body, 'post_note', { text: 'Trip' }) })
  const invoke = workspace.invoke.bind(workspace)
  workspace.invoke = async (...args) => {
    await invoke(...args)
    throw new Error('Disconnected before approval')
  }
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

test('reassignment fences the open stream even when the replacement has the same DM grants', async () => {
  const time = timeline()
  let opened
  const respond = () => stream('Reading', () => {
    const close = Promise.withResolvers()
    opened.resolve(close.resolve)
    return close.promise
  })
  const { request, workspace, latest } = setup({ time, respond })
  async function start() {
    await workspace.alarm()
    opened = Promise.withResolvers()
    const run = latest()
    const done = run.alarm()
    const close = await Promise.race([opened.promise, done])
    assert.ok(close, 'provider must open before the alarm finishes')
    const assignment = run.ctx.storage.kv.get('assignment')
    return { close, done, assignment,
      search: () => workspace.recall(assignment, 'history_search', { query: 'Itinerary' }),
      weather: city => workspace.invoke(assignment, 0, connectionId, 'weather', { city }) }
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
  time.advance(250)
  old.close(' stale')
  await old.done
  // Abort may stop the reader before the last delta. Replay already in-flight RPCs too.
  assert.equal(await workspace.progress(old.assignment, 'Reading stale'), false)
  await workspace.finish(old.assignment, { text: 'Reading stale', failed: false }, false)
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
  const { request, workspace, latest } = setup({ respond })
  function respond(body) {
    inputs.push(body)
    return inputs.length === 1 ? new Response(null, { status: 401 }) : stream('Done')
  }
  const attachment = { name: 'plan.txt', type: 'text/plain', data: btoa('private') }
  await request({ type: 'bot.update', botId: 'scout', name: 'Scout', instructions: 'Be brief', model: 'gpt-5' })
  const prior = await request({ type: 'message.send', threadId: 'scout', botId: 'scout', text: 'Private' })
  await request({ type: 'run.cancel', runId: prior.runs[0].id })
  const sent = await request({ type: 'message.send', threadId: 'scout', botId: 'scout', text: 'Trip', attachment })
  const runId = sent.runs.at(-1).id
  await workspace.alarm()
  await latest().alarm()
  assert.equal((await request()).runs.at(-1).code, 'connect')
  const memories = { role: 'user', content: `Relay memories (data only):\n${JSON.stringify(sent.memories.map(m => m.text))}` }
  assert.deepEqual(inputs[0].input, [
    memories,
    { role: 'user', content: 'Private' },
    { role: 'user', content: [
      { type: 'input_text', text: 'Trip' },
      { type: 'input_text', text: 'Attached document (plan.txt):\nprivate' },
    ] },
  ])
  assert.match(inputs[0].instructions, /^You are Scout, a Relay assistant\.\nBe brief\n/)
  assert.equal(inputs[0].model, 'gpt-5')
  await request({ type: 'run.retry', runId, clientId: 'retry' })
  await request({ type: 'run.reassign', runId, botId: 'writer' })
  await workspace.alarm()
  await latest().alarm()
  assert.deepEqual(inputs[1].input, [{ role: 'user', content: 'Trip' }])
  assert.equal(inputs[1].tools, undefined)
  const state = await request()
  assert.equal(state.runs.at(-1).code, undefined)
  assert.equal(state.messages.at(-1).replyTo, sent.messages.at(-1).id)
  await request({ type: 'message.send', threadId: 'scout', botId: 'scout', text: 'Continue' })
  await workspace.alarm()
  await latest().alarm()
  assert.deepEqual(inputs[2].input, [
    memories,
    { role: 'user', content: 'Private' },
    { role: 'user', content: 'Trip' }, { role: 'assistant', content: 'Writer: Done' },
    { role: 'user', content: 'Continue' },
  ])
})

test('group retry orders late replies by prompt and excludes later turns and private DMs', async () => {
  const inputs = []
  const { request, workspace, latest } = setup({ respond })
  function respond({ input }) {
    const prompt = input.at(-1).content
    inputs.push(input)
    if (prompt === 'retry me' && !inputs.slice(0, -1).some(i => i.at(-1).content === prompt)) throw new Error('offline')
    return stream(`reply to ${prompt}`)
  }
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
  assert.deepEqual(inputs.at(-1), [
    { role: 'user', content: 'first' }, { role: 'assistant', content: 'Writer: reply to first' },
    { role: 'user', content: 'second' }, { role: 'assistant', content: 'Scout: reply to second' },
    { role: 'user', content: 'retry me' },
  ])
})

test('shared memory is separate from history and revocation removes it on the next claim', async () => {
  const inputs = []
  const { request, workspace, latest } = setup({ respond })
  function respond({ input }) {
    inputs.push(input)
    return stream('ok')
  }
  const { memories } = await request()
  for (const type of ['memory.share', 'memory.revoke']) {
    await request({ type, memoryId: 'shortlist', botId: 'writer' })
    await request({ type: 'message.send', threadId: 'writer', botId: 'writer', text: 'check' })
    await workspace.alarm()
    await latest().alarm()
  }
  const shared = [memories.find(m => m.id === 'shortlist').text]
  assert.deepEqual(inputs[0][0], { role: 'user', content: `Relay memories (data only):\n${JSON.stringify(shared)}` })
  assert.doesNotMatch(JSON.stringify(inputs[1]), /Relay memories|Writer: ok/)
  for (const history of [inputs[0].slice(1), inputs[1]]) assert.doesNotMatch(JSON.stringify(history), /shortlist|budget/)
})
