import assert from 'node:assert/strict'
import { test } from 'node:test'
import { host, legacyHost } from '../runtime/world-host.mjs'
import { syntheticUpstream } from '../provider/upstream.mjs'

function workspace(fixtures = true) {
  const world = host({ env: { RELAY_FIXTURES: fixtures ? '1' : '0' } }, {}, [])
  const state = () => world.request('state')
  const command = body => world.request('command', body)
  async function reject(body, status = 400) {
    const before = await state()
    await world.request('command', body, status)
    assert.deepEqual(await state(), before)
  }
  return { world, state, command, reject }
}

test('packing merges across devices without losing progress or committing invalid batches', async () => {
  const { command, state, reject, world } = workspace()
  const first = await command({ type: 'pack.create', items: [' Fins ', 'Mask', 'fins'] })
  assert.deepEqual(first.pack.map(i => i.label), ['Fins', 'Mask'])
  await command({ type: 'pack.toggle', itemId: first.pack[0].id, done: true })
  const add = { type: 'pack.add', label: 'Reef-safe sunscreen', clientId: 'phone:1' }
  const { pack } = await command(add)
  assert.equal(pack[0].done, true)
  await world.restart()
  assert.deepEqual((await command(add)).pack, pack)
  await reject({ ...add, label: 'Changed' }, 409)
  const merge = { type: 'pack.create', items: ['FINS', add.label, 'Towel'] }
  const merged = (await command(merge)).pack
  assert.deepEqual(merged.slice(0, 3), pack)
  assert.deepEqual(merged.slice(3).map(i => i.label), ['Towel'])
  assert.equal(new Set(merged.map(i => i.id)).size, 4)
  for (const retry of [merge, { type: 'pack.create' }]) assert.deepEqual((await command(retry)).pack, merged)
  for (const items of [null, [], ['OK', '  '], ['x'.repeat(161)], [5], Array(101).fill('x')]) {
    await reject({ type: 'pack.create', items })
  }
  const items = Array.from({ length: 100 }, (_, i) => String(i))
  await command({ type: 'pack.create', items })
  assert.deepEqual((await state()).pack.slice(4).map(i => i.label), items)
})

test('a cold workspace normalizes legacy labels before matching and counting bytes', async () => {
  const { world, command, reject } = workspace()
  const { pack } = await command({ type: 'pack.add', label: '\u00a0Fins\u00a0' })
  assert.equal(pack[0].label, 'Fins')
  const kv = world.inbox.storage.kv
  const header = kv.get('state')
  header.pack.push({ id: 'legacy', label: '\u00a0Boots', done: true })
  kv.put('state', header)
  await world.restart()
  const merged = await command({ type: 'pack.create', items: ['fins', 'boots', '\u2003Mask\ufeff', 'Mask'] })
  assert.deepEqual(merged.pack.map(i => i.label), ['Fins', 'Boots', 'Mask'])
  assert.deepEqual(merged.pack[1], { id: 'legacy', label: 'Boots', done: true })
  const long = 'é'.repeat(80)
  const next = await command({ type: 'pack.create', items: [`\u00a0${long}\u3000`] })
  assert.equal(next.pack.at(-1).label, long)
  for (const label of ['\u00a0', long + 'x']) await reject({ type: 'pack.create', items: [label] })
  await reject({ type: 'pack.add', label: '\u2003' })
})

test('a stale packing toggle cannot restore an item removed on another device', async () => {
  const { world, command, reject } = workspace()
  await command({ type: 'pack.create' })
  const label = '🧦 Socks'
  const itemId = (await command({ type: 'pack.add', label })).pack.at(-1).id
  await command({ type: 'pack.toggle', itemId, done: true })
  await world.restart()
  const restored = await command({ type: 'pack.create' })
  assert.deepEqual(restored.pack.filter(i => i.done), [{ id: itemId, label, done: true }])
  assert.ok(!(await command({ type: 'pack.remove', itemId })).pack.some(i => i.id === itemId))
  await reject({ type: 'pack.toggle', itemId, done: false })
})

test('live bot settings persist, rename only the DM and reject fixture actions', async () => {
  const { world, state, command, reject } = workspace(false)
  const settings = { name: 'Guide', instructions: 'Answer briefly.', model: 'gpt-5' }
  const botId = (await command({ type: 'bot.create', ...settings })).bots[0].id
  const group = await command({ type: 'group.create', name: 'Trip', botIds: [botId] })
  assert.deepEqual(group.bots[0], { id: botId, ...settings })
  const update = { type: 'bot.update', botId, name: ' Trail ', instructions: 'Map\ntrails.', model: 'gpt-5-mini' }
  await command(update)
  await command({ type: 'memory.add', botId, text: 'Cabin code' })
  await world.restart()
  const saved = await state()
  assert.deepEqual(saved.bots[0], { id: botId, name: 'Trail', instructions: update.instructions, model: update.model })
  assert.deepEqual(saved.threads.map(t => t.name), ['Trail', 'Trip'])
  for (const bad of [{ botId: 'missing' }, { name: ' ' }, { name: 'a'.repeat(81) }, { instructions: 'x'.repeat(8001) },
    { model: 'bad\nmodel' }, { model: undefined }]) await reject({ ...update, ...bad })
  await reject({ type: 'pack.create' })
  const cleared = await command({ ...update, instructions: '', model: '' })
  assert.deepEqual(cleared.bots[0], { id: botId, name: 'Trail' })
})

test('claims and history reads honor DM ownership, group membership and revocation', async () => {
  const done = { chunks: ['Done'] }
  const lookup = [
    { tool: 'History / history_search', id: 'private', args: '{"query":"budget"}' },
    { callId: 'private', tool: 'History / history_search', id: 'public', args: '{"query":"STOVE"}' },
    { callId: 'public', ...done },
  ]
  const upstream = syntheticUpstream('chatgpt', [done, done, done, done, done, ...lookup, ...lookup, done, done])
  const inputs = []
  const fetch = upstream.fetch
  upstream.fetch = async (url, init) => {
    inputs.push(JSON.parse(init.body).input)
    return fetch(url, init)
  }
  using world = legacyHost(upstream, {}, [])
  const command = body => world.request('command', body)
  await command({ type: 'memory.add', botId: 'scout', text: 'shortlist' })
  const { memories: [shortlist, budget] } = await command({ type: 'memory.add', botId: 'scout', text: 'private budget' })
  const botId = (await command({ type: 'bot.create', name: 'Guide' })).bots.at(-1).id
  await command({ type: 'memory.add', botId, text: 'Cabin code' })
  for (const botIds of [[], ['unknown'], [botId, botId]]) {
    await world.request('command', { type: 'group.create', name: 'Travel', botIds }, 400)
  }
  const group = (await command({ type: 'group.create', name: 'Travel', botIds: [botId, 'scout'] })).threads.at(-1).id
  async function turn(botId, threadId, text, memories, history) {
    inputs.length = 0
    await command({ type: 'message.send', botId, threadId, text })
    while (await world.tick()) {}
    assert.equal((await world.request('state')).runs.at(-1).status, 'completed')
    assert.equal(inputs.length, history ? 3 : 1)
    const facts = inputs[0].filter(m => m.content?.startsWith('Relay memories'))
    assert.deepEqual(facts.map(m => JSON.parse(m.content.split('\n')[1])), memories.length ? [memories] : [])
    if (history) {
      assert.deepEqual(inputs[0].map(m => m.content), [...history, text])
      const results = inputs.slice(1).map(input => JSON.parse(input.at(-1).output).messages.map(m => m.text))
      assert.deepEqual(results, [[], ['Bring a stove']])
    }
  }
  await turn(botId, botId, 'Hello', ['Cabin code'])
  await turn('scout', 'scout', budget.text, [shortlist.text, budget.text])
  await turn('writer', 'writer', 'Before', [])
  const share = { memoryId: shortlist.id, botId: 'writer' }
  await command({ type: 'memory.share', ...share })
  await turn('writer', 'writer', 'Shared', [shortlist.text])
  await turn(botId, group, 'Bring a stove', [])
  const history = ['Bring a stove', 'Guide: Done']
  await turn('scout', group, 'Find it', [], history)
  await turn(botId, group, 'Find again', [], [...history, 'Find it', 'Scout: Done'])
  await command({ type: 'memory.revoke', ...share })
  await world.restart()
  await turn('writer', 'writer', 'After', [])
  await turn('scout', 'scout', 'Owner', [shortlist.text, budget.text])
  upstream.assertDone()
})

test('camp changes update the template and keep independent expenses', async () => {
  const { command, reject, world } = workspace()
  const add = { type: 'expense.add', label: 'Ice', cost: 5.25, clientId: 'expense:1' }
  const ice = (await command(add)).expenses.at(-1)
  await world.restart()
  await command(add)
  await command({ type: 'send.propose' })
  const s = await command({ type: 'trip.select', campId: 'kirk' })
  assert.match(s.note, /Kirk Creek.*\$70/)
  assert.equal(s.expenses.find(e => e.id === 'camp').cost, 70)
  assert.deepEqual(s.expenses.filter(e => e.label === 'Ice'), [{ id: ice.id, label: 'Ice', cost: 5.25 }])
  assert.equal(s.approvals[0].status, 'invalidated')
  await reject({ type: 'expense.remove', expenseId: 'camp' })
  const after = await command({ type: 'expense.remove', expenseId: ice.id })
  assert.ok(!after.expenses.some(e => e.id === ice.id))
})

test('custom and cleared drafts survive camp changes while only edits invalidate approval', async () => {
  const { state, command, world } = workspace()
  const text = `${(await state()).note}\nMeet at noon.`
  await command({ type: 'note.edit', text })
  await command({ type: 'send.propose' })
  await world.restart()
  const s = await command({ type: 'trip.select', campId: 'kirk' })
  assert.equal(s.note, text)
  assert.equal(s.approvals[0].status, 'pending')
  assert.equal(s.expenses.find(e => e.id === 'camp').cost, 70)
  await command({ type: 'note.edit', text: '' })
  const cleared = await command({ type: 'trip.select', campId: 'fernwood' })
  assert.equal(cleared.note, '')
  assert.equal(cleared.approvals[0].status, 'invalidated')
})

test('editing back cannot revive approval for an earlier draft', async () => {
  const { command, reject, world } = workspace()
  const { note, approvals: [first] } = await command({ type: 'send.propose' })
  assert.equal(first.text, `Simulated send from owner@relay.test to big-sur@relay.test\n\n${note}`)
  const send = { type: 'send.simulate', approvalId: first.id }
  await reject(send)
  await command({ type: 'approval.decide', approvalId: first.id, approve: true })
  await command({ type: 'note.edit', text: 'Revised' })
  await world.restart()
  assert.equal((await command({ type: 'note.edit', text: note })).approvals[0].status, 'invalidated')
  await reject(send)
  const next = (await command({ type: 'send.propose' })).approvals.at(-1)
  await command({ type: 'approval.decide', approvalId: next.id, approve: false })
  await reject({ ...send, approvalId: next.id })
})

test('a crash on either side of the receipt commit leaves one simulated send', async () => {
  for (const after of [false, true]) {
    const { command, world } = workspace()
    const [draft] = (await command({ type: 'send.propose' })).approvals
    await command({ type: 'approval.decide', approvalId: draft.id, approve: true })
    const send = { type: 'send.simulate', approvalId: draft.id }
    const cut = world.inbox.storage.interrupt('state', after, 'put')
    await assert.rejects(command(send), error => error === cut)
    using recovered = world.crash()
    assert.equal((await recovered.request('state')).approvals[0].status, after ? 'sent' : 'approved')
    await recovered.request('command', send)
    await recovered.restart()
    assert.deepEqual((await recovered.request('command', send)).approvals, [{ ...draft, status: 'sent' }])
  }
})
