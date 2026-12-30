import assert from 'node:assert/strict'
import { composerMedia } from './web/media.mjs'
import { submit } from './commands.sim.mjs'

// Supply only the browser surfaces the composer touches. Hold encodes, speech
// callbacks and timers until the schedule delivers them, even after cancellation.
async function compose(seed) {
  const controls = [], encodes = [], edits = []
  const form = { isConnected: true, prepend() {} }, send = {}, draft = {}
  const input = { value: 'Trip', focus() {}, dispatchEvent() { edits.push(this.value) } }
  let session = seed, engine, timer, open = 0
  class Speech {
    static available({ processLocally }) { return processLocally && Speech.ready ? 'available' : 'unavailable' }
    start() { engine = this }
    abort() { this.aborted = true }
    stop() { this.stopped = true }
    result(transcript, isFinal = false) { this.onresult({ results: [{ 0: { transcript }, isFinal }] }) }
  }
  Speech.prototype.processLocally = false
  const platform = {
    window: {}, isSecureContext: true,
    crypto: { getRandomValues: words => words.fill(++session) },
    setTimeout(fn, ms) { return timer = { fn, ms } },
    clearTimeout(id) { if (id === timer) timer = undefined },
    createImageBitmap() { open++; return { width: 3200, height: 1600, close() { open-- } } },
    document: { createElementNS: namespaceURI => ({ namespaceURI, setAttribute() {}, append() {} }),
      createElement: tag => tag === 'canvas' ? {
      getContext: () => ({ drawImage() {} }),
      toBlob(done, type, quality) { encodes.push({ done, type, quality, width: this.width, height: this.height }) },
    } : { dataset: {}, append(...nodes) { controls.push(...nodes) }, toggleAttribute() {},
      replaceChildren(content) { this.textContent = typeof content === 'string' ? content : '' } } },
  }
  const saved = new Map(Object.keys(platform).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  try {
    Object.assign(globalThis, platform)
    composerMedia(form, input, send, () => draft, file => { draft.attachment = file })
    const [attach, dictate, cancel, picker, status] = controls
    function pick(file) {
      picker.files = [file]
      return picker.onchange()
    }
    const limit = 128 * 1024, text = 'x'.repeat(limit), name = `trip-${seed}.txt`
    for (const file of [new File([''], name), new File([text + 'x'], name), new File(['\0'], name),
      new File([Uint8Array.of(255)], name), new File(['x'], ' '), new File(['x'], '😀'.repeat(128)),
      { type: 'text/plain', slice() { throw Error('unreadable') } }]) {
      await pick(file)
      assert.ok(status.textContent && !draft.attachment && !send.disabled)
    }
    assert.match(status.textContent, /open/)
    const abandoned = pick(new File(['cancelled'], name))
    cancel.onclick()
    await abandoned
    assert.ok(!draft.attachment && !status.textContent)
    await pick(new File([text], name))
    const file = draft.attachment
    assert.deepEqual(file, { name, type: 'text/plain', data: btoa(text) })
    await pick(new File(['replacement'], name))
    assert.equal(draft.attachment, file)
    attach.onclick()
    assert.ok(!draft.attachment && input.required)

    const photo = () => pick(new File([], 'camera.png', { type: 'image/png' }))
    async function encode(attempt, bytes) {
      const { done, width, height, type, quality } = encodes.shift()
      const size = [1600, 1024, 768, 512, 320][attempt >> 1]
      assert.deepEqual([width, height, type, quality], [size, size / 2, 'image/jpeg', attempt % 2 ? .55 : .82])
      done(bytes && new Blob([bytes], { type }))
      await Promise.resolve()
    }
    const oversized = photo()
    await Promise.resolve()
    for (let i = 0; i < 10; i++) await encode(i, text + 'x')
    assert.equal(encodes.length, 0)
    await oversized
    assert.match(status.textContent, /photo/)
    const broken = photo()
    await Promise.resolve()
    await encode(0, null)
    await broken
    assert.match(status.textContent, /photo/)
    const cancelled = photo()
    await Promise.resolve()
    const late = encodes.shift()
    cancel.onclick()
    const fresh = photo()
    await Promise.resolve()
    const release = async () => {
      late.done(new Blob(['old'], { type: late.type }))
      await cancelled
    }
    if (seed % 2) {
      await release()
      assert.ok(send.disabled && !draft.attachment)
    }
    const attempts = seed % 10
    for (let i = 0; i < attempts; i++) await encode(i, text + 'x')
    await encode(attempts, text)
    await fresh
    if (!(seed % 2)) await release()
    assert.equal(open, 0)
    const image = draft.attachment
    assert.deepEqual(image, { name: 'Photo.jpg', type: 'image/jpeg', data: btoa(text) })

    // Neither a missing API nor an unavailable local language may start capture.
    await dictate.onclick()
    assert.match(status.textContent, /On-device/)
    window.SpeechRecognition = Speech
    await dictate.onclick()
    assert.match(status.textContent, /On-device/)
    assert.ok(!engine && !send.disabled)
    Speech.ready = true
    const endings = ['cancel', 'interrupt', 'timeout', 'leave', 'final', 'error', 'denied', 'noAudio']
    for (let i = 0; i < endings.length; i++) {
      const end = endings[(i + seed) % endings.length]
      const stale = engine, count = edits.length
      await dictate.onclick()
      assert.ok(send.disabled && engine.processLocally && !engine.aborted)
      stale?.onaudiostart()
      const prior = input.value
      if (end === 'denied') {
        engine.onerror({ error: 'not-allowed' })
        assert.match(status.textContent, /microphone/)
      } else if (end === 'noAudio') {
        engine.onend()
        assert.match(status.textContent, /microphone/)
      } else {
        engine.onaudiostart()
        assert.equal(dictate.textContent, 'Stop')
        engine.result(`  ${end}  `)
        stale?.result('late', true)
        assert.equal(input.value, prior)
        if (end === 'cancel') cancel.onclick()
        else if (end === 'interrupt') engine.onerror({ error: 'aborted' })
        else if (end === 'final') engine.result('final', true)
        else {
          dictate.onclick()
          assert.ok(engine.stopped && timer.ms === 3000)
          input.value += end === 'leave' ? '\n' : ' edited'
          if (end === 'leave') form.cancelMedia('leave')
          if (end === 'error') engine.onerror({ error: 'network' })
          if (end === 'timeout') timer.fn()
        }
      }
      engine.result('duplicate', true)
      engine.onend()
      const suffix = { timeout: ' edited timeout', leave: '\nleave', final: ' final', error: ' edited error' }[end]
      assert.equal(input.value, prior + (suffix ?? ''))
      assert.deepEqual(edits.slice(count), suffix ? [input.value] : [])
      assert.ok(!send.disabled && !timer && engine.aborted && draft.attachment === image)
    }
    return { file, image, text: input.value }
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
}

export async function journey(step, view, world, seed) {
  const { file, image, text } = await compose(seed)
  let state = await world.request('state')
  let checked = false, allowed = false, expired = false
  function tab(event, facts = {}) {
    const plan = step({ event, tab: true, enabled: checked, allowed, expired, ...facts })
    if (plan.effect === 'enable' || plan.effect === 'disconnect') checked = plan.effect === 'enable'
    return plan
  }
  function toggle(permission) {
    checked = true
    assert.equal(tab('enable').effect, 'authorize')
    allowed = permission
    const reply = tab('authorization')
    assert.equal(checked, allowed && !expired, 'tab retained alerts after permission denial or sign-out')
    if (!allowed) assert.match(reply.message, /browser settings/)
  }
  toggle(false)
  toggle(true)
  assert.equal(tab('restore').effect, 'enable')

  const installation = world.uuid()
  let enabled = false, installed = false, current = false
  function phone(event, facts = {}) {
    const plan = step({ event, enabled, installed, current, expired, ...facts })
    if (['settings', 'authorize'].includes(plan.effect)) current = true
    if (plan.effect === 'enable') enabled = true
    if (plan.effect === 'unregister') enabled = current = false
    if (plan.effect === 'disconnect') current = false
    if (plan.effect === 'upload') installed = true
    if (plan.effect === 'forget') installed = false
    return plan
  }
  async function register(removing, lost = false) {
    const token = removing ? null : 'ab'.repeat(32)
    const response = await world.exchange('/api/notifications', { token, installation })
    assert.equal(response.status, 204)
    const reply = phone('response', { removing, status: lost ? 0 : response.status })
    if (lost) assert.match(reply.message, removing ? /pending/ : /unavailable/)
    assert.equal(installed, !removing || lost)
  }
  assert.equal(phone('enable').effect, 'authorize')
  assert.match(phone('authorization', { allowed: false }).message, /Settings/)
  assert.ok(!enabled)
  assert.equal(phone('enable').effect, 'authorize')
  assert.equal(phone('authorization', { allowed: true }).effect, 'enable')
  assert.match(phone('registrationError').message, /retry/)
  assert.equal(phone('restore').effect, 'settings')
  assert.equal(phone('settings', { provisional: true }).effect, 'register')
  for (const lost of [true, false]) {
    assert.equal(phone('token').effect, 'upload')
    await register(false, lost)
  }

  // Drive the Worker at the assignment boundary, not the model network. Both
  // foreground clients consume the same adjacent durable snapshots.
  async function complete(attachment, mode, pushCount) {
    const row = view({ page: 'chat', thread: 'scout', state }).rows.find(r => r.kind === 'compose')
    const { command } = submit(state, row, { text, attachment: !!attachment, clientId: world.uuid() })
    state = await world.request('command', { ...command, attachment })
    const message = state.messages.find(m => m.clientId === command.clientId)
    assert.equal(message.text, text)
    if (attachment) {
      assert.deepEqual(message.attachment, { ...attachment, data: '' })
      const screen = view({ page: 'chat', thread: 'scout', state })
      assert.equal(screen.rows.find(r => r.key === message.id).detail, `${text}\n${attachment.name}`)
      assert.equal(screen.inbox[0].detail, `${text}\n${attachment.name}`)
      assert.ok(!JSON.stringify(screen).includes(attachment.data))
    }
    const run = state.runs.find(r => r.messageId === message.id)
    const assignment = world.inbox.storage.kv.get(run.id)
    await world.workspace.claim(assignment)
    const before = (await world.request('state')).runs
    if (mode === 'revoke') allowed = false
    await world.workspace.finish(assignment, { text: 'Private reply', failed: mode === 'failure' }, false)
    await world.drain()
    state = await world.request('state')
    assert.equal(state.runs.find(r => r.id === run.id).status, mode === 'failure' ? 'failed' : 'completed')
    assert.equal(world.pushes, pushCount)
    const snapshot = { before, after: state.runs, focused: mode === 'focused' }
    const desktop = step({ event: 'snapshot', enabled: true, ...snapshot })
    const browser = tab('snapshot', snapshot)
    const notify = mode !== 'focused' && mode !== 'failure'
    assert.equal(desktop.effect, notify ? 'notify' : 'none')
    assert.equal(browser.effect, mode === 'revoke' ? 'disconnect' : notify ? 'notify' : 'none')
    assert.equal(checked, allowed)
    for (const plan of [desktop, browser]) if (plan.effect === 'notify') assert.equal(plan.message, 'A task is complete.')
    assert.equal(tab('snapshot', { before: state.runs, after: state.runs.toReversed() }).effect, 'none')
  }
  await world.restart()
  const modes = seed % 2 ? ['focused', 'revoke'] : ['revoke', 'focused']
  for (const [i, attachment] of [file, image].entries()) {
    await complete(attachment, modes[i], i + 1)
    if (!checked) toggle(true)
  }
  await world.request('state', undefined, 401, { authorization: 'expired' })
  expired = true
  assert.equal(phone('settings', { allowed: true }).effect, 'none')
  assert.equal(phone('token').effect, 'none')
  await world.request('state')
  expired = false
  assert.equal(phone('restore').effect, 'settings')
  assert.equal(phone('settings', { allowed: false }).effect, 'unregister')
  await register(true, true)
  await world.restart()
  assert.equal(phone('restore').effect, 'unregister')
  await register(true)
  await complete(undefined, 'failure', 2)
  await complete(undefined, 'background', 2)
  allowed = false
  assert.equal(tab('settings').effect, 'disconnect')
  assert.equal(phone('enable').effect, 'authorize')
  assert.equal(phone('disable').effect, 'disconnect')
  assert.equal(phone('authorization', { allowed: true }).effect, 'none')
  await world.request('state', undefined, 401, { authorization: 'expired' })
  expired = true
  toggle(true)
  assert.equal(phone('token').effect, 'none')
  assert.ok(!enabled && !installed && !checked)
}
