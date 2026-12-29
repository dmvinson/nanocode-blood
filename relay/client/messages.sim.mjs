import assert from 'node:assert/strict'

export function journey(step) {
  const text = 'First\n\n🌲'
  const edited = step({ event: 'edit', text, draft: 'Keep this' })
  const quoted = step({ event: 'quote', text, draft: edited.value })
  assert.equal(quoted.value, 'Keep this\nFirst\n\n🌲\n> First\n> \n> 🌲\n\n')
  const copy = step({ event: 'copy', text, draft: quoted.value })
  assert.equal(copy.value, text)
  assert.equal(step({ event: 'clipboard', ok: false }).effect, 'notice')
  assert.ok(step({ event: 'clipboard', ok: true }).delay > 0)
  assert.equal(step({ event: 'share', text, draft: quoted.value }).value, text)
}
