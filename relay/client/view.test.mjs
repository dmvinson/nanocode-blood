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

const server = {
  id: 'a',
  name: 'Demo tools',
  kind: 'fixture',
  auth: 'none',
  tools: [
    { name: 'weather', description: 'Forecast', readOnly: true, inputSchema: { required: ['city'] } },
    { name: 'post_note', description: 'Write', readOnly: false, inputSchema: { required: ['text'] } },
  ],
  grants: [{ botId: 'writer', tool: 'post_note', mode: 'ask' }],
}
const mcp = { fixtures: true, connections: [server], requests: [], servers: [] }
test('access stays scoped to the exact tool and bot, with auto only on reads', () => {
  const inspect = (tool) =>
    view({ state: { ...state, mcp }, page: 'inspect', connection: 'a', tool, thread: 'scout' }).rows
  const write = inspect('post_note')
  assert.deepEqual(
    write.filter((r) => r.kind === 'grant').map((r) => [r.title, r.detail, r.selected]),
    [
      ['Scout', 'off', false],
      ['Writer', 'ask', false],
    ],
  )
  assert.deepEqual(
    write.filter((r) => r.kind === 'call').map((r) => r.action),
    [{ type: 'call', connectionId: 'a', tool: 'post_note', botId: 'writer' }],
  )
  const read = inspect('weather')
  assert.ok(!read.some((r) => r.kind === 'call'))
  assert.ok(read.find((r) => r.kind === 'grant').selected)
  assert.deepEqual(JSON.parse(read.find((r) => r.kind === 'code').detail), { required: ['city'] })
})
test('approvals display nested arguments and only bind pending request IDs', () => {
  const args = { text: '🌲\n"Friday"', subtasks: [false, { qty: 3 }] }
  const call = {
    id: 'req-42',
    connectionId: 'a',
    botId: 'writer',
    tool: 'post_note',
    status: 'pending',
    args,
  }
  const requests = [call, { ...call, id: 'old', status: 'invalidated', args: {} }]
  const screen = view({
    state: { ...state, mcp: { ...mcp, requests } },
    page: 'approvals',
    thread: 'scout',
  })
  assert.equal(screen.pending, 1)
  assert.ok(screen.rows.some((r) => r.kind === 'code' && r.detail === JSON.stringify(args)))
  assert.deepEqual(
    screen.rows.filter((r) => r.action.type === 'decide').map((r) => r.action),
    [
      { type: 'decide', requestId: 'req-42', approve: true },
      { type: 'decide', requestId: 'req-42', approve: false },
    ],
  )
})
