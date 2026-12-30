import assert from 'node:assert/strict'
import { connect } from './commands.sim.mjs'

export async function journey(step, view, world, seed) {
  let state = await world.request('state'), thread = 'scout', connection = '', tool = ''
  const screen = page => view({ state, page, thread, connection, tool, botId: thread })
  function row(page, type, select = () => true) {
    const found = screen(page).rows.find(r => r.action.type === type && select(r))
    assert.ok(found, `${page} must offer ${type}`)
    const { kind, action, selected, recipients, detail } = found
    return { kind, action, selected, recipients, detail }
  }
  function submit(input, want = 'request') {
    const result = step({ event: 'submit', ...input }, want)
    if (want === 'none') assert.equal(result.command, undefined)
    else assert.equal(result.command.type, input.kind === 'profile' ? 'bot.update' : input.action.type)
    return result
  }
  async function apply(input, want = 'request', attachment) {
    const { command } = submit(input, want)
    if (want === 'mcp') {
      await world.request('mcp', command)
      state = await world.request('state')
    } else if (want === 'send') {
      const send = { ...command, clientId: world.uuid(), attachment }
      // Lose the reply to one send, then retry against the reopened workspace.
      if (!!attachment === odd) {
        await world.request('command', send)
        await world.restart()
      }
      state = await world.request('command', send)
      assert.equal(state.messages.filter(m => m.clientId === send.clientId).length, 1)
    } else state = await world.request('command', command)
  }
  async function restart() {
    await world.restart()
    const restored = await world.request('state')
    assert.deepEqual(restored, state)
    state = restored
  }
  const odd = seed % 2 === 1
  const model = `${odd ? 'zen' : 'anthropic'}:sample-${seed}`
  const parsed = step({ event: 'model', model })
  assert.equal(parsed.model, `sample-${seed}`)
  const bot = { ...row('new', 'bot.create'), provider: parsed.provider, text: `Ada ${seed}` }
  submit(bot, 'none')
  await apply({ ...bot, model: parsed.model })
  const created = screen('new').bots.at(-1)
  assert.equal(created.model, model)
  assert.equal(created.name, bot.text)
  const profile = { kind: 'profile', action: { botId: created.id }, text: `Renamed ${seed}` }
  await apply(profile)
  const current = { ...profile, instructions: `Edited ${seed}` }
  assert.equal(step({ event: 'complete', kind: 'profile', submitted: profile, current, accepted: true }).clear, false)
  const renamed = screen('new').bots.find(b => b.id === created.id)
  assert.equal(renamed.name, profile.text)
  assert.equal(renamed.model, '')
  assert.equal(renamed.instructions, '')

  const bots = screen('new').bots.map(b => b.id)
  const rooms = () => state.threads.map(r => r.id)
  const group = { ...row('group', 'group.create'), bots, text: `Team ${seed}` }
  assert.equal(step({ event: 'ready', ...group }).ready, false)
  let members = []
  const chosen = bots[seed % (bots.length - 1)]
  for (const toggle of [created.id, chosen, created.id, created.id]) {
    const before = new Set(members)
    members = step({ event: 'select', bots, members, toggle }).members
    assert.deepEqual(members, bots.filter(id => before.has(id) !== (toggle === id)))
  }
  const known = rooms()
  const submitted = { ...group, members: [...members, 'gone', chosen] }
  await apply(submitted)
  const done = step({ event: 'complete', ...group, page: 'group', known, rooms: rooms(), accepted: true,
    submitted, current: submitted })
  thread = done.open
  assert.equal(thread, state.threads.at(-1).id)
  assert.deepEqual(state.threads.at(-1).botIds, members)
  const compose = row('chat', 'message.send', r => r.kind === 'compose')
  assert.deepEqual(compose.recipients, members)
  const recipient = step({ event: 'select', recipients: compose.recipients, recipient: created.id }).recipient
  submit({ ...compose, recipient, text: '\u2003' }, 'none')
  const unit = odd ? '🌲' : 'a'
  const text = unit.repeat(16000 / unit.length)
  assert.equal(submit({ ...compose, recipient, text: text + 'a', attachment: true }, 'none').notice, 'Message too long')
  await apply({ ...compose, recipient, text }, 'send')
  assert.equal(state.messages.at(-1).text, text)
  assert.equal(state.runs.at(-1).botId, created.id)
  // Groups have no edit command. Switch to a room excluding the prior recipient before restoring it.
  thread = chosen
  await restart()
  const restored = row('chat', 'message.send', r => r.kind === 'compose')
  const file = { name: `plan-${seed}.txt`, type: 'text/plain', data: 'YQ==' }
  await apply({ ...restored, recipient, attachment: true }, 'send', file)
  assert.equal(state.messages.at(-1).text, '')
  assert.equal(state.runs.at(-1).botId, chosen)
  const mine = r => r.action.botId === chosen
  await apply({ ...row('memory', 'memory.add', mine), text: `Plan ${seed}` })
  assert.equal(state.memories.at(-1).botId, chosen)
  const other = view({ state, page: 'memory', thread, botId: created.id })
  assert.equal(other.rows[0].action.botId, created.id)
  assert.ok(!other.rows.some(r => r.key === state.memories.at(-1).id))

  state = await connect(world, view)
  connection = state.mcp.connections[0].id
  const grant = mode => ({ ...row('inspect', 'grant', mine), mode })
  tool = 'post_note'
  // The picker hides auto for writes. A modified request must not grant it either.
  const write = grant('ask')
  assert.equal(write.selected, false)
  await world.request('mcp', { ...write.action, mode: 'auto' }, 400)
  await restart()
  await apply(grant('ask'), 'mcp')
  const call = row('inspect', 'call', mine)
  submit({ ...call, busy: true, text: call.detail }, 'none')
  assert.equal(submit({ ...call, text: '\u3000' }, 'none').notice, '')
  for (const text of ['null', '[]', '{', 'true', '{}x']) {
    assert.equal(step({ event: 'ready', ...call, text }).ready, true)
    assert.equal(submit({ ...call, text }, 'none').notice, 'Arguments must be a JSON object.')
  }
  // The form preserves arbitrary JSON objects; only the Worker enforces the tool schema.
  for (const args of [{}, { nested: [false, 0, null, { value: seed }] }]) {
    const { command } = submit({ ...call, text: JSON.stringify(args) }, 'mcp')
    assert.deepEqual(command.args, args)
    await world.request('mcp', command, 400)
    assert.deepEqual((await world.request('state')).mcp.requests, state.mcp.requests)
  }
  // A permission change must invalidate the old approval, even after restoring the grant.
  const outcomes = odd ? ['completed', 'invalidated', 'rejected'] : ['invalidated', 'rejected', 'completed']
  for (const outcome of outcomes) {
    const args = { text: outcome === 'completed' ? 'Trip' : `${outcome} ${seed}` }
    await apply({ ...row('inspect', 'call', mine), text: JSON.stringify(args) }, 'mcp')
    const pending = state.mcp.requests.at(-1)
    assert.deepEqual(pending.args, args)
    assert.equal(pending.status, 'pending')
    const approve = outcome !== 'rejected'
    const decision = row('approvals', 'decide', r => r.action.requestId === pending.id && r.action.approve === approve)
    if (outcome === 'invalidated') {
      const delayed = submit(decision, 'mcp').command
      await apply(grant('off'), 'mcp')
      assert.ok(!screen('inspect').rows.some(r => r.kind === 'call' && mine(r)))
      await apply(grant('ask'), 'mcp')
      await world.request('mcp', delayed, 400)
    } else await apply(decision, 'mcp')
    await restart()
    assert.equal(state.mcp.requests.find(r => r.id === pending.id).status, outcome)
    assert.ok(!screen('approvals').rows.some(r => r.action.requestId === pending.id))
  }
  tool = ''
  const disconnect = row('inspect', 'disconnect')
  submit(disconnect, 'confirm')
  assert.equal((await world.request('state')).mcp.connections.length, 1)
  await apply({ ...disconnect, confirmed: true }, 'mcp')
  await restart()
  assert.equal(state.mcp.connections.length, 0)
}
