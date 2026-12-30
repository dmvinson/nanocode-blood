import assert from 'node:assert/strict'
import { submit } from './commands.sim.mjs'
import { storage } from './drafts.sim.mjs'
import { clientStep, syncDecision } from './web/view.mjs'
import { restoreSnapshot, saveSnapshot, snapshot } from './web/storage.mjs'
import { watchRelease } from './web/release.mjs'

export async function journey(step, view, world, seed) {
  let state, target = -1, connected = false, signedOut = false
  const current = () => state?.revision ?? -1
  const decide = facts => syncDecision({ current: current(), target, connected, signedOut, ...facts })
  const transport = (event, facts, want) => step({ event, current: current(), signedOut, ...facts }, want)
  const screen = (page = 'chat') => view({ state, thread: 'scout', page })
  const get = async (headers = {}) => {
    transport('refresh', {}, 'refresh')
    const { path } = transport('begin', {}, 'request')
    assert.equal(path, state ? `/api/state?since=${current()}` : '/api/state')
    const response = await world.exchange(path, undefined, headers)
    transport('refresh', { refreshing: true }, 'stop')
    return response
  }
  async function deliver(response, facts = {}) {
    const { status } = response
    const plan = decide({ ...facts, status })
    let reply = transport('response', { ...facts, status, plan })
    if (reply.effect === 'snapshot' || reply.effect === 'decode') {
      const body = await response.json()
      const next = reply.effect === 'snapshot' ? body : undefined
      reply = transport('response', { ...facts, status, body: true, message: body.error,
        plan: decide({ ...facts, status, state: next }) })
      if (next) {
        assert.equal(reply.effect, next.revision > current() ? 'apply' : 'accept')
        if (reply.effect === 'apply') state = next
      }
    }
    if (reply.effect === 'signOut') { signedOut = true; state = undefined }
    return reply
  }
  function poll(ok, ms) {
    const plan = transport('poll', { ok, plan: decide({ pollOK: ok }) }, 'schedule')
    assert.equal(plan.ms, ms)
    assert.equal(plan.ready, ok && target <= current())
    world.advance(ms)
  }
  async function subscribe(origin) {
    const { protocol, hostname } = new URL(origin)
    const start = transport('subscribe', { apple: true, protocol, hostname })
    if (start.effect !== 'connect') return
    const url = new URL(start.path, origin)
    url.protocol = `${start.route}:`
    assert.equal(url.protocol, 'wss:', 'sent a workspace subscription over plaintext')
    const { webSocket } = await world.exchange(url.pathname, undefined, { upgrade: 'websocket' })
    connected = !!webSocket
    return webSocket
  }
  const webSocket = await subscribe('http://remote.invalid') ?? await subscribe('https://remote.invalid')
  const first = await get(), delayed = first.clone()
  assert.equal((await deliver(first)).feedback, 'clearAll')
  const compose = screen().rows.find(r => r.kind === 'compose')
  const { command } = submit(state, compose, { clientId: world.uuid(), text: `Status ${seed}` })
  const begin = { command: true, op: command.type, client: true }
  const start = transport('begin', begin, 'request')
  const queued = clientStep('drafts', { event: 'enqueue', intent: command })
  const lost = await world.exchange(start.path, queued.command)
  const duplicate = transport('begin', { ...begin, busy: start.exclusive })
  if (duplicate.effect === 'request') await world.exchange(duplicate.path, { ...queued.command, clientId: world.uuid() })
  assert.equal((await world.request('state')).runs.length, 1, 'double tap queued two runs')
  assert.equal(lost.status, 200)
  const receipt = { ...begin, chat: start.chat, clientId: queued.send, outbox: queued.outbox }
  const failure = transport('failure', { ...receipt, errorName: 'TimeoutError', plan: decide(receipt) }, 'fail')
  assert.equal(failure.feedback, 'notice')
  const frames = webSocket.frames.slice()
  assert.ok(frames.at(-1) > current())
  if (seed & 1) frames.reverse()
  for (const revision of [...frames, ...frames.toReversed()]) {
    const hint = transport('hint', { revision, plan: decide({ event: revision }) }, 'hint')
    assert.equal(hint.target, Math.max(target, revision))
    target = hint.target
    assert.equal(hint.wake, target > current())
  }
  poll(true, 100)
  await deliver(await get())
  assert.equal(current(), target)
  assert.equal((await deliver(delayed)).effect, 'accept')
  assert.equal((await deliver(lost)).effect, 'accept')
  const { confirmed } = decide({ state, status: 200, outbox: receipt.outbox })
  assert.deepEqual(confirmed, [command.clientId])
  receipt.outbox = clientStep('drafts', { event: 'settle', outbox: receipt.outbox, confirmed }).outbox
  transport('failure', { ...receipt, plan: decide(receipt) }, 'accept')
  poll(true, 15000)
  const revision = Number.MAX_SAFE_INTEGER + 1
  const invalid = transport('hint', { revision, plan: decide({ event: revision }) })
  if (invalid.effect === 'close') { webSocket.close(); connected = false }
  const frameCount = webSocket.frames.length
  const retry = transport('close', { plan: decide() }, 'schedule')
  assert.ok(retry.wake && retry.ms === 3000)
  world.advance(retry.ms)
  const dropped = await get()
  const failed = transport('failure', { errorName: 'TimeoutError', plan: decide({ status: 0 }) })
  poll(failed.effect === 'accept', 1200)
  const unchanged = await deliver(await get())
  assert.ok(unchanged.unchanged && unchanged.feedback === 'recover' && failed.feedback === 'syncError')
  await world.restart()
  while (await world.tick()) {}
  await deliver(await get())
  assert.equal(webSocket.frames.length, frameCount, 'closed socket received a publication')
  assert.equal(screen().inbox[0].detail, 'Published')
  await deliver(dropped)
  assert.equal(screen().inbox[0].detail, 'Published')
  const before = current()
  const remember = screen('memory').rows.find(r => r.action.type === 'memory.add')
  const stale = submit(state, remember, { text: 'Pending' }).command
  const denied = await world.exchange(start.path, stale, { origin: 'https://other.invalid' })
  assert.equal(denied.status, 403)
  assert.equal((await deliver(denied, { command: true, op: stale.type })).effect, 'fail')
  assert.equal(current(), before)
  await deliver(await world.exchange(start.path, stale), { command: true, op: stale.type })
  assert.ok(current() > before)

  // A new release may land between the clean check and the final GET. Vary
  // which host event wins that window; each must block a reload on its own.
  const drafts = new Map(), outbox = new Map(), controls = new Map()
  const meta = { content: 'a'.repeat(64) }
  let interval, visible, delay, published = 'X'.repeat(64), reloads = 0, saves = 0, reads = 0
  let busy = false, refreshing = false, interrupt
  const tab = {
    ...storage(),
    location: { hostname: 'localhost', reload() { reloads++ } },
    AbortSignal: { timeout: () => new AbortController().signal },
    fetch: path => new Response(path === '/release.txt' ? published : ''),
    setInterval(fn, ms) { interval = fn; delay = ms },
    document: {
      hidden: false,
      addEventListener(name, fn) { if (name === 'visibilitychange') visible = fn },
      querySelector(selector) {
        if (selector === 'meta[name="relay-release"]') return meta
        if (selector.includes('textarea:focus')) return controls.get('focus')
        return controls.get(selector) ?? (selector.startsWith('#') ? {} : null)
      },
    },
  }
  function mount() {
    watchRelease(tab, () => ({ idle: screen().idle, current: current(), signedOut, refreshing,
      plan: decide(), busy, drafts, outbox }), async () => {
      const response = await get()
      interrupt?.()
      const result = await deliver(response)
      reads++
      return result.unchanged
    }, () => {
      saves++
      return saveSnapshot(snapshot(drafts, outbox), tab)
    })
  }
  mount()
  assert.equal(delay, 2000)
  world.advance(delay)
  await interval()
  assert.equal(reads, 0, 'invalid release started an update')
  published = 'b'.repeat(64)
  const editor = screen().rows.find(r => r.kind === 'compose')
  const changes = [
    () => drafts.set(editor.editorKey, { text: 'Unsent' }),
    () => {
      const { command: intent } = submit(state, editor, { text: 'Unsent', clientId: world.uuid() })
      const plan = clientStep('drafts', { event: 'enqueue', composing: true, intent })
      outbox.set(plan.send, { command: plan.command })
    },
    () => { tab.document.hidden = true },
    () => controls.set('focus', editor),
    () => controls.set('#find', { value: 'Scout' }),
    () => controls.set('form [name="credential"]', screen('connections').rows.find(r => r.kind === 'setup')),
    () => controls.set('#syncError', { textContent: failed.notice }),
    () => controls.set('#notice', { textContent: failure.notice }),
    () => { busy = transport('begin', { command: true, op: stale.type }).exclusive },
    () => { refreshing = transport('refresh', {}).effect === 'refresh' },
  ]
  let random = seed
  while (changes.length) {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0
    interrupt = changes.splice(random % changes.length, 1)[0]
    const prior = reads
    await visible()
    assert.equal(reads, prior + 1, 'release check did not complete the final GET')
    assert.equal(saves, 0, `release overwrote work during ${interrupt}`)
    assert.equal(reloads, 0)
    controls.clear()
    outbox.clear()
    drafts.clear()
    tab.document.hidden = busy = refreshing = false
  }
  interrupt = undefined
  const recipient = 'recipient:writer'
  drafts.set(recipient, 'writer')
  for (const full of [true, false]) {
    tab.sessionStorage.full = full
    world.advance(delay)
    await interval()
    assert.equal(saves, full ? 1 : 2)
    assert.equal(reloads, full ? 0 : 1)
    if (full) assert.equal(tab.disk.size, 0)
  }
  await visible()
  assert.equal(reloads, 1, 'old document reloaded twice')
  drafts.clear()
  restoreSnapshot(tab, drafts, outbox)
  assert.equal(drafts.get(recipient), 'writer')
  meta.content = published
  mount()
  await visible()
  assert.equal(tab.sessionStorage.getItem('relay.reload'), null)
  drafts.clear()
  assert.ok(saveSnapshot(snapshot(drafts, outbox), tab))
  assert.equal(tab.disk.size, 0)
  const forbidden = await get({ origin: 'https://other.invalid' })
  assert.equal(forbidden.status, 403)
  assert.equal((await deliver(forbidden)).effect, 'signOut')
  transport('close', { plan: decide() }, 'stop')
  transport('begin', {}, 'stop')
}
