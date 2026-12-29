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

async function reconnect(before) {
  const deadline = Date.now() + 5000
  do {
    await delay(250)
    const response = await get(`?since=${before.revision}`)
    if (response.status === 204) continue
    const state = await response.json()
    if (state.runs.at(-1).status === 'completed') return state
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
  const state = await reconnect(first)
  assert.equal(state.runs.find(r => r.id === cancelled).status, 'cancelled')
  const task = state.runs.find(r => r.id === reassigned)
  assert.equal(task.status, 'completed')
  assert.equal(task.botId, 'writer')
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
