import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { load } from './web/view.mjs'

const view = await load(await readFile('dist/view.wasm'))
const state = {
  revision: 1,
  bots: [
    { id: 'scout', name: 'Scout' },
    { id: 'writer', name: 'Writer' },
  ],
  threads: [{ id: 'scout', name: 'Scout', botIds: ['scout'] }],
  messages: [
    { id: '1', threadId: 'scout', author: 'user', text: '📍' },
    { id: '2', threadId: 'scout', author: 'scout', text: 'Pack', app: 'pack' },
  ],
  runs: [],
  pack: [
    { id: '1', label: 'Bag', done: true },
    { id: '2', label: 'Map', done: false },
  ],
  camps: [{ id: 'a', name: 'Coast', cost: 75 }],
  campId: 'a',
  expenses: [
    { id: 'camp', label: 'Coast', cost: 75 },
    { id: 'fuel', label: 'Fuel', cost: 12.05 },
  ],
  note: '',
  memories: [{ id: 'private', botId: 'scout', text: 'Private budget', sharedWith: [] }],
  approvals: [{ id: 'old', status: 'invalidated', text: 'Previous draft' }],
}
const rows = (page) => view({ state, page, thread: 'scout' }).rows
test('shared packing count and explicit false command', () => {
  assert.equal(rows('chat').find((r) => r.kind === 'card').detail, '1/2 packed')
  assert.deepEqual(rows('pack').find((r) => r.kind === 'check').action, {
    type: 'pack.toggle',
    itemId: '1',
    done: false,
  })
  assert.equal(rows('expenses')[0].title, '$87.05 planned')
  assert.equal(rows('expenses').filter((r) => r.kind === 'remove').length, 1)
})
test('no private recall in chat or actions on invalidated approvals', () => {
  assert.ok(!JSON.stringify(rows('chat')).includes('Private budget'))
  assert.ok(rows('memory').some((r) => r.action.type === 'memory.share'))
  assert.ok(!rows('approvals').some((r) => r.action.type))
})
test('Scout offers a starter command; groups never offer private reads', () => {
  const empty = {
    ...state,
    messages: [],
    threads: [...state.threads, { id: 'trip', name: 'Trip', botIds: ['scout', 'writer'] }],
  }
  const scout = view({ state: empty, page: 'chat', thread: 'scout' })
  assert.equal(
    scout.rows.find((r) => r.kind === 'button').action.text,
    'Make a packing list for Big Sur',
  )
  assert.ok(scout.rows.some((r) => r.action.type === 'executor.read'))
  const group = view({ state: empty, page: 'chat', thread: 'trip' })
  assert.ok(!group.rows.some((r) => r.action.type === 'executor.read'))
})
