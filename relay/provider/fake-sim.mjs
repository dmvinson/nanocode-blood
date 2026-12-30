// bun provider/fake-sim.mjs after bun run build. The actual Run, Workspace
// and provider parser must discard partial replies across restart and retry.
import assert from 'node:assert/strict'
import { submit } from '../client/commands.sim.mjs'
import { clientStep } from '../client/web/view.mjs'
import { project } from '../runtime/schedules.mjs'
import { peer } from '../runtime/world.mjs'
import { host } from '../runtime/world-host.mjs'
import { accounts, syntheticUpstream } from './upstream.mjs'

async function run(account, upstream) {
  const trace = []
  using world = host(upstream, {}, trace)
  await world.drain()
  if (account !== 'chatgpt') {
    await world.request(`credential/${account}`, { key: upstream.key })
    await world.request('command', { type: 'bot.update', botId: 'scout', name: 'Scout', instructions: '', model: upstream.model })
  }
  await world.request('command', { type: 'message.send', threadId: 'scout', botId: 'scout', text: 'Route?', clientId: 'send' })
  for (let attempt = 1; attempt <= 3; attempt++) {
    while (await world.tick()) {}
    const { runs, messages } = await world.request('state')
    assert.equal(upstream.calls.length, attempt)
    assert.equal(runs.length, 1)
    trace.push([runs[0].status, messages.length])
    if (attempt < 3) {
      assert.equal(runs[0].status, 'failed')
      assert.equal(messages.length, 1)
      assert.doesNotMatch(runs[0].text, /partial/)
      await world.restart()
      await world.request('command', { type: 'run.retry', runId: runs[0].id, clientId: `retry-${attempt}` })
    } else {
      assert.equal(runs[0].status, 'completed')
      assert.equal(messages.length, 2)
      assert.equal(messages[1].replyTo, messages[0].id)
      assert.equal(messages[1].text, 'North 🌲')
    }
  }
  upstream.assertDone()
  return trace
}

for (const account of accounts) {
  const upstream = syntheticUpstream(account, [
    { prompt: 'Route?', status: 429 },
    { prompt: 'Route?', chunks: ['partial'], truncate: true },
    { prompt: 'Route?', chunks: ['North ', '🌲'] },
  ])
  const trace = await run(account, upstream)
  assert.deepEqual(await run(account, upstream.replay()), trace)
  console.log(`${account}: 429, incomplete stream and successful retry replayed`)
}

// A second client can restore the grant without refreshing this client's account.
{
  const upstream = syntheticUpstream('chatgpt', [{ prompt: 'second', chunks: ['success'] }])
  let connected = false
  upstream.env.CREDENTIALS.getByName = () => ({ accessToken: async () => connected ? upstream.key : null })
  using world = host(upstream, {}, [])
  const phone = peer('phone', [])
  await world.drain()
  for (const text of ['first', 'second', 'third']) {
    connected = text === 'second'
    await world.request('command', { type: 'message.send', threadId: 'scout', botId: 'scout', text, clientId: text })
    while (await world.tick()) {}
    phone.receive({ status: 200, state: await world.request('state') })
    const rows = phone.screen().rows
    assert.equal(phone.state.runs.at(-1).status, connected ? 'completed' : 'failed')
    assert.equal(rows.filter(r => r.kind === 'connectChatGPT').length, connected ? 0 : 1)
    assert.ok(rows.some(r => r.action.type === 'run.retry' && r.action.runId === phone.state.runs[0].id))
  }
  upstream.assertDone()
}

// A provider 401 asks for reconnection without signing out of the workspace.
// A later workspace 401 must instead fence every outstanding client callback.
async function chat({ account, offlineMs, lateFirst }, upstream) {
  const trace = []
  using world = host(upstream, {}, trace)
  const phone = peer('phone', trace)
  const { request } = world
  const rows = () => phone.screen().rows
  const receive = state => phone.receive({ status: 200, state })
  const settle = async () => { while (await world.tick()) {} }
  async function saveKey() {
    const save = clientStep('accounts', { event: 'credential', action: 'save', provider: account, present: true })
    assert.equal(save.method, 'POST')
    assert.equal((await request(save.path.slice(5), { key: upstream.key }))[account], true)
  }
  await world.drain()
  if (account !== 'chatgpt') {
    await saveKey()
    await request('command', { type: 'bot.update', botId: 'scout', name: 'Scout', instructions: '', model: upstream.model })
  }
  receive(await request('state'))
  const compose = (text, attachment = false) => submit(phone.state, rows().find(r => r.kind === 'compose'),
    { clientId: world.uuid(), text, attachment }).command
  const source = '~~~???' // Standard Base64 contains both + and /.
  const completion = { event: 'file', name: 'map.txt', bytes: source.length, utf8: true }
  const file = clientStep('media', completion)
  assert.equal(file.effect, 'attach')
  const send = compose('Route?', true)
  const draft = clientStep('drafts', { event: 'enqueue', apple: true, composing: true, intent: { ...send, attached: true } })
  assert.equal(draft.transfer, send.threadId)
  assert.equal(draft.send, send.clientId)
  const attachment = { name: file.name, type: file.mime, data: btoa(source) }
  const sent = await request('command', { ...send, attachment })
  const receipt = phone.receive({ status: 200, state: sent, command: true, chat: true, clientId: send.clientId, outbox: draft.outbox })
  assert.deepEqual(receipt.confirmed, [send.clientId])
  assert.deepEqual(clientStep('drafts', { event: 'settle', apple: true, outbox: draft.outbox, confirmed: receipt.confirmed }).remove, [send.clientId])
  await settle()
  receive(await request('state'))
  const failed = phone.state.runs[0]
  assert.equal(failed.status, 'failed')
  const label = { zen: 'OpenCode Zen', anthropic: 'Claude', chatgpt: 'ChatGPT' }[account]
  assert.equal(failed.text, `Connect ${label} to continue`)
  assert.equal(phone.state.messages.length, 1)
  assert.equal(rows()[0].detail, 'Route?\nmap.txt')
  assert.equal(phone.state.messages[0].attachment.data, '')
  await world.restart()
  if (account === 'chatgpt') {
    // OAuth is external. The synthetic token source supplies the next grant.
    assert.ok(rows().some(r => r.kind === 'connectChatGPT'))
    assert.equal(clientStep('accounts', { event: 'login', apple: true, action: 'callback', status: 200 }).effect, 'complete')
    // Account recovery does not advance the transcript revision.
    const connected = phone.screen('chat', true).rows
    assert.ok(!connected.some(r => r.kind === 'connectChatGPT' || r.detail === failed.text))
    assert.ok(connected.some(r => r.action.type === 'run.retry' && r.action.runId === failed.id))
  } else {
    assert.equal((await request('credential'))[account], false)
    await saveKey()
  }
  const retry = rows().find(r => r.action.type === 'run.retry')
  assert.equal(retry.action.runId, failed.id)
  phone.queue(submit(phone.state, retry, { clientId: world.uuid() }).command)
  receive(await request('command', phone.next))
  assert.equal(phone.pending, 0)
  await settle()
  receive(await request('state'))
  assert.equal(phone.state.runs.length, 1)
  assert.equal(phone.state.messages[1].replyTo, failed.messageId)
  assert.equal(phone.state.messages[1].text, 'North 🌲')

  const socket = await request('events', undefined, 101, { upgrade: 'websocket' })
  phone.queue(compose('Distance?'))
  const ack = await request('command', phone.next)
  const running = settle()
  await Promise.race([upstream.held('reply'), running.then(() => assert.fail('missed model barrier'))])
  let partial
  try {
    partial = await request('state')
    assert.equal(partial.runs.at(-1).status, 'running')
    assert.equal(partial.runs.at(-1).text, 'Two')
    assert.equal(socket.frames.at(-1), partial.revision)
    phone.receive({ event: socket.frames.at(-1), connected: true })
    socket.close()
    const close = clientStep('transport', { event: 'close', apple: true, plan: phone.receive({ connected: false }) })
    assert.equal(close.effect, 'schedule')
    assert.ok(offlineMs < close.ms)
    world.advance(offlineMs)
    await request('state', undefined, 401, { authorization: 'expired' })
    const expired = clientStep('accounts', { event: 'session', status: 401, get: true })
    assert.equal(expired.effect, 'expire')
    assert.equal(clientStep('accounts', { event: 'workspace', action: expired.effect }).effect, 'idle')
    const denied = phone.receive({ status: 401 })
    assert.ok(denied.signOut && !denied.pollMs && !denied.reconnectMs)
    assert.equal(clientStep('transport', { event: 'close', apple: true, plan: denied }).effect, 'stop')
    const cancel = clientStep('media', { event: 'cancelImport' })
    assert.equal(clientStep('media', { ...completion, cancelled: cancel.effect === 'clear' }).effect, 'none')
    assert.equal(clientStep('accounts', { event: 'credential', action: 'callback', apple: true,
      active: !denied.signOut, matches: true }).effect, 'ignore')
  } finally {
    upstream.release('reply')
    await running
  }
  const final = await request('state')
  assert.deepEqual(final.messages.map(m => m.text), ['Route?', 'North 🌲', 'Distance?', 'Two miles.'])
  assert.equal(final.messages[3].replyTo, final.messages[2].id)
  const callbacks = [{ state: ack, command: true, chat: true, clientId: ack.messages[2].clientId }, { state: partial }]
  for (const callback of lateFirst ? callbacks.reverse() : callbacks) {
    const late = phone.receive({ status: 200, ...callback })
    assert.ok(late.signOut && !late.accepted && !late.apply && !late.refresh)
    assert.equal(phone.state, undefined)
  }
  assert.deepEqual(upstream.calls, ['model', 'model', 'model'])
  upstream.assertDone()
  return trace
}

const seed = Number(process.argv[2] ?? 42)
assert.equal(seed, seed >>> 0)
const journeys = project('chat_journey', seed)
assert.deepEqual(journeys.map(j => [j.account, j.lateFirst]), accounts.flatMap(a => [[a, false], [a, true]]))
for (const journey of journeys) {
  const upstream = syntheticUpstream(journey.account, journey.replies)
  const trace = await chat(journey, upstream)
  assert.deepEqual(await chat(journey, upstream.replay()), trace)
}
console.log(`Chat seed ${seed}: ${journeys.length} attachment, retry and sign-out journeys replayed`)
