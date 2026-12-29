import assert from 'node:assert/strict'

export function journey(step) {
  const read = step({ event: 'read' })
  assert.equal(read.limit, 128 * 1024 + 1)
  const file = { event: 'file', bytes: read.limit - 1, utf8: true, name: 'sample.txt' }
  const attachment = step(file)
  assert.equal(attachment.effect, 'attach')
  assert.equal(attachment.mime, 'text/plain')
  assert.equal(attachment.name, file.name)
  for (const invalid of [{ bytes: read.limit }, { bytes: 0 }, { utf8: false }, { nul: true }]) {
    const result = step({ ...file, ...invalid })
    assert.equal(result.effect, 'none')
    assert.ok(result.message)
  }
  assert.equal(step({ ...file, attached: true }).effect, 'none')
  assert.equal(step({ event: 'remove' }).effect, 'remove')
  assert.equal(step({ event: 'cancelImport' }).effect, 'clear')
  assert.equal(step({ ...file, cancelled: true }).effect, 'none')
  assert.equal(step({ event: 'importError', cancelled: true }).message, '')
  assert.match(step({ event: 'importError' }).message, /open/)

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
  function dictate(event, facts = {}) {
    const result = step({ event, voice, session, ...facts })
    voice = result.voice
    return result
  }
  function listen() {
    assert.equal(dictate('start', { available: true }).effect, 'speech')
    assert.equal(dictate('speech', { allowed: true }).effect, 'microphone')
    assert.equal(dictate('microphone', { allowed: true, available: true }).effect, 'open')
    assert.equal(dictate('audio', { available: true }).effect, 'record')
  }
  assert.match(dictate('start').message, /On-device/)
  dictate('start', { available: true })
  assert.match(dictate('speech', { restricted: true }).message, /restricted/)
  dictate('start', { available: true })
  dictate('speech', { allowed: true })
  assert.match(dictate('microphone').message, /microphone/)
  listen()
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
  const stop = dictate('stop')
  assert.deepEqual([stop.effect, stop.seconds], ['endAudio', 3])
  assert.equal(dictate('timeout', { draft: 'edited' }).draft, 'edited words')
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

  assert.equal(step({ event: 'enable' }).effect, 'authorize')
  assert.match(step({ event: 'authorization', current: true }).message, /Settings/)
  assert.equal(step({ event: 'authorization', allowed: true, current: false }).effect, 'none')
  assert.equal(step({ event: 'authorization', allowed: true, current: true }).effect, 'enable')
  const on = { enabled: true, current: true }
  assert.match(step({ event: 'registrationError', ...on }).message, /retry/)
  assert.equal(step({ event: 'token', ...on }).effect, 'upload')
  assert.match(step({ event: 'response', ...on, status: 500 }).message, /unavailable/)
  assert.equal(step({ event: 'restore', ...on }).effect, 'settings')
  assert.equal(step({ event: 'settings', ...on, provisional: true }).effect, 'register')
  assert.equal(step({ event: 'settings', ...on, allowed: true, expired: true }).effect, 'none')
  assert.equal(step({ event: 'token', ...on, expired: true }).effect, 'none')
  assert.equal(step({ event: 'settings', ...on, allowed: false }).effect, 'unregister')
  assert.equal(step({ event: 'token' }).effect, 'none')
  assert.match(step({ event: 'response', removing: true, status: 0 }).message, /pending/)
  assert.equal(step({ event: 'restore', installed: true }).effect, 'unregister')
  assert.equal(step({ event: 'response', removing: true, status: 204 }).effect, 'forget')
  assert.equal(step({ event: 'disable' }).effect, 'disconnect')
  assert.equal(step({ event: 'response', ...on, removing: true, status: 204 }).effect, 'none')
}
