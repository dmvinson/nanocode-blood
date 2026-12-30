import assert from 'node:assert/strict'

export function journey(step) {
  const now = 1800000000000
  assert.equal(step({ event: 'refresh' }, 'fetch').path, '/api/diagnostics')
  step({ event: 'response', status: 200 }, 'show')
  const dates = [now - 86400001, now - 86400000, now, now + 60001, now]
  const { indices } = step({ event: 'display', now, dates })
  assert.deepEqual(indices, [2, 4, 1])
  const runs = indices.map(i => i === 4 ? 'other' : 'queued')
  assert.deepEqual(step({ event: 'filter', runs, selected: 'queued' }).indices, [0, 2])
  const message = { id: 'prompt', clientId: 'receipt', threadId: 'a', author: 'user', text: 'Hello' }
  const run = { id: 'first', messageId: message.id, threadId: 'a', botId: 'a', status: 'running', text: '' }
  const other = { ...run, id: 'second', messageId: 'different' }
  const before = [other, run], after = [{ ...run, text: 'Hi' }, other]
  assert.equal(step({ event: 'correlate', before, after }, 'tag').run, run.id)
  assert.equal(step({ event: 'correlate', before, after: [after[0], { ...other, status: 'failed' }] }).run, '')
  assert.equal(step({ event: 'correlate', before, after: [after[0]] }).run, '')
  assert.equal(step({ event: 'correlate', after, messages: [message], clientId: message.clientId }).run, run.id)
  step({ event: 'response', status: 403 }, 'clear')
  step({ event: 'response', status: 503 }, 'unavailable')
  step({ event: 'response', status: 200, cancelled: true }, 'ignore')
}
