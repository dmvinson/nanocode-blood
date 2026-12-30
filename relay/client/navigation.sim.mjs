import assert from 'node:assert/strict'

export function journey(step, view) {
  const key = 'a+b/é'
  const title = 'read/#1'
  const state = {
    bots: [{ id: 'bot', name: 'Bot' }], threads: [{ id: key, name: 'Room', botIds: ['bot'] }],
    messages: [], runs: [], pack: [], camps: [], campId: '', expenses: [], note: '', memories: [], approvals: [],
    mcp: { connections: [{ id: key, name: 'Library', kind: 'fixture', auth: 'none', grants: [],
      tools: [{ name: title, description: 'Read one', readOnly: true, inputSchema: {} }] }] },
  }
  const threadLink = step({ event: 'link', kind: 'thread', key }).href
  assert.equal(threadLink, '#chat/a%2Bb%2F%C3%A9')
  const chat = step({ event: 'hash', target: threadLink.slice(1) })
  assert.equal(chat.thread, key)
  assert.equal(view({ state, thread: chat.thread, ...chat.route }).rows.find(r => r.kind === 'compose').key, key)
  const apps = step({ event: 'hash', thread: chat.thread, target: 'apps/notes', previous: 'apps/notes' })
  assert.equal(apps.route.page, 'notes')
  assert.equal(apps.href, threadLink)
  assert.equal(apps.changed, false)
  assert.equal(apps.clearFind, false)
  assert.equal(chat.clearSearch, false)
  assert.equal(chat.clearFind, true)
  assert.equal(step({ event: 'tab', target: 'apps', platform: 'mac' }).clearFind, true)
  assert.equal(step({ event: 'open', target: 'apps', platform: 'mac' }).clearFind, false)
  const settings = step({ event: 'hash', target: 'settings' })
  assert.equal(settings.showSettings, true)
  assert.equal(settings.section, 'chat')
  assert.equal(step({ event: 'hash', target: 'settings', previous: 'settings' }).showSettings, false)
  assert.equal(settings.back, '#inbox')
  assert.equal(step({ event: 'open', platform: 'mac', target: 'settings' }).section, '')
  assert.equal(step({ event: 'hash', target: 'chat/%FF', thread: key }).thread, key)
  assert.equal(step({ event: 'hash', target: 'chat/a+b' }).thread, 'a+b')
  const tool = { event: 'link', kind: 'toolEntry', target: 'inspect', key, title }
  const link = step(tool).href
  assert.equal(link, '#inspect/a%2Bb%2F%C3%A9/read%2F%231')
  const restart = step({ event: 'hash', target: link.slice(1) })
  assert.equal(restart.back, '#apps')
  const inspect = () => view({ state, ...restart.route, thread: restart.thread }).rows
  assert.equal(inspect().find(r => r.kind === 'grant').action.tool, title)
  state.mcp.connections = []
  assert.ok(inspect().some(r => r.title === 'No longer available'))

  let phone = { platform: 'ios', thread: key }
  function go(action, page, depth) {
    const next = step({ ...phone, ...action })
    assert.equal(next.route.page, page)
    assert.equal(next.trail.length, depth)
    phone = { platform: 'ios', thread: next.thread, current: next.route, trail: next.trail }
    return next
  }
  go({ event: 'tab', target: 'apps' }, 'apps', 0)
  assert.equal(step({ ...phone, event: 'back' }).changed, false)
  go({ event: 'open', target: 'connections' }, 'connections', 1)
  go({ event: 'link', target: 'inspect', key }, 'inspect', 2)
  assert.equal(go(tool, 'inspect', 3).section, 'apps')
  go(tool, 'inspect', 3)
  assert.deepEqual(go({ event: 'back' }, 'inspect', 2).route, { page: 'inspect', connection: key, tool: '' })
  go({ event: 'completed', target: 'disconnect' }, 'connections', 1)
  assert.equal(go({ event: 'tab', target: 'chat' }, 'chat', 0).thread, key)
  assert.equal(step({ ...phone, event: 'completed', target: 'call' }).changed, false)
  assert.equal(step({ event: 'completed', target: 'call' }).href, '#approvals')
  go({ event: 'tab', target: 'chat' }, 'inbox', 0)
  go({ event: 'open', target: 'new' }, 'new', 1)
  assert.equal(go({ event: 'open', target: 'chat', key: 'group' }, 'chat', 0).thread, 'group')
  assert.equal(go({ event: 'back' }, 'inbox', 0).thread, 'group')
  assert.equal(step({ ...phone, event: 'back' }).changed, false)
  assert.equal(step({ event: 'back', platform: 'ios', current: { page: 'new' } }).route.page, 'inbox')
  go({ event: 'tab', target: 'settings' }, 'settings', 0)
  assert.equal(step({ ...phone, event: 'back' }).changed, false)
  const connection = go({ event: 'open', target: 'connections' }, 'connections', 1)
  assert.equal(connection.section, 'settings')
  assert.ok(connection.clearNotice && connection.clearSearch)
  go({ event: 'back' }, 'settings', 0)

  const search = {
    event: 'search', current: { page: 'apps' }, query: '[é]', find: 'pAcK',
    rooms: [{ key, title: 'One', draft: '[É] unsent' }, { key: 'two', title: 'Two', detail: '[é]' }],
    messages: [{ threadId: key, text: '[é] old' }, { threadId: key, text: '', file: '[É].txt' }],
    items: [{ kind: 'tile', title: 'Pack list' }, { kind: 'manage', title: 'Connections' }],
  }
  const web = step({ ...search, query: ' [é] ' })
  assert.deepEqual(web.visible, [true, false])
  assert.deepEqual(web.snippets, ['Draft: [É] unsent', ''])
  assert.deepEqual(web.show, [true, false])
  const ios = step({ ...search, platform: 'ios' })
  assert.deepEqual(ios.snippets, ['[É].txt', ''])
  assert.deepEqual(ios.visible, [true, false])
  assert.deepEqual(step({ ...search, platform: 'mac' }).visible, [true, true])
  const accent = { ...search, query: 'cafe', messages: [{ threadId: key, text: 'Café', textIndex: 'Cafe' }] }
  assert.equal(step({ ...accent, platform: 'ios' }).snippets[0], 'Café')
  assert.equal(step(accent).visible[0], false)
  for (const platform of ['ios', 'mac']) {
    const rooms = [{ key, title: 'One', draft: 'Résumé plan', draftIndex: 'Resume plan' }]
    assert.deepEqual(step({ event: 'search', platform, query: 'resume', rooms }).visible, [true])
  }
  const text = 'K'.repeat(10) + '🙂' + 'x'.repeat(19) + '[É]' + 'z'.repeat(170)
  const long = { ...search, rooms: [{ key, title: 'One' }], messages: [{ threadId: key, text }] }
  assert.equal(step(long).snippets[0], '…' + 'x'.repeat(19) + '[É]' + 'z'.repeat(170))
  assert.equal(step({ ...long, platform: 'ios' }).snippets[0], '…' + [...text].slice(2, 162).join(''))
  assert.deepEqual(step({ ...search, query: '', find: '' }).show, [true, true])
}
