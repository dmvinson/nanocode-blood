import assert from 'node:assert/strict'
import { syntheticUpstream } from '../provider/upstream.mjs'
import { legacyInbox } from '../runtime/simulation.mjs'
import { legacyHost } from '../runtime/world-host.mjs'
import { submit } from './commands.sim.mjs'

async function client(world, view, trace) {
  await world.drain()
  let state = await world.request('state')
  const refresh = async () => { state = await world.request('state') }
  function screen(thread = 'scout', page = 'chat', tool = '') {
    const result = view({ state, thread, page, tool, connection: state.mcp.connections[0]?.id ?? '' })
    trace.push(['screen', state.revision, thread, page, tool, result])
    return result
  }
  async function act(row, fields) {
    const { command, effect } = submit(state, row, { clientId: world.uuid(), ...fields })
    if (effect === 'mcp') {
      await world.request('mcp', command)
      await refresh()
    } else state = await world.request('command', command)
  }
  async function send(text, thread = 'scout') {
    await act(screen(thread).rows.find(r => r.kind === 'compose'), { text })
    return state.runs.at(-1)
  }
  async function settle() {
    while (await world.tick()) {}
    await refresh()
  }
  return { get state() { return state }, screen, act, send, refresh, settle }
}

export async function transcript(view, trace, seed) {
  const literal = 'inline ```js\n    ```\n```bad`info\n~~'
  const open = literal + '\n~~~ swift\tmeta\n\n📍\n    ~~~\n\n'
  const text = '📍 **Here**\r\n\r\n  ````md extra\r\n  ```js\n   <img>\n  ```\n~~~~\n````x\n\n`````\t\n~~~\n🙂\n~~~\rDone\n'
  const streams = [
    [literal, undefined],
    [open, [{ language: null, text: literal }, { language: 'swift', text: '\n📍\n    ~~~\n\n' }]],
    ['```\n```', [{ language: '', text: '' }]],
  ]
  const upstream = syntheticUpstream('chatgpt', [
    { chunks: ['Fast'] }, { status: 429 },
    ...streams.map(([chunk], i) => ({ chunks: [chunk, ' end'], hold: `stream-${i}`, after: 1 })),
    { chunks: [text] }, { status: 401 },
  ])
  using world = legacyHost(upstream, { delayMs: (seed >>> 0) % 100 }, trace)
  const c = await client(world, view, trace)
  const first = await c.send('First')
  const later = await c.send('Second')
  function controls(status) {
    const rows = c.screen().rows
    assert.equal(rows[0].key, first.messageId)
    assert.equal(rows[1].key, first.id)
    assert.equal(rows[1].title, `Scout · ${status}`)
    const end = rows.findIndex(r => r.key === later.messageId)
    assert.ok(end > 1)
    const actions = rows.slice(2, end)
    if (status === 'queued' || status === 'running') {
      assert.deepEqual(actions[0].action, { type: 'run.cancel', runId: first.id })
      assert.match(actions[1].title, /only this prompt to Writer/)
    } else assert.deepEqual(actions.map(r => r.action), [{ type: 'run.retry', runId: first.id }])
    return actions[0]
  }
  await c.act(controls('queued'))
  await c.settle()
  await c.act(controls('cancelled'))
  await c.settle()
  await c.act(controls('failed'))
  if (seed & 1) await world.restart()
  for (const [i, [chunk, blocks]] of streams.entries()) {
    const run = i ? await c.send(`Fence ${i}`) : first
    const running = c.settle()
    const barrier = `stream-${i}`
    await Promise.race([upstream.held(barrier), running.then(() => assert.fail('missed stream barrier'))])
    try {
      await c.refresh()
      if (!i) controls('running')
      const row = c.screen().rows.find(r => r.key === run.id)
      assert.equal(row.detail, chunk)
      assert.deepEqual(row.blocks, blocks)
    } finally {
      upstream.release(barrier)
      await running
    }
    if (!i) {
      const [prompt, second, fast, slow] = c.state.messages
      assert.deepEqual(c.screen().rows.map(r => r.key), [prompt.id, slow.id, second.id, fast.id, 'scout'])
      await migrate(view, trace, c.state.messages, first)
    }
  }
  const copy = await c.send(text)
  await c.settle()
  const { rows, inbox } = c.screen()
  assert.equal(rows.find(r => r.key === copy.messageId).blocks, undefined)
  assert.equal(inbox[0].blocks, undefined)
  assert.equal(inbox[0].detail, text)
  const answer = rows.at(-2)
  assert.equal(answer.detail, text)
  assert.deepEqual(answer.blocks, [
    { language: null, text: '📍 **Here**\n' },
    { language: 'md', text: '```js\n <img>\n```\n~~~~\n````x\n' },
    { language: '', text: '🙂' },
    { language: null, text: 'Done\n' },
  ])
  await c.send('Connect?', 'writer')
  await c.settle()
  assert.equal(c.screen('writer').rows[2].kind, 'connectChatGPT')
  upstream.assertDone()

  const create = (type, fields) => c.act(c.screen('scout', type === 'group.create' ? 'group' : 'new').rows.find(r => r.action.type === type), fields)
  await create('bot.create', { text: 'Outsider' })
  const groups = []
  for (const members of [['scout'], ['scout', 'writer']]) {
    await create('group.create', { text: `Group ${members.length}`, members })
    groups.push(c.state.threads.at(-1).id)
  }
  const turn = await c.send('Next')
  await c.send('Final', 'writer')
  const current = c.screen()
  assert.deepEqual(current.inbox.map(r => r.key), ['writer', 'scout', c.state.bots.at(-1).id, ...groups])
  assert.equal(current.inbox[0].detail, 'Final')
  assert.deepEqual(current.rows.filter(r => r.key && r.kind !== 'compose').map(r => r.key),
    [...rows.slice(0, -1).map(r => r.key), turn.messageId, turn.id])
  for (const [i, thread] of groups.entries()) {
    await c.send('Handoff', thread)
    assert.deepEqual(c.screen(thread).rows.filter(r => r.action.type === 'run.reassign').map(r => r.action.botId),
      i ? ['writer'] : [])
  }
  await approvals(view, trace, seed)
}

// Reopen the actual out-of-order conversation in the pre-KV inline format,
// including two old messages and a run without an assignment.
async function migrate(view, trace, messages, first) {
  const inbox = legacyInbox()
  const header = inbox.data.get('state')
  header.messages = structuredClone(messages)
  header.messages.push({ id: 'legacy', threadId: 'scout', author: 'scout', text: 'Legacy' },
    { id: 'orphan', threadId: 'scout', author: 'scout', text: 'Orphan', replyTo: 'missing' })
  header.runs = [{ ...first, status: 'completed' }, { id: 'old', threadId: 'scout', botId: 'scout', status: 'running', text: 'Partial' }]
  using world = legacyHost({}, {}, trace, {}, { inbox, runs: new Map() })
  const c = await client(world, view, trace)
  await world.restart()
  await c.refresh()
  const rows = c.screen().rows
  const [prompt, second, fast, slow] = messages
  assert.deepEqual(rows.slice(0, 7).map(r => r.key),
    [prompt.id, slow.id, second.id, fast.id, 'legacy', 'orphan', 'old'])
  assert.ok(!rows.some(r => r.key === first.id))
}

async function approvals(view, trace, seed) {
  const args = { nested: ['🌲', { more: 'x'.repeat(2048) }] }
  const upstream = syntheticUpstream('chatgpt', [
    { tool: 'Notes / post_note', id: 'post', args: JSON.stringify(args) },
  ])
  // Advertise an open argument schema and a separate read at the HTTP boundary.
  const schema = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
  const fetch = upstream.fetch
  upstream.fetch = async (...input) => {
    const reply = await fetch(...input)
    if (upstream.calls.at(-1) !== 'tools/list') return reply
    const body = await reply.json()
    body.result.tools[0].inputSchema = { type: 'object' }
    body.result.tools.push({ name: 'weather', description: 'Forecast', annotations: { readOnlyHint: true }, inputSchema: schema })
    return Response.json(body)
  }
  using world = legacyHost(upstream, {}, trace)
  const c = await client(world, view, trace)
  await world.request('mcp', upstream.server)
  await c.refresh()
  const connectionId = c.state.mcp.connections[0].id
  const inspect = (tool = 'post_note') => c.screen('scout', 'inspect', tool).rows
  const grant = (bot, mode) => c.act(inspect().find(r => r.kind === 'grant' && r.action.botId === bot), { mode })
  const call = (bot, payload) => c.act(inspect().find(r => r.kind === 'call' && r.action.botId === bot), { text: JSON.stringify(payload) })
  await grant('writer', 'ask')
  const write = inspect()
  assert.deepEqual(write.filter(r => r.kind === 'grant').map(r => [r.title, r.detail, r.selected]),
    [['Scout', 'off', false], ['Writer', 'ask', false]])
  assert.deepEqual(write.filter(r => r.kind === 'call').map(r => r.action),
    [{ type: 'call', connectionId, tool: 'post_note', botId: 'writer' }])
  const read = inspect('weather')
  assert.ok(!read.some(r => r.kind === 'call'))
  assert.ok(read.find(r => r.kind === 'grant').selected)
  assert.deepEqual(JSON.parse(read.find(r => r.kind === 'code').detail), schema)
  await c.act(read.find(r => r.kind === 'grant'), { mode: 'auto' })
  assert.equal(inspect('weather').find(r => r.kind === 'grant').detail, 'auto')
  await grant('scout', 'ask')
  await call('scout', { text: 'Unrelated' })
  const wrong = c.state.mcp.requests[0].id
  const run = await c.send('Post')
  await c.settle()
  upstream.assertDone()
  if (seed & 1) await world.restart()
  const later = await c.send('Later')
  const right = c.state.mcp.requests[1].id
  const decisions = requestId => [false, true].map(approve => ({ type: 'decide', requestId, approve }))
  const rows = c.screen().rows
  assert.equal(rows[0].key, run.messageId)
  assert.equal(rows[1].key, run.id)
  assert.equal(rows[1].title, 'Scout · waiting')
  assert.equal(rows[2].summary, 'Scout → Notes')
  assert.equal(rows[3].detail, JSON.stringify(args))
  assert.deepEqual(rows.filter(r => r.kind === 'mcp').map(r => r.action), decisions(right))
  assert.ok(!rows.some(r => r.key === wrong))
  assert.equal(rows[6].key, later.messageId)
  await grant('scout', 'off')
  assert.deepEqual(c.state.mcp.requests.map(r => r.status), ['invalidated', 'invalidated'])
  const invalid = c.screen().rows
  assert.equal(invalid[1].key, run.id)
  assert.equal(invalid[1].title, 'Scout · waiting')
  assert.ok(!invalid.some(r => r.kind === 'mcp' || r.key === right))
  assert.equal(invalid[2].key, later.messageId)

  const nested = { text: '🌲\n"Friday"', subtasks: [false, { qty: 3 }] }
  await call('writer', nested)
  const id = c.state.mcp.requests.at(-1).id
  const page = c.screen('scout', 'approvals')
  assert.equal(page.pending, 1)
  const pending = page.rows.filter(r => r.key === id)
  assert.equal(pending.find(r => r.kind === 'info').summary, 'Writer → Notes')
  assert.equal(pending.find(r => r.kind === 'code').detail, JSON.stringify(nested))
  assert.equal(pending.filter(r => r.action.type === 'decide').length, 2)
  assert.deepEqual(page.rows.filter(r => r.action.type === 'decide').map(r => r.action), decisions(id))
}
