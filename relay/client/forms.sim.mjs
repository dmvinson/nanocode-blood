import assert from 'node:assert/strict'

export function journey(step, view) {
  const bots = ['scout', 'writer']
  const state = {
    revision: 1, bots: bots.map(id => ({ id, name: id })),
    threads: [{ id: 'scout', name: 'Scout', botIds: ['scout'] }],
    messages: [], runs: [], pack: [{ id: 'bag', label: 'Bag', done: true }],
    camps: [], campId: '', expenses: [], note: 'old', memories: [],
    approvals: [{ id: 'a', text: 'sample', status: 'pending' }], mcp: { fixtures: true },
  }
  function row(page, kind, thread = 'scout') {
    const { action, selected, recipients, detail } = view({ state, page, thread }).rows.find(r => r.kind === kind)
    return { action, kind, selected, recipients, detail }
  }
  const submit = (input, effect) => step({ event: 'submit', ...input }, effect)
  const group = { ...row('new', 'group'), bots, text: 'Team' }
  assert.equal(step({ event: 'ready', ...group }).ready, false)
  const one = step({ event: 'select', bots, toggle: 'writer' })
  const both = step({ event: 'select', bots, members: one.members, toggle: 'scout' })
  assert.deepEqual(both.members, bots)
  assert.deepEqual(step({ event: 'select', bots, members: both.members, toggle: 'writer' }).members, ['scout'])
  const created = submit({ ...group, members: [...both.members, 'gone', 'writer'] }, 'request')
  assert.deepEqual(created.command, { type: 'group.create', name: 'Team', botIds: bots })
  const opened = step({ event: 'complete', ...group, page: 'new', known: ['scout'], rooms: ['scout', 'team'],
    accepted: true, submitted: group, current: group })
  assert.equal(opened.open, 'team')
  state.threads.push({ id: opened.open, name: 'Team', botIds: created.command.botIds })
  const compose = row('chat', 'compose', opened.open)
  const recipient = step({ event: 'select', recipients: compose.recipients, recipient: 'writer' }).recipient
  submit({ ...compose, recipient, text: '\u2003' }, 'none')
  assert.deepEqual(submit({ ...compose, recipient, text: ' hi ' }, 'send').command,
    { type: 'message.send', threadId: 'team', botId: 'writer', text: ' hi ' })
  // Restore after membership changes. A stale selection must not address a removed bot.
  state.threads[1].botIds = ['scout']
  const restored = submit({ ...row('chat', 'compose', 'team'), recipient, attachment: true })
  assert.equal(restored.command.botId, 'scout')
  assert.equal(restored.command.text, '')
  // The Worker accepts at most 16,000 UTF-16 units; a tree is two.
  for (const text of ['a'.repeat(16000), '🌲'.repeat(8000)]) {
    assert.equal(submit({ ...compose, text }).command.text, text)
    const over = submit({ ...compose, text: text + 'a', attachment: true }, 'none')
    assert.equal(over.notice, 'Message too long')
  }
  const starter = row('chat', 'button')
  assert.deepEqual(submit(starter).command, starter.action)
  assert.equal(submit(starter).effect, 'send')

  const cost = { ...row('expenses', 'cost'), text: 'Fuel', clientId: 'first', amount: '12.50' }
  for (const amount of ['0', '-1', '1e999', 'NaN', '5x']) assert.equal(submit({ ...cost, amount }).effect, 'none')
  const previous = submit(cost).command
  assert.deepEqual(previous, { type: 'expense.add', label: 'Fuel', clientId: 'first', cost: 12.5 })
  const completion = { ...cost, event: 'complete', currentId: 'first', unchanged: true }
  assert.equal(step({ ...completion, accepted: false }).retire, false)
  const retry = { ...cost, amount: '12.5', clientId: 'second', previous }
  assert.deepEqual(submit(retry).command, previous)
  assert.equal(submit({ ...retry, amount: '12.51' }).command.clientId, 'second')
  assert.equal(step({ ...completion, accepted: true, currentId: 'second' }).clear, false)
  const edited = step({ ...completion, accepted: true, unchanged: false })
  assert.ok(edited.retire && !edited.clear)
  assert.equal(step({ ...completion, accepted: true }).reset, true)
  const pack = { ...row('pack', 'input'), text: 'é', clientId: 'pack' }
  const item = submit(pack).command
  assert.deepEqual(item, { type: 'pack.add', label: 'é', clientId: 'pack' })
  assert.equal(submit({ ...pack, text: 'e\u0301', previous: item, clientId: 'new' }).command.clientId, 'new')
  assert.equal(submit(row('pack', 'check')).command.done, false)
  assert.equal(submit(row('notes', 'editor')).command.text, '')
  assert.equal(submit({ ...row('memory', 'input'), text: 'sample' }).command.botId, 'scout')

  const parsed = step({ event: 'model', model: 'anthropic:sample' })
  assert.equal(parsed.model, 'sample')
  assert.equal(parsed.provider, 'anthropic:')
  const bot = { ...row('new', 'input'), provider: parsed.provider, text: 'Ada' }
  assert.equal(submit(bot).effect, 'none')
  assert.equal(submit({ ...bot, model: parsed.model }).command.model, 'anthropic:sample')
  const profile = { kind: 'profile', action: { botId: 'writer' }, text: 'Renamed' }
  assert.deepEqual(submit(profile).command, { type: 'bot.update', ...profile.action, name: 'Renamed', instructions: '', model: '' })
  assert.equal(step({ event: 'complete', kind: 'profile', accepted: true, submitted: profile,
    current: { ...profile, instructions: 'edited' } }).clear, false)

  assert.deepEqual(submit(row('connections', 'fixture')).command, { type: 'connect', name: 'Demo tools', target: { type: 'fixture' } })
  const action = { type: 'grant', connectionId: 'demo', tool: 'sample', botId: 'writer' }
  const grant = { kind: 'grant', action, mode: 'auto' }
  assert.equal(submit(grant).effect, 'none')
  assert.equal(submit({ ...grant, selected: true }).command.mode, 'auto')
  const call = { kind: 'call', action: { ...action, type: 'call' } }
  assert.equal(submit({ ...call, text: '\u3000' }).notice, '')
  assert.equal(submit({ ...call, text: '{}', busy: true }).effect, 'none')
  assert.deepEqual(submit({ ...call, text: '{}' }).command.args, {})
  assert.equal(step({ event: 'ready', ...call, text: '[]' }).ready, true)
  assert.equal(submit({ ...call, text: '[]' }).notice, 'Arguments must be a JSON object.')
  for (const text of ['null', '[]', '{', 'true', '{}x']) assert.equal(submit({ ...call, text }).effect, 'none')
  const args = { nested: [false, 0, null, { value: 'sample' }] }
  assert.deepEqual(submit({ ...call, text: JSON.stringify(args) }).command.args, args)
  for (const approve of [true, false]) {
    for (const decision of [{ type: 'decide', requestId: 'request' }, { type: 'approval.decide', approvalId: 'a' }]) {
      const result = submit({ action: { ...decision, approve } })
      assert.equal(result.effect, decision.type === 'decide' ? 'mcp' : 'request')
      assert.equal(result.command.approve, approve)
    }
  }
  const disconnect = { kind: 'mcp', action: { type: 'disconnect', connectionId: 'demo' } }
  submit(disconnect, 'confirm')
  submit({ ...disconnect, confirmed: true }, 'mcp')
}
