import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { host, legacyHost } from './world-host.mjs'
import { syntheticUpstream } from '../provider/upstream.mjs'
import { load } from '../client/web/view.mjs'

const client = await load(await Bun.file(resolve(import.meta.dirname, '../client/dist/view.wasm')).arrayBuffer())
const previousRoot = process.env.PHASE14_RUNTIME
const oldClient = previousRoot && await load(await Bun.file(resolve(previousRoot, '../client/dist/view.wasm')).arrayBuffer())

const send = { type: 'message.send', threadId: 'scout', botId: 'scout', text: 'Trip', clientId: 'phone' }
const create = { type: 'bot.create', name: 'Guide' }
// Captured on the Phase 14 Worker with Blood 0.0.26, before registering
// a push device or connecting MCP for the storage image. Never rebase on a candidate.
const baseline = await Bun.file(`${import.meta.dirname}/phase14.json`).json()
// JSON drops this own property; Durable Object structured clone preserves it.
baseline.current.rows['message:0'].attachment = undefined

// Compare full JSON values without depending on object property order. Array
// order matters. Keep the timeline readable alongside the snapshot fingerprints.
function fingerprint(value) {
  const json = JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
  return new Bun.CryptoHasher('sha256').update(json).digest('hex')
}

// Translate only the intentional presentation changes on the frozen side.
// Compare full rows, including command payloads and their display order.
function redesigned(input) {
  const screen = oldClient(input)
  for (const bot of screen.bots) bot.avatar = ''
  for (const thread of screen.inbox) if (!thread.activity) thread.detail = ''
  const rows = screen.rows
  if (input.page === 'chat' && rows[0]?.kind === 'heading' && rows[0].title === `Start a conversation with ${screen.title}`) rows.shift()
  if (input.page === 'connections') {
    if (input.state.mcp.connections.length) Object.assign(rows[0], { title: 'Connected', detail: '' })
    else rows.shift()
  }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (row.kind === 'manage') row.detail = row.detail.split(' · ')[0]
    if (row.kind === 'setup') row.title = 'Add connection'
    if (row.action.type === 'run.cancel') row.title = 'Stop'
    if (row.kind === 'mcp' && row.action.approve === true) {
      row.title = 'Approve once'
      assert.equal(rows[i + 1].action.approve, false)
      rows.splice(i, 2, rows[i + 1], row)
      i++
    }
  }
  return screen
}

async function schedule() {
  const upstream = syntheticUpstream('chatgpt', [
    { hold: 'model', prompt: 'Trip', tool: 'Notes / post_note', id: 'post', args: '{"text":"Trip"}' },
    { callId: 'post', echo: true },
  ])
  using world = legacyHost(upstream, {}, [])
  const socket = await world.request('events', undefined, 101, { upgrade: 'websocket' })
  let index = 0
  async function step(name, action, status = 200, path = 'command') {
    const local = typeof action === 'function'
    const reply = local ? await action() : await world.request(path, action, status)
    const state = await world.request('state')
    if (oldClient) {
      for (const page of ['chat', 'approvals', 'connections']) {
        const input = { state, page, thread: send.threadId }
        assert.deepEqual(client(input), redesigned(input), `${name}: ${page}`)
      }
    }
    if (!local && status === 200 && path === 'command') assert.deepEqual(reply, state, name)
    const alarms = await Promise.all([world.inbox, ...world.runContexts].map(ctx => ctx.storage.getAlarm()))
    assert.deepEqual({ name, status: local ? null : status, revision: state.revision, runs: state.runs.map(r => r.status),
      messages: state.messages.map(m => m.id), state: fingerprint(state),
      attempts: state.runs.map(run => world.inbox.storage.kv.get(run.id).attempt),
      result: local || status !== 200 ? reply ?? null : path === 'command' ? 'snapshot' : fingerprint(reply),
      frames: socket.frames.splice(0), alarms, calls: upstream.calls, pushes: world.pushes }, baseline.steps[index++], name)
    return state
  }
  await step('create', create)
  await step('restore', world.restart)
  await step('invalid recipient', { ...send, botId: 'writer' }, 400)
  await step('send, drop response', async () => {
    const response = await world.exchange('/api/command', send)
    assert.equal(response.status, 200)
    await response.body.cancel()
  })
  const snapshot = world.inbox.storage.snapshot()
  const queued = await step('restart', world.restart)
  await step('redeliver', send)
  await step('conflict', { ...send, text: 'changed' }, 409)
  const runId = queued.runs[0].id
  const obsolete = snapshot.data.get(runId)
  await step('cancel', { type: 'run.cancel', runId })
  const retry = { type: 'run.retry', runId, clientId: 'desktop' }
  await step('retry', retry)
  await step('duplicate retry', retry)
  await step('register push', { installation: world.uuid(), token: 'aa'.repeat(32) }, 204, 'notifications')
  const connected = await step('connect', upstream.server, 200, 'mcp')
  const connectionId = connected.mcp.connections[0].id
  await step('ask', { type: 'grant', connectionId, botId: 'scout', tool: 'post_note', mode: 'ask' }, 200, 'mcp')
  await step('dispatch', world.tick)
  const model = world.tick()
  const running = await step('claim', () => Promise.race([upstream.held('model'), model]))
  assert.equal(running.runs[0].status, 'running')
  const late = await step('obsolete completion', () => world.workspace.finish(obsolete, { text: 'obsolete', failed: false }, false))
  assert.deepEqual(late, running)
  upstream.release('model')
  const waiting = await step('request approval', () => model)
  assert.equal(waiting.runs[0].status, 'waiting')
  assert.ok(!upstream.calls.includes('tools/call'))
  await step('restore approval', world.restart)
  await step('approve', { type: 'decide', requestId: waiting.runs[0].requestId, approve: true }, 200, 'mcp')
  await step('resume', world.tick)
  const final = await step('publish', world.tick)
  assert.equal(final.runs[0].status, 'completed')
  assert.equal(upstream.calls.filter(call => call === 'tools/call').length, 1)
  upstream.assertDone()
  await step('reopen', world.restart)
  assert.deepEqual(await step('drain alarm', world.tick), final)
  assert.equal(await world.tick(), false)
  assert.equal(world.pushes, 1)
  assert.equal(index, baseline.steps.length)
  return { rows: Object.fromEntries(snapshot.data), alarm: snapshot.alarm }
}

async function reopen(open, { rows, alarm }) {
  using world = open({}, {}, [], {}, { inbox: { data: new Map(Object.entries(rows)), alarm }, runs: new Map() })
  const state = await world.request('state')
  assert.deepEqual(await world.request('command', send), state)
  assert.equal(await world.tick(), true)
  const assignment = world.runContexts[0].storage.kv.get('assignment')
  assert.deepEqual(assignment, rows[state.runs[0].id])
  await world.workspace.claim(assignment)
  const running = await world.request('state')
  assert.equal(running.runs[0].status, 'running')
  return [fingerprint(state), fingerprint(running)]
}

// Instrument just the measured request. Count ABI span lengths once per
// crossing, not allocations inside the JS engine or suspended JSPI imports.
async function profile(queued, command) {
  using world = legacyHost({}, {}, [])
  await world.request('state')
  for (let i = 0; i < queued; i++) await world.request('command', { ...send, clientId: `queue-${i}` })
  const stats = { queued, imports: 0, constructors: 0, materializations: 0, afterBroadcast: 0, toKernel: 0, fromKernel: 0,
    historyRows: 0, historyJSON: 0, checkpointBytes: 0 }
  const kv = world.inbox.storage.kv
  const { list, get, put } = kv
  const written = []
  kv.put = (key, value) => {
    if (key.startsWith('run:')) written.push(key)
    return put(key, value)
  }
  kv.list = options => {
    const rows = list(options)
    if (['message:', 'run:'].includes(options.prefix)) {
      stats.historyRows += rows.size
      stats.historyJSON += Buffer.byteLength(JSON.stringify([...rows]))
    }
    return rows
  }
  kv.get = key => {
    const value = get(key)
    if (key.startsWith('ws:actor:') && typeof value === 'string') stats.checkpointBytes += Buffer.byteLength(value)
    return value
  }
  let broadcast = false
  const Instance = WebAssembly.Instance
  WebAssembly.Instance = new Proxy(Instance, { construct(target, [module, imports]) {
    const env = imports?.env
    if (env) for (const [name, fn] of Object.entries(env)) {
      if (typeof fn !== 'function') continue
      env[name] = (...args) => {
        stats.imports++
        if (name === 'cf_object' || name === 'cf_array') stats.constructors++
        if (['cf_sync_parse', 'cf_sync_clone', 'cf_sync_fromEntries'].includes(name)) stats.materializations++
        if (broadcast) stats.afterBroadcast++
        if (name === 'cf_sync_socket_broadcast') broadcast = true
        if (name === 'cf_read') stats.toKernel += args[2]
        if (name === 'cf_string') stats.fromKernel += args[1]
        if (['cf_get', 'cf_set', 'cf_remove'].includes(name)) stats.fromKernel += args[2]
        return fn(...args)
      }
    }
    return new target(module, imports)
  } })
  try {
    const response = await world.exchange('/api/command', command)
    assert.equal(response.status, 200)
    assert.deepEqual(written, command === send ? [`run:${queued}`] : [])
    stats.responseBytes = (await response.arrayBuffer()).byteLength
    assert.ok(stats.imports > 0)
    return stats
  } finally { WebAssembly.Instance = Instance }
}

async function attachmentReplay(open) {
  using world = open({}, {}, [])
  const attachment = { name: 'plan.txt', type: 'text/plain', data: 'YQ==' }
  const command = { ...send, attachment, text: '😀'.repeat(8000) }
  await world.request('command', { ...command, text: command.text + 'x' }, 400)
  await world.request('command', { ...command, attachment: { ...attachment, data: 'YR==' } }, 400)
  const accepted = await world.request('command', command)
  assert.equal(accepted.runs.length, 1)
  await world.restart()
  assert.deepEqual(await world.request('command', command), accepted)
  await world.request('command', { ...command, attachment: { ...attachment, data: 'Yg==' } }, 409)
  assert.deepEqual(await world.request('state'), accepted)
  return fingerprint(accepted)
}

const attachmentState = await attachmentReplay(legacyHost)
const current = await schedule()
assert.deepEqual(await reopen(host, baseline.current), baseline.restored)
assert.deepEqual(current, baseline.current)
console.log(`Phase 14: ${baseline.steps.length} observations, queued workspace restored and claimed`)
// Point this at a separately built Phase 14 relay/runtime for the rollback check.
if (previousRoot) {
  const previous = await import(resolve(previousRoot, 'world-host.mjs'))
  assert.notEqual(previous.host, host)
  assert.equal(await attachmentReplay(previous.host), attachmentState)
  assert.deepEqual(await reopen(previous.host, current), baseline.restored)
  console.log('Phase 14 Worker reopened current workspace; both clients rendered matching projections')
}
for (const command of [create, send]) {
  for (const queued of [0, 8, 32]) console.log(command.type, JSON.stringify(await profile(queued, command)))
}
