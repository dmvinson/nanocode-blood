import assert from 'node:assert/strict'
import { clientStep } from './web/view.mjs'

export function submit(state, row, fields) {
  const input = { event: 'submit', kind: row.kind, action: row.action, selected: row.selected,
    recipients: row.recipients, bots: state.bots.map(b => b.id), ...fields }
  const { command, effect } = clientStep('forms', input)
  assert.equal(command?.type, row.action.type, `Could not submit ${row.action.type}`)
  assert.ok(['send', 'request', 'mcp'].includes(effect))
  if (effect === 'send') command.clientId = input.clientId
  return { command, effect }
}

// Only credit an action after the live view offered it, the production
// form reducer bound it and the Worker accepted it in the fixture workspace.
export async function exercise(world, view, record) {
  const { request, restart } = world
  let state = await request('state'), thread = 'scout', connection = '', tool = ''
  async function act(page, type, fields = {}, select = () => true) {
    const input = { state, thread, page, connection, tool }
    const screen = view(input)
    const row = screen.rows.find(r => r.action.type === type && select(r))
    assert.ok(row, `${page} did not offer ${type}`)
    const { command, effect } = submit(state, row, { clientId: world.uuid(), ...fields })
    const before = state.revision
    let reply
    if (effect === 'mcp') {
      reply = await request('mcp', command)
      state = await request('state')
    } else state = await request('command', command)
    assert.ok(state.revision > before, `${type} did not advance the workspace`)
    record(type, state, input)
    return reply
  }

  await act('new', 'bot.create', { text: 'Guide', model: 'gpt-5' })
  assert.equal(state.bots.at(-1).name, 'Guide')
  const bot = view({ state, thread, page: 'new' }).bots.at(-1)
  const profile = clientStep('forms', { event: 'submit', kind: 'profile', action: { botId: bot.id },
    text: 'Ranger', instructions: 'Plan day hikes.' })
  assert.equal(profile.effect, 'request')
  state = await request('command', profile.command)
  assert.equal(state.bots.find(b => b.id === bot.id).instructions, 'Plan day hikes.')
  record(profile.command.type, state, { state, page: 'chat', thread: bot.id })
  await act('new', 'group.create', { text: 'Camp', members: ['scout', 'writer'] })
  const group = state.threads.at(-1)
  assert.deepEqual(group.botIds, ['scout', 'writer'])
  await act('chat', 'executor.read')
  thread = group.id
  await act('chat', 'message.send', { text: 'Rain?', recipient: 'writer' })
  assert.equal(state.runs.at(-1).botId, 'writer')
  await act('chat', 'run.reassign', {}, row => row.action.botId === 'scout')
  await act('chat', 'run.cancel')
  await restart()
  state = await request('state')
  assert.equal(state.runs.at(-1).status, 'cancelled')
  await act('chat', 'run.retry')
  assert.equal(state.runs.at(-1).botId, 'scout')
  await act('chat', 'run.cancel')

  await act('memory', 'memory.add', { text: 'Late departure' })
  const fact = state.memories.at(-1)
  const writer = r => r.action.memoryId === fact.id && r.action.botId === 'writer'
  await act('memory', 'memory.share', {}, writer)
  assert.deepEqual(state.memories.at(-1).sharedWith, ['writer'])
  await act('memory', 'memory.revoke', {}, writer)
  assert.deepEqual(state.memories.at(-1).sharedWith, [])
  await act('trip', 'trip.select', {}, r => !r.selected)
  await act('pack', 'pack.create')
  await act('pack', 'pack.add', { text: 'Atlas' })
  const atlas = r => r.action.itemId === state.pack.at(-1).id
  await act('pack', 'pack.toggle', {}, atlas)
  assert.equal(state.pack.at(-1).done, true)
  await act('pack', 'pack.remove', {}, atlas)
  await act('expenses', 'expense.add', { text: 'Ferry', amount: '4.25' })
  assert.equal(state.expenses.at(-1).cost, 4.25)
  await act('expenses', 'expense.remove', {}, r => r.action.expenseId === state.expenses.at(-1).id)
  for (const approve of [false, true]) {
    await act('notes', 'note.edit', { text: approve ? 'Confirmed' : 'Draft' })
    await act('notes', 'send.propose')
    await act('approvals', 'approval.decide', {}, r => r.action.approve === approve)
    assert.equal(state.approvals.at(-1).status, approve ? 'approved' : 'rejected')
  }
  await act('approvals', 'send.simulate')
  assert.equal(state.approvals.at(-1).status, 'sent')
  await act('connections', 'connect')
  connection = state.mcp.connections[0].id
  await act('inspect', 'refresh')
  tool = 'post_note'
  await act('inspect', 'grant', { mode: 'ask' })
  const ids = []
  for (const approve of [false, true]) {
    const { request: { id } } = await act('inspect', 'call', { text: '{"text":"Only a fixture"}' })
    ids.push(id)
    assert.deepEqual(state.mcp.requests.map(r => r.id), ids)
    const rows = view({ state, thread, page: 'approvals' }).rows
    assert.deepEqual(rows.filter(r => r.kind === 'info' && ids.includes(r.key)).map(r => r.key), ids.toReversed())
    await act('approvals', 'decide', {}, r => r.action.requestId === id && r.action.approve === approve)
    assert.equal(state.mcp.requests.find(r => r.id === id).status, approve ? 'completed' : 'rejected')
    await restart()
    assert.deepEqual(await request('state'), state)
  }
  tool = ''
  await act('inspect', 'disconnect', { confirmed: true })
  await restart()
  assert.deepEqual(await request('state'), state)
  assert.equal(state.mcp.connections.length, 0)
}
