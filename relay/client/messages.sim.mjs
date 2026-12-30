import assert from 'node:assert/strict'
import { submit } from './commands.sim.mjs'
import { restoreSnapshot, saveSnapshot, snapshot } from './web/storage.mjs'

export async function journey(step, view, world, seed) {
  let state = await world.request('state')
  const thread = state.bots[seed % state.bots.length].id
  const rows = () => view({ state, thread, page: 'chat' }).rows
  const compose = () => rows().find(r => r.kind === 'compose')
  async function send(text) {
    const { command } = submit(state, compose(), { text, clientId: world.uuid() })
    state = await world.request('command', command)
    const message = rows().findLast(r => r.kind === 'mine')
    assert.equal(message.detail, text)
    return message.key
  }

  const id = await send(`First ${seed}\n\n🌲`)
  const drafts = new Map(), outbox = new Map(), storage = new Map()
  const tab = { sessionStorage: { setItem: (k, v) => storage.set(k, v), getItem: k => storage.get(k) } }
  const key = compose().editorKey
  let expected = `Keep ${thread}`
  drafts.set(key, { text: expected })
  const edits = ['edit', 'quote']
  if (seed % 2) edits.reverse()
  const replies = []
  for (const event of edits) {
    const { detail: text } = rows().find(r => r.key === id && r.kind === 'mine')
    assert.equal(step({ event: 'copy', text }, 'clipboard').value, text)
    replies.push(event === 'quote')
    const draft = drafts.get(key).text
    const result = step({ event, text, draft }, 'draft')
    expected += '\n' + (event === 'edit' ? text : text.split('\n').map(line => `> ${line}`).join('\n') + '\n\n')
    assert.equal(result.value, expected)
    drafts.set(key, { text: result.value })
    assert.ok(saveSnapshot(snapshot(drafts, outbox), tab))
    drafts.clear()
    await world.restart()
    state = await world.request('state')
    restoreSnapshot(tab, drafts, outbox)
    assert.equal(drafts.get(compose().editorKey).text, expected)
  }
  // Clipboard callbacks can arrive after a newer edit. Neither copy nor share exports the draft.
  for (const ok of replies.reverse()) {
    const result = step({ event: 'clipboard', ok }, ok ? 'label' : 'notice')
    if (ok) assert.ok(result.delay > 0 && result.value === 'Copied')
    else assert.match(result.value, /unavailable/)
  }
  const original = rows().find(r => r.key === id && r.kind === 'mine').detail
  assert.equal(step({ event: 'share', text: original, draft: drafts.get(key).text }, 'share').value, original)
  const sent = await send(drafts.get(key).text)
  await world.restart()
  state = await world.request('state')
  assert.equal(rows().find(r => r.key === sent).detail, expected)
  assert.equal(rows().find(r => r.key === id).detail, original)
}
