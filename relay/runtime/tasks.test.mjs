import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { load } from '../client/web/view.mjs'
import { Workspace, Run, context } from './simulation.mjs'

const { contextFor, searchFor, summaryFor } = await import('../plugins/index.ts')

function setup(stream) {
  const attempts = new Map()
  const env = { RELAY_FIXTURES: '1', provider: { events: ['delta', 'pack.create', 'approval'], stream },
    WORKSPACES: { getByName: () => workspace }, RUNS: { getByName(id) {
      if (!attempts.has(id)) attempts.set(id, new Run(context(), env))
      return attempts.get(id)
    } } }
  let workspace = new Workspace(context(), env)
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

test('seeded transcript simulation', async t => {
  const wasm = await readFile(new URL('../client/dist/view.wasm', import.meta.url))
  let now, serial
  t.mock.method(Date, 'now', () => now)
  t.mock.method(crypto, 'randomUUID', () => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`)
  async function recover(pick, trace) {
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
      const due = await object.ctx.storage.getAlarm()
      assert.notEqual(due, null)
      now = Math.max(now, due) + pick(500)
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
  }
  async function simulate(seed) {
    const view = await load(wasm)
    now = 1700000000000
    serial = 0
    let rng = seed
    const pick = n => Math.floor(((rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0) / 2 ** 32) * n)
    const trace = [], turns = []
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
      const { rows } = view({ state, page: 'chat', thread: 'scout' })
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
    for (const fault of ['cancel', 'reassign', 'fail', null]) {
      const text = `turn-${turns.length}`
      const send = { type: 'message.send', clientId: text, text, threadId: 'scout', botId: 'scout' }
      await host.request(send) // lose acknowledgment, retry after eviction
      host.restart()
      const state = await host.request(send)
      turns.push({ text, id: state.runs.at(-1).id, author: 'scout', fault, expected: 'queued', calls: 0 })
      await check('resend')
      if (pick(2)) await host.workspace.alarm()
    }
    for (let step = 0; step < 40; step++) {
      if (pick(2)) host.restart()
      const pending = []
      for (const object of [host.workspace, ...host.attempts.values()]) {
        const due = await object.ctx.storage.getAlarm()
        if (due !== null) pending.push({ object, due })
      }
      if (!pending.length) break
      const { object, due } = pending[pick(pending.length)]
      now = Math.max(now, due) + pick(500)
      await object.ctx.storage.deleteAlarm()
      await object.alarm()
      const state = await check('alarm')
      if (pick(2)) {
        await object.alarm()
        await check('duplicate')
      }
      for (const run of state.runs.filter(r => ['failed', 'cancelled'].includes(r.status))) {
        const retry = { type: 'run.retry', runId: run.id, clientId: `retry-${run.id}` }
        turns.find(turn => turn.id === run.id).expected = 'queued'
        await host.request(retry)
        await host.request(retry)
        await check('retry')
      }
    }
    const final = await check('settled')
    assert.deepEqual(final.runs.map(r => r.status), Array(4).fill('completed'))
    assert.deepEqual(turns.map(turn => turn.calls), [2, 2, 2, 1])
    await recover(pick, trace)
    return trace
  }
  const seeds = process.env.RELAY_SEED === undefined ? Array.from({ length: 16 }, (_, i) => i + 1) : [Number(process.env.RELAY_SEED)]
  for (const seed of seeds) {
    assert.ok(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff)
    try { assert.deepEqual(await simulate(seed), await simulate(seed)) }
    catch (error) {
      t.diagnostic(`Replay: RELAY_SEED=${seed} npm run simulate`)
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
