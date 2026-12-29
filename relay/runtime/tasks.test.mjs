import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import '../plugins/wasm-loader.mjs'

// Drive alarm delivery and RPC failures deterministically. Use the real Blood
// kernel, plugins, and fixture MCP manager; only replace the DO host and model.
const hooks = registerHooks({
  resolve(id, context, next) {
    if (id === 'cloudflare:workers' || id === '../provider/index') return { shortCircuit: true, url: `mock:${id}` }
    return next(/^(?:\.\.?\/)+[\w/-]+$/.test(id) ? `${id}.ts` : id, context)
  },
  load(url, context, next) {
    if (!url.startsWith('mock:')) return next(url, context)
    return { shortCircuit: true, format: 'module', source: url === 'mock:cloudflare:workers'
      ? 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } }'
      : 'export const providerFor = env => env.provider, readExecutor = () => null' }
  },
})
const { Workspace, Run } = await import('./tasks.ts')
const { contextFor, searchFor, summaryFor } = await import('../plugins/index.ts')
hooks.deregister()

function context() {
  const data = new Map()
  let alarm = null
  return { getWebSockets: () => [], waitUntil() {}, storage: {
    getAlarm: async () => alarm, setAlarm: async time => { alarm = time }, deleteAlarm: async () => { alarm = null },
    kv: {
      get: key => structuredClone(data.get(key)), put: (key, value) => data.set(key, structuredClone(value)),
      delete: key => data.delete(key), list: ({ prefix }) => structuredClone([...data].filter(([key]) => key.startsWith(prefix))),
    },
  } }
}

function setup(stream) {
  const attempts = new Map()
  const env = { RELAY_FIXTURES: '1', provider: { events: ['delta', 'pack.create', 'approval'], stream },
    WORKSPACES: { getByName: () => workspace }, RUNS: { getByName(id) {
      if (!attempts.has(id)) attempts.set(id, new Run(context(), env))
      return attempts.get(id)
    } } }
  const workspace = new Workspace(context(), env)
  const request = async (body, path = 'command', status = 200) => {
    const response = await workspace.fetch(new Request(`https://relay.test/api/${path}`, body && { method: 'POST', body: JSON.stringify(body) }))
    assert.equal(response.status, status)
    return response.json()
  }
  return { workspace, request, latest: () => [...attempts.values()].at(-1) }
}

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
