// From relay/: bun provider/network.sim.mjs [uint32 seed] [case index]
import assert from 'node:assert/strict'
import { context, simulation } from '../runtime/simulation.mjs'
import { project } from '../runtime/schedules.mjs'
import { clock } from '../runtime/clock.mjs'
import { syntheticUpstream } from './upstream.mjs'

export function networkSchedule(seed) {
  assert.equal(seed, seed >>> 0, 'expected uint32 seed')
  return project('network', seed)
}

async function exercise({ account, fault, width, delay, skew }) {
  const pressure = fault === 'Backpressure' || fault === 'Stale'
  const partial = fault === 'Partial' || fault === 'PartialText'
  const textReply = pressure || fault === 'PartialText'
  const upstream = syntheticUpstream(account, textReply ? [{ chunks: ['Trip ', '🌲'] }] : undefined)
  const issued = 1800000000000
  const time = clock(issued + skew)
  const controller = new AbortController()
  const actions = [], progress = [], events = []
  const gate = pressure && { entered: Promise.withResolvers(), resume: Promise.withResolvers() }
  let attempts = 0, refreshes = 0, pulls = 0, cancels = 0, delivered = false
  const workspace = {
    async invoke(_, step, connection, name, args) {
      actions.push([delivered, step, connection, name, args])
      return { status: 'pending', id: 'approval' }
    },
    async progress(_, text) {
      const before = pulls
      if (gate) {
        gate.entered.resolve()
        await gate.resume.promise
      }
      progress.push([text, before, pulls])
      return fault !== 'Stale'
    },
  }
  async function fetch(url, init) {
    if (url === 'https://auth.openai.com/api/accounts/oauth/token') {
      refreshes++
      return Response.json({}, { status: 503 })
    }
    attempts++
    if (fault === 'LoseRequest') throw Error('offline')
    if (fault === 'FetchTimeout') time.advance(delay)
    const response = await upstream.fetch(url, init)
    if (fault === 'LoseResponse' || fault === 'Unauthorized') {
      await response.body.cancel()
      if (fault === 'LoseResponse') throw Error('offline')
      return new Response('private-response', { status: 401 })
    }
    // Preserve the proposal. Damage only the final event or its delimiter,
    // so dispatching a tool before the terminal frame is observable.
    let wire = await response.text()
    if (fault === 'Backpressure') {
      // A provider can split a UTF-16 pair between JSON events, independently
      // of where the transport splits the encoded bytes. Keep an intact control.
      const frame = wire.split('\n\n').find(line => line.includes('🌲'))
      assert.ok(frame)
      wire = wire.replace(frame, [frame, frame.replace('🌲', ' \\ud83c'), frame.replace('🌲', '\\udf32')].join('\n\n'))
    }
    const terminal = wire.lastIndexOf('data:')
    const body = fault === 'Malformed' ? wire.slice(0, terminal) + 'data: {\n\n'
      : partial ? wire.slice(0, -1) : wire
    const bytes = new TextEncoder().encode(body)
    let offset = 0
    return new Response(new ReadableStream({
      pull(stream) {
        pulls++
        if (offset === bytes.length) return stream.close()
        if (pulls === 2 && !pressure) {
          time.advance(delay)
          if (fault === 'Cancel') controller.abort(Error('cancelled'))
          if (init.signal.aborted) return
        }
        const chunk = bytes.subarray(offset, offset + width)
        offset += chunk.length
        delivered = offset === bytes.length
        stream.enqueue(chunk)
      },
      cancel() { cancels++ },
    }, { highWaterMark: 0 }), { headers: response.headers })
  }
  const ctx = context()
  let ready
  ctx.blockConcurrencyWhile = fn => { ready = fn() }
  const { invoke, RelayCredentials } = simulation({ fetch, now: time.now, timeout: time.timeout })
  const env = { WORKSPACES: { getByName: () => workspace },
    CREDENTIALS: { getByName: () => credentials } }
  const credentials = new RelayCredentials(ctx, env)
  await ready
  if (account === 'chatgpt') credentials.local.session = { snapshot: JSON.stringify({ grant: {
    access: upstream.key, expires: issued + 181000, refresh: 'synthetic', clientId: 'simulation',
    subject: 'synthetic', nonce: 'synthetic', scopes: ['resource.invoke'],
  } }) }
  else ctx.storage.kv.put(`key:${account}`, upstream.key)
  const input = { model: upstream.model, bot: 'Scout', memories: [], history: [], prompt: 'Post Trip',
    tools: textReply ? [] : [{ connection: 'Notes', connectionId: 'notes', name: 'post_note',
      description: 'Post a note', inputSchema: { type: 'object' }, readOnly: false }] }
  let result, error
  try {
    const reply = invoke({ env, ctx, local: {} }, 'relay_stream', [input, controller.signal, pressure ? undefined : events])
    if (gate) {
      // Missing progress must fail the checks below, not stall the replay.
      await Promise.race([gate.entered.promise, reply])
      time.advance(delay)
      gate.resume.resolve()
    }
    result = await reply
  } catch (e) { error = e.message }

  const chat = account === 'chatgpt'
  const label = { chatgpt: 'ChatGPT', zen: 'OpenCode Zen', anthropic: 'Claude' }[account]
  const refresh = fault === 'RefreshDue' || fault === 'Expired'
  const approval = fault === 'Pass' || fault === 'BeforeRefresh'
  assert.equal(refreshes, Number(refresh))
  assert.equal(attempts, Number(!refresh))
  assert.deepEqual(upstream.calls, refresh || fault === 'LoseRequest' || fault === 'FetchTimeout' ? [] : ['model'])
  if (chat) assert.ok(credentials.local.session, 'transient failure discarded session')
  if (!chat) assert.equal(await credentials.apiKey(account), fault === 'Unauthorized' ? null : upstream.key)
  assert.deepEqual(actions, approval ? [[true, 0, 'notes', 'post_note', { text: 'Trip' }]] : [])
  if (approval) {
    assert.deepEqual(events.map(e => e.type), ['delta', 'approval'])
    assert.equal(events.at(-1).requestId, 'approval')
  } else assert.deepEqual(events, fault === 'PartialText' ? [{ type: 'delta', text: 'Trip ' }, { type: 'delta', text: '🌲' }] : [])
  assert.equal(progress.length, Number(pressure))
  if (pressure) {
    const [[text, before, after]] = progress
    assert.equal(text, 'Trip ')
    assert.ok(before > 0 && before === after)
    if (fault === 'Stale') {
      assert.equal(pulls, after)
      assert.equal(result, undefined)
    } else {
      assert.ok(after < pulls)
      assert.equal(result.failed, false)
      assert.equal(result.text, 'Trip 🌲 🌲')
    }
  }
  const connect = `Connect ${label} to continue`
  const incomplete = `Incomplete ${label} reply`
  const lost = chat ? 'offline' : `${label} request failed`
  const expected = { LoseRequest: lost, LoseResponse: lost, Unauthorized: connect, RefreshDue: connect,
    Expired: connect, Malformed: chat ? 'Invalid event data' : incomplete, Partial: incomplete,
    PartialText: incomplete, Cancel: 'cancelled', Timeout: `${label} request timed out`, FetchTimeout: `${label} request timed out` }
  assert.equal(error, expected[fault])
  if (fault === 'Cancel' || fault === 'Timeout') assert.equal(pulls, 2)
  if (partial || fault === 'Malformed') assert.ok(delivered)
  if (pulls) assert.equal(cancels, partial ? 0 : 1)
  assert.doesNotMatch(JSON.stringify({ events, result, error }), /fake-|private-response/)
  return { attempts, refreshes, pulls, cancels, progress, actions, events, result: result ?? null,
    error: error ?? null, elapsed: time.now() - issued }
}

export async function runNetwork(seed, index) {
  const plan = networkSchedule(seed)
  const common = ['Pass', 'LoseRequest', 'LoseResponse', 'Malformed', 'Partial', 'Backpressure',
    'Timeout', 'Cancel', 'Unauthorized', 'FetchTimeout', 'Stale', 'PartialText']
  const matrix = ['zen', 'anthropic', 'chatgpt'].flatMap(account => common.map(fault => `${account}:${fault}`))
  matrix.push('chatgpt:BeforeRefresh', 'chatgpt:RefreshDue', 'chatgpt:Expired')
  assert.deepEqual(plan.map(c => `${c.account}:${c.fault}`), matrix)
  assert.deepEqual(networkSchedule(seed), plan)
  if (index !== undefined) assert.ok(Number.isInteger(index) && index >= 0 && index < plan.length)
  const trace = []
  for (const [i, item] of plan.entries()) {
    if (index !== undefined && i !== index) continue
    try {
      const observed = await exercise(item)
      assert.deepEqual(await exercise(item), observed)
      trace.push([item, observed])
    } catch (cause) {
      throw Error(`Replay: bun provider/network.sim.mjs ${seed} ${i} (${item.account} ${item.fault})`, { cause })
    }
  }
  return trace
}

if (import.meta.main) {
  const seed = Number(process.argv[2] ?? 42)
  const trace = await runNetwork(seed, process.argv[3] === undefined ? undefined : Number(process.argv[3]))
  console.log(`network seed=${seed} replayed ${trace.length} scenarios`)
}
