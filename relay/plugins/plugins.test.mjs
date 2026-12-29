import test from 'node:test'
import assert from 'node:assert/strict'
import { applyCommand, contextFor, initialState, searchFor, summaryFor } from './index.ts'

test('Pack List preserves progress through restart and repeated creation', () => {
  const state = initialState()
  applyCommand(state, { type: 'pack.create' })
  applyCommand(state, { type: 'pack.add', label: '🧦 Socks' })
  const itemId = state.pack.at(-1).id
  applyCommand(state, { type: 'pack.toggle', itemId, done: true })
  const restored = JSON.parse(JSON.stringify(state))
  applyCommand(restored, { type: 'pack.create' })
  assert.deepEqual(restored.pack.filter(i => i.done), [{ id: itemId, label: '🧦 Socks', done: true }])
  applyCommand(restored, { type: 'pack.remove', itemId })
  assert.ok(!restored.pack.some(i => i.id === itemId))
  assert.throws(() => applyCommand(restored, { type: 'pack.toggle', itemId, done: false }))
})

test('Big Sur: handoff grants only a shortlist, never DM history or group recall', () => {
  assert.deepEqual(contextFor(initialState(false), 'scout', 'scout'), [])
  const s = initialState(true)
  const [shortlist, budget] = s.memories
  applyCommand(s, { type: 'memory.add', botId: 'scout', text: 'private new fact' })
  assert.ok(contextFor(s, 'scout', 'scout').includes(budget.text))
  assert.deepEqual(contextFor(s, 'writer', 'writer'), [])
  applyCommand(s, { type: 'memory.share', memoryId: shortlist.id, botId: 'writer' })
  assert.deepEqual(contextFor(s, 'writer', 'writer'), [shortlist.text])
  assert.deepEqual(contextFor(s, 'scout', 'writer'), [])
  s.messages.push({ id: '1', author: 'user', threadId: 'scout', text: budget.text },
    { id: '2', author: 'user', threadId: 'big-sur', text: 'Bring a stove' })
  for (const bot of ['writer', 'scout']) {
    assert.deepEqual(contextFor(s, 'big-sur', bot), [])
    assert.deepEqual(searchFor(s, 'big-sur', bot, 'budget'), [])
    assert.deepEqual(searchFor(s, 'big-sur', bot, 'STOVE'), ['Bring a stove'])
    assert.equal(summaryFor(s, 'big-sur', bot), 'Bring a stove')
  }
  assert.equal(summaryFor(s, 'writer', 'writer'), shortlist.text)
  applyCommand(s, { type: 'memory.revoke', memoryId: shortlist.id, botId: 'writer' })
  assert.deepEqual(contextFor(s, 'writer', 'writer'), [])
  assert.equal(summaryFor(s, 'writer', 'writer'), '')
  assert.ok(contextFor(s, 'scout', 'scout').includes(shortlist.text))
})

test('Bots get their own DM and no group inherits private facts', () => {
  const s = initialState()
  applyCommand(s, { type: 'bot.create', name: 'Guide' })
  const botId = s.bots.at(-1).id
  applyCommand(s, { type: 'memory.add', botId, text: 'Cabin code' })
  assert.deepEqual(contextFor(s, botId, botId), ['Cabin code'])
  applyCommand(s, { type: 'group.create', name: 'Travel', botIds: [botId, 'scout'] })
  assert.deepEqual(contextFor(s, s.threads.at(-1).id, botId), [])
  for (const botIds of [[], ['unknown'], [botId, botId]]) {
    assert.throws(() => applyCommand(s, { type: 'group.create', name: 'Travel', botIds }))
  }
})

test('Camp changes update costs and draft, preserving independent expenses', () => {
  const s = initialState()
  applyCommand(s, { type: 'expense.add', label: 'Ice', cost: 5.25 })
  const expenseId = s.expenses.at(-1).id
  applyCommand(s, { type: 'send.propose' })
  applyCommand(s, { type: 'trip.select', campId: 'kirk' })
  assert.match(s.note, /Kirk Creek.*\$70/)
  assert.equal(s.expenses.find(e => e.id === 'camp').cost, 70)
  assert.equal(s.expenses.find(e => e.id === expenseId).cost, 5.25)
  assert.equal(s.approvals[0].status, 'invalidated')
  assert.throws(() => applyCommand(s, { type: 'expense.remove', expenseId: 'camp' }))
  applyCommand(s, { type: 'expense.remove', expenseId })
  assert.ok(!s.expenses.some(e => e.id === expenseId))
})

test('Approval binds account, audience and exact draft, even after editing back', () => {
  const s = initialState()
  const text = s.note
  applyCommand(s, { type: 'send.propose' })
  const approvalId = s.approvals[0].id
  assert.equal(s.approvals[0].text, `Simulated send from owner@relay.test to big-sur@relay.test\n\n${text}`)
  assert.throws(() => applyCommand(s, { type: 'send.simulate', approvalId }))
  applyCommand(s, { type: 'approval.decide', approvalId, approve: true })
  applyCommand(s, { type: 'note.edit', text: 'Revised' })
  applyCommand(s, { type: 'note.edit', text })
  assert.equal(s.approvals[0].status, 'invalidated')
  assert.throws(() => applyCommand(s, { type: 'send.simulate', approvalId }))
  applyCommand(s, { type: 'send.propose' })
  const next = s.approvals.at(-1).id
  applyCommand(s, { type: 'approval.decide', approvalId: next, approve: false })
  assert.throws(() => applyCommand(s, { type: 'send.simulate', approvalId: next }))
})

test('Lost write or lost response: replay yields one durable simulated receipt', () => {
  const s = initialState()
  applyCommand(s, { type: 'send.propose' })
  const approvalId = s.approvals[0].id
  applyCommand(s, { type: 'approval.decide', approvalId, approve: true })
  const before = JSON.stringify(s)
  const send = { type: 'send.simulate', approvalId }
  applyCommand(s, send)
  assert.equal(s.approvals[0].status, 'sent')
  for (const checkpoint of [before, JSON.stringify(s)]) {
    const recovered = JSON.parse(checkpoint)
    applyCommand(recovered, send)
    assert.deepEqual(recovered, s)
  }
})
