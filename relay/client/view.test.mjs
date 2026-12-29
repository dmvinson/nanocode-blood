import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { load, syncDecision } from './web/view.mjs'

const view = await load(await readFile('dist/view.wasm'))
const state = {
  revision: 1,
  mcp: { fixtures: true },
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
const chat = (changes, thread = 'scout') => view({ state: { ...state, ...changes }, page: 'chat', thread })
const prompt = state.messages[0]
const later = { ...prompt, id: 'later', text: 'Second prompt' }
const run = { id: 'job', botId: 'scout', threadId: 'scout', messageId: prompt.id, status: 'running', text: 'Partial' }

test('delivery replay: lost replies, restart and reordered snapshot receipts', () => {
  const send = { type: 'message.send', threadId: 'scout', clientId: 'sent' }
  const retry = { type: 'run.retry', runId: run.id, clientId: 'again' }
  const message = { ...prompt, clientId: send.clientId }
  const receipt = { ...run, retryClientId: retry.clientId }
  const delayed = { ...state, messages: [message], runs: [receipt] }
  let outbox = [send, retry]
  function refresh(snapshot, expected) {
    const { confirmed } = syncDecision({ status: 200, state: snapshot, outbox })
    assert.deepEqual(confirmed, expected)
    outbox = outbox.filter(item => !confirmed.includes(item.clientId))
  }
  refresh(state, []) // requests lost
  outbox = JSON.parse(JSON.stringify(outbox)) // restore after losing both POST replies
  refresh({ ...state, messages: [{ ...message, threadId: 'writer' }], runs: [{ ...receipt, id: 'other' }] }, [])
  refresh({ ...state, messages: [{ ...message, clientId: 'again' }], runs: [{ ...receipt, retryClientId: 'sent' }] }, [])
  refresh(delayed, ['sent', 'again'])
  refresh(delayed, [])
  outbox = [{ ...retry, clientId: 'new' }]
  refresh(delayed, []) // late receipt for the previous attempt on this run
  refresh({ ...delayed, runs: [{ ...run, status: 'cancelled', retryClientId: 'new' }] }, ['new'])
  assert.deepEqual(outbox, [])
})

test('only assistant chat projects fenced blocks; copy and inbox retain the original', () => {
  const text = '📍 **Here**\r\n\r\n  ````md extra\r\n  ```js\n   <img>\n  ```\n~~~~\n````x\n\n`````\t\n~~~\n🙂\n~~~\rDone\n'
  const { rows, inbox } = chat({ messages: [{ ...prompt, text }, { ...state.messages[1], text }] })
  assert.equal(rows[0].blocks, undefined)
  assert.equal(inbox[0].blocks, undefined)
  assert.equal(inbox[0].detail, text)
  assert.equal(rows[1].detail, text)
  assert.deepEqual(rows[1].blocks, [
    { language: null, text: '📍 **Here**\n' },
    { language: 'md', text: '```js\n <img>\n```\n~~~~\n````x\n' },
    { language: '', text: '🙂' },
    { language: null, text: 'Done\n' },
  ])
})

test('streaming keeps literal fences and blank lines until the matching closer', () => {
  const partial = text => chat({ messages: [prompt], runs: [{ ...run, text }] }).rows[1]
  const literal = 'inline ```js\n    ```\n```bad`info\n~~'
  assert.equal(partial(literal).blocks, undefined)
  const text = literal + '\n~~~ swift\tmeta\n\n📍\n    ~~~\n\n'
  assert.equal(partial(text).detail, text)
  assert.deepEqual(partial(text).blocks, [
    { language: null, text: literal },
    { language: 'swift', text: '\n📍\n    ~~~\n\n' },
  ])
  assert.deepEqual(partial('```\n```').blocks, [{ language: '', text: '' }])
})

test('inbox follows activity while each transcript only contains its own turns', () => {
  const threads = ['unused', 'scout', 'writer', 'new'].map(id => ({ id, name: id, botIds: [id] }))
  const other = { ...prompt, id: 'other', threadId: 'writer', text: 'Draft' }
  const { inbox, rows } = chat({ threads, messages: [prompt, other, later, { ...other, id: 'last', text: 'Final' }], runs: [run] })
  assert.deepEqual(inbox.map(r => r.key), ['writer', 'scout', 'unused', 'new'])
  assert.equal(inbox[0].detail, 'Final')
  assert.deepEqual(rows.filter(r => r.key && r.kind !== 'compose').map(r => r.key), ['1', 'job', 'later'])
})

test('late replies and their cards follow their prompt once, preserving legacy history', () => {
  const messages = [
    prompt, later, { ...later, author: 'scout', id: 'fast', replyTo: later.id },
    { ...state.messages[1], replyTo: prompt.id },
    { ...later, author: 'scout', id: 'legacy' },
    { ...later, author: 'scout', id: 'orphan', replyTo: 'missing' },
  ]
  const runs = [{ ...run, status: 'completed' }, { ...run, id: 'old', messageId: undefined }]
  const { rows } = chat({ messages, runs })
  assert.deepEqual(rows.slice(0, 8).map(r => r.key || r.kind), [
    '1', '2', 'card', 'later', 'fast', 'legacy', 'orphan', 'old',
  ])
  assert.equal(rows.filter(r => r.kind === 'card').length, 1)
  assert.ok(!rows.some(r => r.key === 'job'))
})

test('run keys and controls stay at the prompt through progress, failure and cancellation', () => {
  for (const status of ['queued', 'running', 'waiting', 'failed', 'cancelled']) {
    const { rows } = chat({ messages: [prompt, later], runs: [{ ...run, status }] })
    assert.equal(rows[1].key, run.id)
    assert.equal(rows[1].title, `Scout · ${status}`)
    const actions = rows.slice(2, rows.findIndex(r => r.key === later.id))
    if (status === 'failed' || status === 'cancelled') {
      assert.deepEqual(actions.map(r => r.action), [{ type: 'run.retry', runId: run.id }])
    } else if (status === 'waiting') {
      assert.deepEqual(actions, [])
    } else {
      assert.deepEqual(actions[0].action, { type: 'run.cancel', runId: run.id })
      assert.match(actions[1].title, /only this prompt to Writer/)
    }
  }
  const { rows } = chat({ runs: [{ ...run, status: 'failed', code: 'connect' }] })
  assert.equal(rows[2].kind, 'connectChatGPT')
})

test('even one-member groups only hand off to other members', () => {
  for (const botIds of [['scout'], ['scout', 'writer']]) {
    const { rows } = chat({
      threads: [{ id: 'group', name: 'Group', botIds }],
      bots: [...state.bots, { id: 'outside', name: 'Outsider' }],
      messages: [{ ...prompt, threadId: 'group' }], runs: [{ ...run, threadId: 'group' }],
    }, 'group')
    assert.deepEqual(rows.filter(r => r.action.type === 'run.reassign').map(r => r.action.botId), botIds.slice(1))
  }
})

test('waiting shows only the linked pending request, exact arguments and both decisions inline', () => {
  const args = { nested: ['🌲', { more: 'x'.repeat(2048) }] }
  const call = { id: 'right', botId: 'scout', connectionId: 'a', tool: 'post_note', status: 'pending', args }
  const requests = [{ ...call, id: 'wrong', args: { text: 'private' } }, call]
  const data = { mcp: { ...mcp, requests }, messages: [prompt, later], runs: [{ ...run, status: 'waiting', requestId: call.id }] }
  const { rows } = chat(data)
  assert.equal(rows[2].summary, 'Scout → Demo tools')
  assert.equal(rows[3].detail, JSON.stringify(args))
  assert.deepEqual(rows.filter(r => r.kind === 'mcp').map(r => r.action), [
    { type: 'decide', requestId: 'right', approve: true },
    { type: 'decide', requestId: 'right', approve: false },
  ])
  assert.ok(!rows.some(r => r.key === 'wrong'))
  call.status = 'invalidated'
  assert.ok(!chat(data).rows.some(r => r.kind === 'mcp'))
})

test('bot settings are editable from screen data; attachments show only filenames', () => {
  const bot = { ...state.bots[0], instructions: 'Use maps', model: 'gpt-5' }
  const attachment = { name: 'map.png', type: 'image/png', data: 'aGVsbG8=' }
  const screen = chat({ bots: [bot], messages: [{ ...prompt, attachment }] })
  assert.deepEqual(screen.bots, [bot])
  assert.equal(screen.rows[0].detail, '📍\nmap.png')
  assert.equal(screen.inbox[0].detail, screen.rows[0].detail)
  assert.ok(!JSON.stringify(screen).includes(attachment.data))
})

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
  const pending = screen.rows.filter((r) => r.key === call.id)
  assert.equal(pending.find((r) => r.kind === 'info').summary, 'Writer → Demo tools')
  assert.ok(pending.some((r) => r.kind === 'code' && r.detail === JSON.stringify(args)))
  assert.equal(pending.filter((r) => r.action.type === 'decide').length, 2)
  assert.deepEqual(
    screen.rows.filter((r) => r.action.type === 'decide').map((r) => r.action),
    [
      { type: 'decide', requestId: 'req-42', approve: true },
      { type: 'decide', requestId: 'req-42', approve: false },
    ],
  )
})
