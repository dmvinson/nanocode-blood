import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

// Run only against a disposable local Wrangler with RELAY_FIXTURES=1.
const base = `http://127.0.0.1:${Number(process.env.PORT || 8787)}`
const headers = { authorization: `Bearer ${process.env.LOCAL_TOKEN}`, 'content-type': 'application/json' }
const get = (suffix = '') => fetch(`${base}/api/state${suffix}`, { headers })
const post = cmd => fetch(`${base}/api/command`, { method: 'POST', headers, body: JSON.stringify(cmd) })
async function command(cmd) {
  const response = await post(cmd)
  assert.equal(response.status, 200)
  return response.json()
}
const send = text => command({ type: 'message.send', threadId: 'scout', botId: 'scout', text })

async function reconnect(before, ids = [before.runs.at(-1).id]) {
  const deadline = Date.now() + 5000
  do {
    await delay(250)
    const response = await get(`?since=${before.revision}`)
    if (response.status === 204) continue
    const state = await response.json()
    if (ids.every(id => state.runs.some(run => run.id === id && run.status === 'completed'))) return state
  } while (Date.now() < deadline)
  assert.fail('Timed out waiting for completion')
}

test('auth covers assets, commands, credentials and reconnect', async () => {
  for (const path of ['/', '/api/state', '/api/command', '/api/credential', '/api/events']) {
    assert.equal((await fetch(base + path, { headers: { 'Cf-Access-Authenticated-User-Email': 'owner@example.org' } })).status, 401)
  }
  assert.equal((await fetch(base, { headers })).status, 200)
  assert.equal((await fetch(`${base}/api/command`, { method: 'POST', headers: { ...headers, origin: 'https://elsewhere.invalid' } })).status, 403)
  assert.equal((await post({ type: 'message.send', threadId: 'writer', botId: 'scout', text: 'hello' })).status, 400)
})

test('reconnect after cancellation and reassignment sees one result and no stale app effect', async () => {
  const first = await send('Create a packing list')
  const cancelled = first.runs.at(-1).id
  const second = await send('Plan my trip')
  const reassigned = second.runs.at(-1).id
  await command({ type: 'run.cancel', runId: cancelled })
  await command({ type: 'run.reassign', runId: reassigned, botId: 'writer' })
  const state = await reconnect(first, [reassigned])
  assert.equal(state.runs.find(r => r.id === cancelled).status, 'cancelled')
  const task = state.runs.find(r => r.id === reassigned)
  assert.equal(task.status, 'completed')
  assert.equal(task.botId, 'writer')
  assert.equal(state.messages.at(-1).replyTo, task.messageId)
  assert.deepEqual(state.messages.slice(second.messages.length).map(m => m.author), ['writer'])
  assert.deepEqual(state.pack, first.pack)
  assert.equal((await get(`?since=${state.revision}`)).status, 204)
  assert.equal((await post({ type: 'run.cancel', runId: reassigned })).status, 409)
})

test('the committed packing list and card arrive together', async () => {
  const before = await send('Create a packing list')
  const state = await reconnect(before)
  assert.equal(state.runs.at(-1).status, 'completed')
  assert.deepEqual(state.messages.slice(before.messages.length).map(m => m.app), ['pack'])
  assert.ok(state.pack.length)
})

test('lost add acknowledgments replay only the original intent', async () => {
  for (const [key, payload] of [
    ['pack', { type: 'pack.add', label: 'Spare battery' }],
    ['expenses', { type: 'expense.add', label: 'Spare battery', cost: 4.25 }],
  ]) {
    const before = await (await get()).json()
    const clientId = `runtime-${key}`
    const add = { ...payload, clientId }
    assert.equal((await post({ ...add, clientId: ' ' })).status, 400)
    assert.equal((await post({ ...add, label: '' })).status, 400)
    const [first, replay] = await Promise.all([command(add), command(add)])
    assert.equal(first[key].length, before[key].length + 1)
    assert.equal(first.revision, before.revision + 1)
    assert.deepEqual(replay, first)
    assert.equal((await post({ ...add, label: 'Different' })).status, 409)
    if (key === 'expenses') assert.equal((await post({ ...add, cost: 5 })).status, 409)
    assert.equal((await post({ ...add, type: key === 'pack' ? 'expense.add' : 'pack.add', cost: 4.25 })).status, 409)
    assert.equal((await post({ type: 'message.send', threadId: 'scout', botId: 'scout', text: 'Hi', clientId })).status, 409)
    const again = await command({ ...payload, clientId: `${clientId}-again` })
    assert.equal(again[key].length, before[key].length + 2)
    assert.deepEqual(await command(add), again)
    await command(payload)
    assert.equal((await command(payload))[key].length, before[key].length + 4)
  }
})

test('only the same client key and payload replay the same message', async () => {
  const attachment = { name: 'plan.txt', type: 'text/plain', data: btoa('Friday') }
  const send = { type: 'message.send', threadId: 'scout', botId: 'scout', text: 'Plan my trip', clientId: 'runtime-file', attachment }
  const [first, replay] = await Promise.all([command(send), command(send)])
  const run = first.runs.at(-1)
  assert.notEqual(run.messageId, send.clientId)
  assert.equal(replay.runs.at(-1).id, run.id)
  assert.equal(replay.messages.filter(m => m.clientId === send.clientId).length, 1)
  assert.deepEqual(replay.messages.find(m => m.id === run.messageId).attachment, { ...attachment, data: '' })
  assert.equal((await post({ type: 'pack.add', label: 'Spare battery', clientId: send.clientId })).status, 409)
  assert.equal((await post({ ...send, text: 'Different' })).status, 409)
  assert.equal((await post({ ...send, attachment: { ...attachment, data: btoa('Tuesday') } })).status, 409)
  assert.equal((await post({ ...send, clientId: 'bad', attachment: { ...attachment, data: '??' } })).status, 400)
  const tooLarge = { ...attachment, data: btoa('a'.repeat(128 * 1024 + 1)) }
  assert.equal((await post({ ...send, clientId: 'large', attachment: tooLarge })).status, 400)
  const second = await command({ ...send, clientId: 'runtime-file-again' })
  assert.notEqual(second.runs.at(-1).messageId, run.messageId)
  const state = await reconnect(second, [run.id, second.runs.at(-1).id])
  for (const { messageId } of [run, second.runs.at(-1)]) {
    assert.equal(state.messages.filter(m => m.replyTo === messageId).length, 1)
  }
})

test('retry reuses the original prompt and cannot replay a completed effect', async () => {
  const other = (await send('Another prompt')).runs.at(-1).id
  await command({ type: 'run.cancel', runId: other })
  const before = await send('Make a packing list')
  const { id: runId, messageId } = before.runs.at(-1)
  await command({ type: 'run.cancel', runId })
  const retry = { type: 'run.retry', runId, clientId: 'runtime-retry' }
  const state = await reconnect(await command(retry))
  assert.equal(state.runs.at(-1).id, runId)
  assert.equal(state.runs.at(-1).retryClientId, retry.clientId)
  assert.equal(state.messages.filter(m => m.replyTo === messageId && m.app === 'pack').length, 1)
  assert.deepEqual(await command(retry), state)
  assert.equal((await post({ ...retry, clientId: 'runtime-retry-again' })).status, 409)
  assert.equal((await post({ ...retry, runId: other })).status, 409)
})

test('a group cannot hand off a prompt to an outsider', async () => {
  const created = await command({ type: 'bot.create', name: 'Outsider' })
  const botId = created.bots.find(b => b.name === 'Outsider').id
  const group = await command({ type: 'message.send', threadId: 'big-sur', botId: 'scout', text: 'Our plans' })
  const runId = group.runs.at(-1).id
  assert.equal((await post({ type: 'run.reassign', runId, botId })).status, 403)
  assert.equal((await reconnect(group)).runs.at(-1).botId, 'scout')
})
