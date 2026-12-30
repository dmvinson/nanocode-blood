import assert from 'node:assert/strict'

export function journey(step) {
  const read = step({ event: 'read' }, 'read')
  assert.equal(read.limit, 128 * 1024 + 1)
  const file = { event: 'file', bytes: read.limit - 1, utf8: true, name: 'sample.txt' }
  const attachment = step(file, 'attach')
  assert.equal(attachment.mime, 'text/plain')
  assert.equal(attachment.name, file.name)
  for (const invalid of [{ bytes: read.limit }, { bytes: 0 }, { utf8: false }, { nul: true }, { name: ' ' }, { nameUnits: 256 }]) {
    const result = step({ ...file, ...invalid })
    assert.equal(result.effect, 'none')
    assert.ok(result.message)
  }
  assert.equal(step({ ...file, attached: true }).effect, 'none')
  step({ event: 'remove' }, 'remove')
  step({ event: 'cancelImport' }, 'clear')
  step({ ...file, cancelled: true }, 'none')
  assert.equal(step({ event: 'importError', cancelled: true }).message, '')
  assert.match(step({ event: 'importError' }).message, /open/)

  // Leave during an encode, start again, then deliver the old completion last.
  const interrupted = step({ event: 'photo' }, 'encode')
  step({ event: 'cancelImport' }, 'clear')
  const fresh = step({ event: 'photo' }, 'encode')
  const jpeg = { event: 'jpeg', bytes: 80 }
  step({ ...jpeg, attempt: interrupted.attempt, cancelled: true }, 'none')
  const recovered = step({ ...jpeg, attempt: fresh.attempt }, 'attach')
  assert.equal(recovered.mime, 'image/jpeg')
  step({ ...jpeg, attempt: interrupted.attempt, attached: true }, 'none')

  let image = step({ event: 'photo' })
  for (const size of [1600, 1024, 768, 512, 320]) {
    for (const quality of [82, 55]) {
      assert.deepEqual([image.effect, image.size, image.quality], ['encode', size, quality])
      image = step({ event: 'jpeg', attempt: image.attempt, bytes: read.limit })
    }
  }
  assert.equal(image.effect, 'none')
  assert.match(image.message, /photo/)
  const photo = step({ event: 'jpeg', bytes: read.limit - 1 })
  assert.deepEqual([photo.effect, photo.name, photo.mime], ['attach', 'Photo.jpg', 'image/jpeg'])
  assert.equal(step({ event: 'jpeg', bytes: 8, cancelled: true }).effect, 'none')
  assert.match(step({ event: 'jpeg', failed: true }).message, /photo/)

  let voice = {}
  let session = 'first'
  function dictate(event, facts = {}, effect) {
    const result = step({ event, voice, session, ...facts }, effect)
    voice = result.voice
    return result
  }
  function listen(staleSession) {
    dictate('start', { available: true }, 'speech')
    dictate('speech', { allowed: true }, 'microphone')
    if (staleSession) {
      dictate('microphone', { session: staleSession, allowed: true, available: true }, 'none')
      assert.equal(voice.session, session)
      assert.equal(voice.phase, 'microphone')
    }
    dictate('microphone', { allowed: true, available: true }, 'open')
    dictate('audio', { available: true }, 'record')
  }
  assert.match(dictate('start').message, /On-device/)
  dictate('start', { available: true })
  assert.match(dictate('speech', { failed: true }, 'release').message, /On-device/)
  dictate('start', { available: true })
  assert.match(dictate('speech', { restricted: true }).message, /restricted/)
  dictate('start', { available: true })
  dictate('speech', { allowed: true })
  assert.match(dictate('microphone', {}, 'release').message, /microphone/)
  assert.equal(voice.phase, 'idle')
  session = 'granted'
  listen('first')
  assert.equal(voice.phase, 'listening')
  assert.equal(dictate('audioError').effect, 'release')
  listen()
  assert.equal(dictate('result', { text: 'partial' }).effect, 'none')
  assert.equal(dictate('cancel').effect, 'release')
  session = 'second'
  listen()
  assert.equal(dictate('result', { session: 'first', final: true, text: 'late' }).voice.session, session)
  assert.equal(dictate('interrupt').effect, 'release')
  session = 'third'
  listen()
  dictate('result', { text: '  words  ' })
  const stop = dictate('stop', {}, 'endAudio')
  assert.equal(stop.seconds, 3)
  assert.equal(dictate('timeout', { draft: 'edited' }, 'insert').draft, 'edited words')
  assert.equal(dictate('result', { text: 'duplicate', final: true }).effect, 'none')
  session = 'fourth'
  listen()
  dictate('stop')
  dictate('result', { text: '\u3000last\u00a0' })
  assert.equal(dictate('leave', { draft: 'line\n' }).draft, 'line\nlast')
  session = 'fifth'
  listen()
  assert.equal(dictate('result', { text: 'done', final: true }).draft, 'done')
  assert.equal(dictate('timeout').effect, 'none')
  session = 'interrupted-finalization'
  listen()
  dictate('result', { text: 'partial' })
  dictate('stop')
  assert.equal(dictate('result', { failed: true, draft: 'edited' }, 'insert').draft, 'edited partial')
  dictate('timeout', {}, 'none')

  step({ event: 'enable' }, 'authorize')
  assert.match(step({ event: 'authorization', current: true }, 'message').message, /Settings/)
  assert.equal(step({ event: 'authorization', allowed: true, current: false }).effect, 'none')
  step({ event: 'authorization', allowed: true, current: true }, 'enable')
  const on = { enabled: true, current: true }
  const running = { id: 'one', status: 'running' }
  const done = { ...running, status: 'completed', text: 'private' }
  const other = { id: 'two', status: 'completed' }
  const snapshot = { event: 'snapshot', enabled: true, before: [running], after: [done] }
  assert.equal(step(snapshot, 'notify').message, 'A task is complete.')
  step({ ...snapshot, before: [], after: [done, other] }, 'notify')
  for (const facts of [{ focused: true }, { enabled: false },
    { before: [done, other], after: [other, done] }, { after: [{ ...running, status: 'failed' }] }])
    step({ ...snapshot, ...facts }, 'none')
  assert.match(step({ event: 'registrationError', ...on }).message, /retry/)
  step({ event: 'token', ...on }, 'upload')
  assert.match(step({ event: 'response', ...on, status: 500 }).message, /unavailable/)
  step({ event: 'restore', ...on }, 'settings')
  step({ event: 'settings', ...on, provisional: true }, 'register')
  assert.equal(step({ event: 'settings', ...on, allowed: true, expired: true }).effect, 'none')
  assert.equal(step({ event: 'token', ...on, expired: true }).effect, 'none')
  step({ event: 'settings', ...on, allowed: false }, 'unregister')
  step({ event: 'token', current: true, enabled: false }, 'none')
  assert.match(step({ event: 'response', removing: true, status: 0 }).message, /pending/)
  assert.equal(step({ event: 'restore', installed: true }).effect, 'unregister')
  step({ event: 'response', removing: true, status: 204 }, 'forget')
  step({ event: 'disable' }, 'disconnect')
  assert.equal(step({ event: 'response', ...on, removing: true, status: 204 }).effect, 'none')
}
