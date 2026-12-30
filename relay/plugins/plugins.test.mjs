import test from 'node:test'
import assert from 'node:assert/strict'
import { invoke } from '../runtime/dist/bridge.mjs'

const actor = { ctx: {}, env: {}, local: {} }
const initialState = (fixtures = false) => invoke(actor, 'relay_initial_state', [fixtures])
const applyCommand = (state, cmd) => invoke(actor, 'relay_app_apply', [state, cmd])
const contextFor = async (...args) => (await invoke(actor, 'relay_history_context', args)).memories
async function searchFor(state, thread, bot, query) {
  const result = await invoke(actor, 'relay_history_search', [state, thread, bot, { query }])
  return JSON.parse(result).messages.map(m => m.text)
}
async function summaryFor(...args) {
  const { memories, history } = await invoke(actor, 'relay_history_context', args)
  return [...memories, ...history.map(m => m.text)].join('\n')
}

test('Tailored lists merge new items once, retaining manual entries and check state', async () => {
  const s = await initialState()
  await applyCommand(s, { type: 'pack.create', items: [' Fins ', 'Mask', 'fins'] })
  assert.deepEqual(s.pack.map(i => i.label), ['Fins', 'Mask'])
  await applyCommand(s, { type: 'pack.toggle', itemId: s.pack[0].id, done: true })
  await applyCommand(s, { type: 'pack.add', label: 'Reef-safe sunscreen' })
  const before = structuredClone(s.pack)
  const command = { type: 'pack.create', items: ['FINS', 'Reef-safe sunscreen', 'Towel'] }
  await applyCommand(s, command)
  await applyCommand(s, command)
  await applyCommand(s, { type: 'pack.create' })
  assert.deepEqual(s.pack.slice(0, 3), before)
  assert.deepEqual(s.pack.slice(3).map(i => i.label), ['Towel'])
  assert.equal(new Set(s.pack.map(i => i.id)).size, 4)
  const saved = structuredClone(s.pack)
  for (const items of [null, [], ['OK', '  '], ['x'.repeat(161)], [5], Array(101).fill('x')]) {
    await assert.rejects(applyCommand(s, { type: 'pack.create', items }))
    assert.deepEqual(s.pack, saved)
  }
  await applyCommand(s, { type: 'pack.create', items: Array.from({ length: 100 }, (_, i) => `${i}`) })
  assert.equal(s.pack.length, 104)
})

test('Pack labels use provider whitespace rules before matching and byte limits', async () => {
  const s = await initialState()
  await applyCommand(s, { type: 'pack.add', label: '\u00a0Fins\u00a0' })
  assert.equal(s.pack[0].label, 'Fins')
  s.pack.push({ id: 'legacy', label: '\u00a0Boots', done: true })
  const long = 'é'.repeat(80)
  await applyCommand(s, { type: 'pack.create', items: ['fins', 'boots', '\u2003Mask\ufeff', 'Mask'] })
  assert.deepEqual(s.pack.map(i => i.label), ['Fins', 'Boots', 'Mask'])
  assert.deepEqual(s.pack[1], { id: 'legacy', label: 'Boots', done: true })
  await applyCommand(s, { type: 'pack.create', items: [`\u00a0${long}\u3000`] })
  assert.equal(s.pack.at(-1).label, long)
  await assert.rejects(applyCommand(s, { type: 'pack.create', items: ['\u00a0'] }))
  await assert.rejects(applyCommand(s, { type: 'pack.add', label: '\u2003' }))
})

test('Bot settings survive unrelated commands; updates only rename the matching DM', async () => {
  const s = await initialState()
  assert.equal(await invoke(actor, 'relay_allowed', ['bot.update', false]), true)
  await applyCommand(s, { type: 'bot.create', name: 'Guide', instructions: 'Answer briefly.', model: 'gpt-5' })
  const botId = s.bots.at(-1).id
  await applyCommand(s, { type: 'group.create', name: 'Trip', botIds: [botId] })
  assert.deepEqual(s.bots.at(-1), { id: botId, name: 'Guide', instructions: 'Answer briefly.', model: 'gpt-5' })
  const update = { type: 'bot.update', botId, name: ' Trail ', instructions: 'Map\ntrails.', model: 'gpt-5-mini' }
  await applyCommand(s, update)
  await applyCommand(s, { type: 'pack.create' })
  assert.deepEqual(s.bots.at(-1), { id: botId, name: 'Trail', instructions: update.instructions, model: update.model })
  assert.equal(s.threads.find(t => t.id === botId).name, 'Trail')
  assert.equal(s.threads.at(-1).name, 'Trip')
  const saved = structuredClone(s)
  for (const bad of [{ botId: 'missing' }, { name: ' ' }, { name: 'a'.repeat(81) }, { instructions: 'x'.repeat(8001) }, { model: 'bad\nmodel' }, { model: undefined }]) {
    await assert.rejects(applyCommand(s, { ...update, ...bad }))
    assert.deepEqual(s, saved)
  }
  await applyCommand(s, { ...update, instructions: '', model: '' })
  assert.deepEqual(s.bots.at(-1), { id: botId, name: 'Trail' })
})

test('Pack List preserves progress through restart and repeated creation', async () => {
  const state = await initialState()
  await applyCommand(state, { type: 'pack.create' })
  await applyCommand(state, { type: 'pack.add', label: '🧦 Socks' })
  const itemId = state.pack.at(-1).id
  await applyCommand(state, { type: 'pack.toggle', itemId, done: true })
  const restored = JSON.parse(JSON.stringify(state))
  await applyCommand(restored, { type: 'pack.create' })
  assert.deepEqual(restored.pack.filter(i => i.done), [{ id: itemId, label: '🧦 Socks', done: true }])
  await applyCommand(restored, { type: 'pack.remove', itemId })
  assert.ok(!restored.pack.some(i => i.id === itemId))
  await assert.rejects(applyCommand(restored, { type: 'pack.toggle', itemId, done: false }))
})

test('Big Sur: handoff grants only a shortlist, never DM history or group recall', async () => {
  assert.deepEqual(await contextFor(await initialState(false), 'scout', 'scout'), [])
  const s = await initialState(true)
  const [shortlist, budget] = s.memories
  await applyCommand(s, { type: 'memory.add', botId: 'scout', text: 'private new fact' })
  assert.ok((await contextFor(s, 'scout', 'scout')).includes(budget.text))
  assert.deepEqual(await contextFor(s, 'writer', 'writer'), [])
  await applyCommand(s, { type: 'memory.share', memoryId: shortlist.id, botId: 'writer' })
  assert.deepEqual(await contextFor(s, 'writer', 'writer'), [shortlist.text])
  assert.deepEqual(await contextFor(s, 'scout', 'writer'), [])
  s.messages.push({ id: '1', author: 'user', threadId: 'scout', text: budget.text },
    { id: '2', author: 'user', threadId: 'big-sur', text: 'Bring a stove' })
  for (const bot of ['writer', 'scout']) {
    assert.deepEqual(await contextFor(s, 'big-sur', bot), [])
    assert.deepEqual(await searchFor(s, 'big-sur', bot, 'budget'), [])
    assert.deepEqual(await searchFor(s, 'big-sur', bot, 'STOVE'), ['Bring a stove'])
    assert.equal(await summaryFor(s, 'big-sur', bot), 'Bring a stove')
  }
  assert.equal(await summaryFor(s, 'writer', 'writer'), shortlist.text)
  await applyCommand(s, { type: 'memory.revoke', memoryId: shortlist.id, botId: 'writer' })
  assert.deepEqual(await contextFor(s, 'writer', 'writer'), [])
  assert.equal(await summaryFor(s, 'writer', 'writer'), '')
  assert.ok((await contextFor(s, 'scout', 'scout')).includes(shortlist.text))
})

test('Bots get their own DM and no group inherits private facts', async () => {
  const s = await initialState(true)
  await applyCommand(s, { type: 'bot.create', name: 'Guide' })
  const botId = s.bots.at(-1).id
  await applyCommand(s, { type: 'memory.add', botId, text: 'Cabin code' })
  assert.deepEqual(await contextFor(s, botId, botId), ['Cabin code'])
  await applyCommand(s, { type: 'group.create', name: 'Travel', botIds: [botId, 'scout'] })
  assert.deepEqual(await contextFor(s, s.threads.at(-1).id, botId), [])
  for (const botIds of [[], ['unknown'], [botId, botId]]) {
    await assert.rejects(applyCommand(s, { type: 'group.create', name: 'Travel', botIds }))
  }
})

test('Camp changes update costs and draft, preserving independent expenses', async () => {
  const s = await initialState(true)
  await applyCommand(s, { type: 'expense.add', label: 'Ice', cost: 5.25 })
  const expenseId = s.expenses.at(-1).id
  await applyCommand(s, { type: 'send.propose' })
  await applyCommand(s, { type: 'trip.select', campId: 'kirk' })
  assert.match(s.note, /Kirk Creek.*\$70/)
  assert.equal(s.expenses.find(e => e.id === 'camp').cost, 70)
  assert.equal(s.expenses.find(e => e.id === expenseId).cost, 5.25)
  assert.equal(s.approvals[0].status, 'invalidated')
  await assert.rejects(applyCommand(s, { type: 'expense.remove', expenseId: 'camp' }))
  await applyCommand(s, { type: 'expense.remove', expenseId })
  assert.ok(!s.expenses.some(e => e.id === expenseId))
})

test('Camp changes preserve custom and cleared notes and approvals for unchanged text', async () => {
  const s = await initialState(true)
  const text = `${s.note}\nMeet at noon.`
  await applyCommand(s, { type: 'note.edit', text })
  await applyCommand(s, { type: 'send.propose' })
  await applyCommand(s, { type: 'trip.select', campId: 'kirk' })
  assert.equal(s.note, text)
  assert.equal(s.approvals[0].status, 'pending')
  assert.equal(s.expenses.find(e => e.id === 'camp').cost, 70)
  await applyCommand(s, { type: 'note.edit', text: '' })
  await applyCommand(s, { type: 'trip.select', campId: 'fernwood' })
  assert.equal(s.note, '')
  assert.equal(s.approvals[0].status, 'invalidated')
})

test('Approval binds account, audience and exact draft, even after editing back', async () => {
  const s = await initialState(true)
  const text = s.note
  await applyCommand(s, { type: 'send.propose' })
  const approvalId = s.approvals[0].id
  assert.equal(s.approvals[0].text, `Simulated send from owner@relay.test to big-sur@relay.test\n\n${text}`)
  await assert.rejects(applyCommand(s, { type: 'send.simulate', approvalId }))
  await applyCommand(s, { type: 'approval.decide', approvalId, approve: true })
  await applyCommand(s, { type: 'note.edit', text: 'Revised' })
  await applyCommand(s, { type: 'note.edit', text })
  assert.equal(s.approvals[0].status, 'invalidated')
  await assert.rejects(applyCommand(s, { type: 'send.simulate', approvalId }))
  await applyCommand(s, { type: 'send.propose' })
  const next = s.approvals.at(-1).id
  await applyCommand(s, { type: 'approval.decide', approvalId: next, approve: false })
  await assert.rejects(applyCommand(s, { type: 'send.simulate', approvalId: next }))
})

test('Lost write or lost response: replay yields one durable simulated receipt', async () => {
  const s = await initialState(true)
  await applyCommand(s, { type: 'send.propose' })
  const approvalId = s.approvals[0].id
  await applyCommand(s, { type: 'approval.decide', approvalId, approve: true })
  const before = JSON.stringify(s)
  const send = { type: 'send.simulate', approvalId }
  await applyCommand(s, send)
  assert.equal(s.approvals[0].status, 'sent')
  for (const checkpoint of [before, JSON.stringify(s)]) {
    const recovered = JSON.parse(checkpoint)
    await applyCommand(recovered, send)
    assert.deepEqual(recovered, s)
  }
})
