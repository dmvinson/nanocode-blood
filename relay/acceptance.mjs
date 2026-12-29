// Run against a disposable local workspace, never the owner's development data.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { start, token } from './fixture.mjs'

mkdirSync('.wrangler', { recursive: true })
const persistTo = mkdtempSync(resolve('.wrangler/acceptance-'))
let worker
async function request(command, cookie = false, endpoint = 'command') {
  const headers = cookie ? { cookie: `relay_local=${token}` } : { authorization: `Bearer ${token}` }
  const response = await worker.fetch(`http://localhost/api/${command ? endpoint : 'state'}`, {
    headers: { ...headers, 'content-type': 'application/json' },
    method: command ? 'POST' : 'GET', body: JSON.stringify(command),
  })
  if (!response.ok) throw new Error(`${response.status}: ${await response.text()}`)
  return response.json()
}

try {
  worker = await start(persistTo)
  assert.equal((await worker.fetch('http://localhost/api/state')).status, 401)
  const send = text => request({ type: 'message.send', threadId: 'scout', botId: 'scout', text })
  const first = (await send('Make a packing list for Big Sur')).runs.at(-1).id
  const second = (await send('Check the trail conditions')).runs.at(-1).id
  assert.notEqual(first, second)
  // No stream or session stays open. Reconnect with a different client.
  let state
  for (let i = 0; i < 100; i++) {
    await delay(100)
    state = await request(undefined, true)
    if ([first, second].every(id => state.runs.find(run => run.id === id)?.status === 'completed')) break
  }
  for (const id of [first, second]) {
    assert.equal(state.runs.find(run => run.id === id)?.status, 'completed')
  }
  assert.ok(state.messages.some(m => m.app === 'pack' && m.threadId === 'scout'))
  const item = state.pack.find(item => !item.done)
  await request({ type: 'pack.toggle', itemId: item.id, done: true }, true)
  assert.equal((await request()).pack.find(row => row.id === item.id).done, true)

  await worker.stop()
  worker = await start(persistTo)
  state = await request()
  assert.equal(state.pack.find(row => row.id === item.id).done, true)
  const share = { memoryId: 'shortlist', botId: 'writer' }
  const shared = await request({ type: 'memory.share', ...share })
  assert.ok(shared.memories.find(m => m.id === 'shortlist').sharedWith.includes('writer'))
  assert.deepEqual(shared.memories.find(m => m.id === 'budget').sharedWith, [])
  assert.equal(shared.messages.at(-1).threadId, 'writer')
  assert.match(shared.messages.at(-1).text, /Scout/)
  assert.ok(!shared.messages.at(-1).text.includes(shared.memories.find(m => m.id === 'shortlist').text))
  const previousCost = state.expenses.find(e => e.id === 'camp').cost
  const camp = state.camps.find(c => c.cost !== previousCost)
  const changed = await request({ type: 'trip.select', campId: camp.id })
  assert.equal(changed.expenses.find(e => e.id === 'camp').cost, camp.cost)
  assert.notEqual(changed.note, state.note)
  assert.ok(changed.note.includes(camp.name))
  const revoked = await request({ type: 'memory.revoke', ...share })
  assert.ok(!revoked.memories.find(m => m.id === 'shortlist').sharedWith.includes('writer'))

  const approvalId = (await request({ type: 'send.propose' })).approvals.at(-1).id
  await request({ type: 'approval.decide', approvalId, approve: true }, true)
  await request({ type: 'note.edit', text: 'New meeting point: the south entrance.' })
  assert.equal((await request()).approvals.find(a => a.id === approvalId).status, 'invalidated')
  await assert.rejects(request({ type: 'send.simulate', approvalId }), /^Error: 4\d\d:/)
  const nextId = (await request({ type: 'send.propose' })).approvals.at(-1).id
  await request({ type: 'approval.decide', approvalId: nextId, approve: true })
  const simulate = { type: 'send.simulate', approvalId: nextId }
  const sent = await request(simulate)
  assert.equal(sent.approvals.find(a => a.id === nextId).status, 'sent')
  // Retry after losing the acknowledgement. Either reject it or return the prior result.
  try { await request(simulate, true) } catch (error) { assert.match(error.message, /^4\d\d:/) }
  const replay = await request()
  assert.deepEqual(replay.approvals, sent.approvals)
  assert.deepEqual(replay.messages, sent.messages)
  await assert.rejects(request({ type: 'executor.read', threadId: 'big-sur' }), /^Error: 403:/)
  const read = await request({ type: 'executor.read', threadId: 'scout' })
  assert.match(read.messages.at(-1).text, /2 pending Big Sur tasks/)
  const mcp = command => request(command, true, 'mcp')
  assert.equal((await worker.fetch('http://localhost/api/mcp', { method: 'POST' })).status, 401)
  await mcp({ type: 'connect', name: 'Sample', target: { type: 'fixture' } })
  const connectionId = (await request()).mcp.connections[0].id
  const grant = { type: 'grant', connectionId, botId: 'scout', tool: 'post_note', mode: 'ask' }
  await mcp(grant)
  await mcp({ ...grant, tool: 'weather', mode: 'auto' })
  async function waitFor(id, status) {
    for (let i = 0; i < 100; i++) {
      await delay(100)
      const run = (await request()).runs.find(r => r.id === id)
      if (run.status === status) return run
      assert.notEqual(run.status, 'failed')
    }
    assert.fail(`Run ${id} did not reach ${status}`)
  }
  async function reply(threadId, text) {
    const id = (await request({ type: 'message.send', threadId, botId: 'scout', text })).runs.at(-1).id
    return (await waitFor(id, 'completed')).text
  }
  assert.match(await reply('big-sur', 'weather Carmel'), /not enabled/)
  assert.equal((await request()).mcp.requests.length, 0)
  assert.match(await reply('scout', 'weather Carmel'), /Carmel: 63°F/)
  const note = { type: 'message.send', threadId: 'scout', botId: 'scout', text: 'post note Meet at noon', clientId: crypto.randomUUID() }
  const waiting = await waitFor((await request(note)).runs.at(-1).id, 'waiting')
  assert.match(waiting.text, /Approvals/)
  await worker.stop()
  worker = await start(persistTo)
  const restored = await request(note, true)
  assert.deepEqual(restored.runs.at(-1), waiting)
  assert.ok(!JSON.stringify(restored).includes('"continuation"'))
  assert.ok(!restored.messages.some(m => m.replyTo === waiting.messageId))
  const pending = restored.mcp.requests.find(r => r.id === waiting.requestId)
  assert.equal(pending.status, 'pending')
  assert.deepEqual(pending.args, { text: 'Meet at noon' })
  await assert.rejects(request({ type: 'run.cancel', runId: waiting.id }), /409:/)
  await assert.rejects(request({ type: 'run.reassign', runId: waiting.id, botId: 'writer' }), /409:/)
  await assert.rejects(request({ type: 'run.retry', runId: waiting.id, clientId: crypto.randomUUID() }), /409:/)
  assert.deepEqual((await request()).runs.at(-1), waiting)
  const decision = { type: 'decide', requestId: pending.id, approve: true }
  assert.equal((await mcp(decision)).request.result, 'Simulated note: Meet at noon')
  await assert.rejects(mcp(decision), /400:/)
  assert.match((await waitFor(waiting.id, 'completed')).text, /Simulated note: Meet at noon/)
  assert.equal((await request()).messages.filter(m => m.replyTo === waiting.messageId).length, 1)
  const reject = await waitFor((await send('post note Skip this')).runs.at(-1).id, 'waiting')
  await mcp({ type: 'decide', requestId: reject.requestId, approve: false })
  assert.match((await waitFor(reject.id, 'completed')).text, /rejected/i)
  assert.equal((await request()).mcp.requests.filter(r => r.tool === 'post_note').length, 2)
  const revoke = await waitFor((await send('post note Revoke')).runs.at(-1).id, 'waiting')
  await mcp({ ...grant, mode: 'off' })
  assert.match((await waitFor(revoke.id, 'completed')).text, /invalidated/i)
  assert.match(await reply('scout', 'post note Another'), /not enabled/)
  await mcp({ type: 'disconnect', connectionId })
  console.log('Relay: reconnect, restart, handoff, trip changes and simulated send passed')
  const tests = spawn(process.execPath, ['--test', 'runtime/runtime.test.mjs', 'runtime/tasks.test.mjs'], {
    stdio: 'inherit', env: { ...process.env, LOCAL_TOKEN: token, PORT: String(worker.port) },
  })
  assert.equal((await once(tests, 'exit'))[0], 0)
} finally {
  await worker?.stop()
  rmSync(persistTo, { recursive: true, force: true })
}
