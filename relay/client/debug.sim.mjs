import assert from 'node:assert/strict'
import { submit } from './commands.sim.mjs'

// diagnostics.mjs retains these controls across opens. Only the DOM, clock and
// network are simulated; its actual handlers own the browser cache and filter.
class Element {
  children = []
  dataset = {}
  value = ''
  append(...items) { this.children.push(...items) }
  add(option) { this.append(option) }
  namedItem(id) { return this.children.find(item => item.id === id) }
  get length() { return this.children.length }
  get childElementCount() { return this.length }
  replaceChildren(...items) { this.children = items; this.value = '' }
  close() { this.onclose() }
}
let documentId = 0
const controls = new Map()
const element = selector => {
  if (!controls.has(selector)) controls.set(selector, new Element())
  return controls.get(selector)
}

export async function journey(step, view, world, seed) {
  let random = seed
  const pick = n => ((random = (Math.imul(random, 1664525) + 1013904223) >>> 0) % n)
  const initial = await world.request('state')
  let state = initial
  const intents = []
  const threads = ['scout', 'writer']
  while (threads.length) {
    const thread = threads.splice(pick(threads.length), 1)[0]
    const row = view({ state, thread, page: 'chat' }).rows.find(r => r.action.type === 'message.send')
    const { command } = submit(state, row, { text: `Diagnostic ${thread}`, clientId: world.uuid() })
    const before = state.runs
    world.advance(pick(200))
    state = await world.request('command', command)
    const run = state.runs.at(-1).id
    assert.equal(step({ event: 'correlate', before, after: state.runs }, 'tag').run, run)
    intents.push({ command, run })
  }
  // Lose both replies. One poll spanning both sends cannot identify a run,
  // but a replayed receipt still identifies exactly its own prompt.
  await world.restart()
  state = await world.request('state')
  assert.equal(step({ event: 'correlate', before: initial.runs, after: state.runs }, 'tag').run, '')
  const selected = intents[pick(intents.length)]
  const replay = await world.request('command', selected.command)
  assert.equal(replay.runs.length, state.runs.length)
  assert.equal(step({ event: 'correlate', after: replay.runs, messages: replay.messages,
    clientId: selected.command.clientId }, 'tag').run, selected.run)
  for (const { run } of intents) {
    const next = await world.request('command', { type: 'run.cancel', runId: run })
    assert.equal(step({ event: 'correlate', before: state.runs, after: next.runs }, 'tag').run, run)
    state = next
  }
  assert.equal(step({ event: 'correlate', before: replay.runs, after: state.runs }, 'tag').run, '')
  assert.equal(step({ event: 'correlate', before: state.runs, after: replay.runs.slice(1) }, 'tag').run, '')

  const { path, limit } = step({ event: 'refresh' }, 'fetch')
  assert.equal(path, '/api/diagnostics')
  assert.equal(limit, 128)
  const { events } = await (await world.exchange(path)).json()
  assert.ok(events.some(e => e.run === selected.run && e.outcome === 'replay'))
  const now = Math.max(...events.map(e => e.at))
  const cutoff = now - 86400000
  // Apple's recorder prepends even when the clock moves backwards. Cross
  // the expiry boundary while the stale item is still well inside the cap.
  let local = []
  const times = [cutoff - 1, cutoff, now, now + 60001, now + 60000, now]
  while (times.length < 135 + seed % 10) times.push(now - pick(500))
  for (const at of times) {
    const dates = [at, ...local]
    const { indices } = step({ event: 'display', apple: true, recording: true, now: at, dates }, 'show')
    local = indices.map(i => dates[i])
    assert.deepEqual(local, dates.filter(t => at - t <= 86400000).slice(0, 128))
  }

  const server = [...events]
  server.splice(pick(events.length), 0, { at: now, stage: 'unknown', outcome: 'ok' })
  const browser = times.map((at, i) => ({ at, run: intents[i % 2].run }))
  const feed = [...browser.slice(0, limit), ...server]
  const expected = feed.filter(e => e.stage !== 'unknown' && e.at >= cutoff && e.at <= now + 60000)
    .sort((a, b) => b.at - a.at)
  const { indices } = step({ event: 'display', now, dates: feed.map(e => e.at), local: limit,
    server: server.map(({ stage, outcome }) => ({ stage, outcome })) }, 'show')
  assert.deepEqual(indices, expected.map(e => feed.indexOf(e)))
  const runs = indices.map(i => feed[i].run ?? '')
  const visible = step({ event: 'filter', runs, selected: selected.run }, 'show').indices
  assert.deepEqual(visible, runs.flatMap((id, i) => id === selected.run ? [i] : []))

  const saved = new Map(['document', 'Option', 'fetch'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const realNow = Date.now
  const list = element('#events'), filter = element('#diagnosticRun')
  try {
    globalThis.document = { querySelector: element, createElement: () => new Element() }
    globalThis.Option = Element
    // A new document starts with an empty event cache and no cached limit.
    const web = await import(`./web/diagnostics.mjs?document=${++documentId}`)
    web.clearDiagnostics()
    for (const event of browser.toReversed()) {
      Date.now = () => event.at
      web.record('Send', performance.now(), 'ok', event)
    }
    Date.now = () => now
    const faults = ['cancel', 'outage']
    if (pick(100) < 50) faults.reverse()
    for (const fault of [...faults, 'ok', 'origin', 'auth']) {
      const denied = fault === 'origin' || fault === 'auth'
      if (denied) web.record('Send', performance.now(), 'ok', selected)
      let checked = false
      globalThis.fetch = async (url, { signal }) => {
        assert.equal(url, path)
        const headers = fault === 'origin' ? { origin: 'https://other.invalid' } : fault === 'auth' ? { authorization: '' } : {}
        const response = await world.exchange(url, undefined, headers)
        if (fault === 'cancel') element('#closeDiagnostics').onclick()
        const status = fault === 'outage' ? 503 : response.status
        step({ event: 'response', status, cancelled: signal.aborted }, denied ? 'clear' :
          fault === 'cancel' ? 'ignore' : fault === 'outage' ? 'unavailable' : 'show')
        checked = true
        return status === 200 ? Response.json({ events: server }) : new Response(null, { status })
      }
      await element('#refreshDiagnostics').onclick()
      assert.ok(checked, 'diagnostics swallowed a failed request assertion')
      if (fault === 'ok') {
        assert.deepEqual(list.children.map(row => row.dataset.run), runs)
        filter.value = selected.run
        filter.onchange()
        assert.deepEqual(list.children.flatMap((row, i) => row.hidden ? [] : [i]), visible)
      } else if (fault === 'outage') assert.equal(list.length, expected.filter(e => !e.stage).length)
      else assert.equal(list.length, 0)
    }
    globalThis.fetch = async () => Response.json({ events: [] })
    await element('#refreshDiagnostics').onclick()
    assert.equal(list.length, 0, 'denied events returned on reopen')
    web.clearDiagnostics()
  } finally {
    Date.now = realNow
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
}
