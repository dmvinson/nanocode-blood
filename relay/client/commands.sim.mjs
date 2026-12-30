import assert from 'node:assert/strict'
import { clientStep } from './web/view.mjs'
import { syntheticUpstream } from '../provider/upstream.mjs'

export function submit(state, row, fields) {
  const input = { event: 'submit', kind: row.kind, action: row.action, selected: row.selected,
    recipients: row.recipients, bots: state.bots.map(b => b.id), ...fields }
  const { command, effect } = clientStep('forms', input)
  assert.equal(command?.type, row.action.type, `Could not submit ${row.action.type}`)
  assert.ok(['send', 'request', 'mcp'].includes(effect))
  if (effect === 'send') command.clientId = input.clientId
  return { command, effect }
}

export async function connect(world, view) {
  const state = await world.request('state')
  assert.ok(view({ state, page: 'connections', thread: 'scout' }).rows.some(r => r.kind === 'setup'))
  const { name, target } = syntheticUpstream().server
  const setup = clientStep('accounts', { event: 'setup', transport: target.type, auth: target.auth.type, present: true })
  assert.equal(setup.effect, 'connect')
  await world.request('mcp', { type: setup.effect, name, target: { type: setup.target, url: target.url,
    auth: { type: target.auth.type, [setup.field]: target.auth.token } } })
  return world.request('state')
}

// Only credit an action after the live view offered it, the production
// form reducer bound it and the Worker advanced the workspace.
export async function exercise(world, view, record) {
  const { request, restart } = world
  let state = await request('state'), thread = 'scout', connection = '', tool = ''
  async function act(page, type, fields = {}, select = () => true) {
    const input = { state, thread, page, connection, tool }
    const screen = view(input)
    const choices = screen.rows.filter(r => r.action.type === type)
    const row = choices.find(select)
    assert.ok(row, `${page} did not offer ${type}`)
    const { command, effect } = submit(state, row, { clientId: world.uuid(), ...fields })
    const before = state.revision
    let reply
    if (effect === 'mcp') {
      reply = await request('mcp', command)
      state = await request('state')
    } else state = await request('command', command)
    assert.ok(state.revision > before, `${type} did not advance the workspace`)
    record(type, state, { ...input, command, fields, effect, index: choices.indexOf(row) })
    return reply
  }

  assert.deepEqual(view({ state, thread, page: 'chat' }).rows.map(r => r.kind), ['compose'])
  assert.equal(view({ state, thread, page: 'new' }).bots[0].avatar, '')
  await act('new', 'bot.create', { text: 'Guide', avatar: '2' })
  assert.equal(state.bots.at(-1).name, 'Guide')
  assert.equal(state.bots.at(-1).avatar, '2')
  const bot = view({ state, thread, page: 'new' }).bots.at(-1)
  assert.equal(bot.avatar, '2')
  const fields = { text: 'Ranger', avatar: '5', instructions: 'Plan day hikes.' }
  const profile = clientStep('forms', { event: 'submit', kind: 'profile', action: { botId: bot.id }, ...fields })
  assert.equal(profile.effect, 'request')
  const edit = { state, page: 'chat', thread: bot.id, command: profile.command, fields, effect: profile.effect, index: 0 }
  state = await request('command', profile.command)
  assert.equal(state.bots.find(b => b.id === bot.id).instructions, 'Plan day hikes.')
  assert.equal(state.bots.find(b => b.id === bot.id).avatar, fields.avatar)
  record(profile.command.type, state, edit)
  assert.deepEqual(view({ state, page: 'chat', thread: bot.id }).bots.at(-1),
    { id: bot.id, name: fields.text, avatar: fields.avatar, instructions: fields.instructions, model: '' })
  await request('command', { ...profile.command, avatar: '7' }, 400)
  assert.deepEqual(await request('state'), state)
  // A pre-avatar client can still edit the profile without erasing the portrait.
  state = await request('command', { type: 'bot.update', botId: bot.id, name: fields.text, instructions: 'Plan hikes.', model: '' })
  assert.equal(state.bots.at(-1).avatar, fields.avatar)
  await act('group', 'group.create', { text: 'Camp', members: ['scout', 'writer'] })
  const group = state.threads.at(-1)
  assert.deepEqual(group.botIds, ['scout', 'writer'])
  thread = group.id
  assert.deepEqual(view({ state, thread, page: 'chat' }).rows.map(r => r.kind), ['compose'])
  await act('chat', 'message.send', { text: 'Rain?', recipient: 'writer' })
  assert.equal(state.runs.at(-1).botId, 'writer')
  await act('chat', 'run.reassign', {}, row => row.action.botId === 'scout')
  await act('chat', 'run.cancel')
  await restart()
  state = await request('state')
  assert.equal(state.bots.find(b => b.id === bot.id).avatar, fields.avatar)
  assert.equal(state.runs.at(-1).status, 'cancelled')
  await act('chat', 'run.retry')
  assert.equal(state.runs.at(-1).botId, 'scout')
  await act('chat', 'run.cancel')

  await act('memory', 'memory.add', { text: 'Late departure' })
  const fact = state.memories.at(-1)
  for (const room of state.threads)
    assert.ok(!JSON.stringify(view({ state, page: 'chat', thread: room.id })).includes(fact.text))
  const writer = r => r.action.memoryId === fact.id && r.action.botId === 'writer'
  await act('memory', 'memory.share', {}, writer)
  assert.deepEqual(state.memories.at(-1).sharedWith, ['writer'])
  await act('memory', 'memory.revoke', {}, writer)
  assert.deepEqual(state.memories.at(-1).sharedWith, [])
  state = await connect(world, view)
  connection = state.mcp.connections[0].id
  await act('inspect', 'refresh')
  tool = 'post_note'
  await act('inspect', 'grant', { mode: 'ask' })
  const ids = []
  for (const approve of [false, true]) {
    const { request: { id } } = await act('inspect', 'call', { text: '{"text":"Trip"}' })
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
