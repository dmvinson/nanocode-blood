import assert from 'node:assert/strict'
import { connect, submit } from './commands.sim.mjs'

export async function journey(step, view, world, seed) {
  let state = await world.request('state')
  const thread = state.bots[seed % state.bots.length].id
  const screen = route => view({ state, thread, ...route })
  async function act(row, fields = {}) {
    const { command, effect } = submit(state, row, { clientId: world.uuid(), ...fields })
    if (effect === 'mcp') {
      await world.request('mcp', command)
      state = await world.request('state')
    } else state = await world.request('command', command)
    return command.type
  }
  let web = { thread }, previous
  function hash(target) {
    const next = step({ event: 'hash', target, previous, thread: web.thread })
    assert.equal(next.changed, previous !== target)
    assert.equal(next.clearFind, next.changed)
    assert.equal(next.clearSearch, false)
    previous = target
    return web = next
  }
  const link = ({ kind, key, target, title }) => ({ event: 'link', kind, key, target, title })
  const apps = step({ event: 'tab', target: 'apps', platform: 'mac' })
  assert.ok(apps.clearFind)
  const [request] = screen(apps.route).rows
  assert.deepEqual(screen(apps.route).rows.map(r => r.target), ['request'])
  assert.equal(step(link(request)).href, `#chat/${thread}`)
  const first = view({ state: { ...state, bots: [], threads: [] }, page: 'apps', thread: '' })
  assert.equal(step(link(first.rows[0])).href, '#new')
  for (const [page, command] of [['new', 'bot.create'], ['group', 'group.create']]) {
    assert.deepEqual(screen(hash(page).route).rows.map(r => r.action.type), [command])
  }
  const marker = `[É${seed}]`
  const long = 'K'.repeat(10) + '🙂' + 'x'.repeat(19) + marker + 'z'.repeat(170)
  const draft = `Résumé ${marker}`
  const index = text => text.normalize('NFD').replace(/\p{M}/gu, '')
  function search(query) {
    const rooms = screen(apps.route).inbox.map(({ key, title, detail }) => {
      const text = key === thread ? draft : ''
      return { key, title, detail, draft: text, draftIndex: index(text) }
    })
    const messages = state.messages.map(({ threadId, text, attachment }) => ({
      threadId, text, textIndex: index(text), file: attachment?.name ?? '', fileIndex: index(attachment?.name ?? ''),
    }))
    for (const platform of ['web', 'ios', 'mac']) {
      const browser = platform === 'web'
      const result = step({ event: 'search', current: { page: 'inbox' }, platform, rooms, messages,
        query: browser ? ` ${query} ` : query, queryIndex: index(query) })
      const fold = text => (browser ? text : index(text)).toLowerCase()
      const matches = text => fold(text).includes(fold(query))
      for (const [i, room] of rooms.entries()) {
        const fields = messages.filter(m => m.threadId === room.key).reverse().flatMap(m => [m.text, m.file])
        const hit = query && fields.find(matches)
        const visible = !!hit || matches(room.title) || matches(room.draft) ||
          (platform === 'mac' && room.detail.toLowerCase().includes(query.toLowerCase()))
        assert.equal(result.visible[i], visible)
        let snippet = hit || ''
        if (hit === long) snippet = '…' + (browser ? long.slice(-170 - marker.length - 19) : [...long].slice(2, 162).join(''))
        if (browser && query && matches(room.draft)) snippet = `Draft: ${room.draft}`
        assert.equal(result.snippets[i], snippet)
      }
    }
  }
  // Revisit every live room by its web link, then search across changes to inbox order.
  for (const room of screen(apps.route).inbox) {
    const target = step(link(room)).href.slice(1)
    assert.equal(target, `chat/${encodeURIComponent(room.key)}`)
    const chat = hash(target)
    assert.equal(chat.thread, room.key)
    const compose = view({ state, thread: chat.thread, ...chat.route }).rows.find(r => r.kind === 'compose')
    assert.equal(compose.key, room.key)
    await act(compose, { text: room.key === thread ? 'Café' : long })
    search(marker.toLowerCase())
  }
  const compose = screen({ page: 'chat' }).rows.find(r => r.kind === 'compose')
  const { command } = submit(state, compose, { text: '', attachment: true, clientId: world.uuid() })
  await world.request('command', { ...command, attachment: { name: `${marker}.txt`, type: 'text/plain', data: 'YQ==' } })
  await world.restart()
  state = await world.request('state')
  for (const query of [marker.toLowerCase(), 'cafe', 'resume', '']) search(query)
  assert.equal(hash('memory').route.page, 'memory')
  assert.equal(hash('memory').href, `#chat/${web.thread}`)
  assert.equal(hash('memory').back, '#settings')
  assert.equal(hash('settings').section, 'settings')
  assert.deepEqual(screen(web.route).rows.map(r => r.target).filter(Boolean),
    ['accounts', 'connections', 'memory', 'approvals', 'notifications', 'diagnostics', 'signout'])
  const saved = web.thread
  assert.equal(hash('chat/%FF').thread, saved)
  // Worker IDs are URL-safe. Exercise reserved characters via an incoming stale link.
  const stale = `a+b/é#${seed}`
  assert.equal(hash(`chat/a+b%2F%C3%A9%23${seed}`).thread, stale)
  assert.equal(web.href, `#chat/${encodeURIComponent(stale)}`)

  // Model the phone stack by remembering rendered destinations before each push.
  let phone = { platform: 'ios', thread }, stack = []
  function go(action) {
    const next = step({ ...phone, ...action })
    if (!next.changed) return next
    assert.ok(next.clearNotice && next.clearSearch)
    phone = { platform: 'ios', thread: next.thread, current: next.route, trail: next.trail }
    return next
  }
  function push(action) {
    stack.push(phone.current)
    const next = go(action)
    assert.equal(next.route.page, action.target)
    assert.deepEqual(next.trail, stack)
    return next
  }
  function back() {
    const next = go({ event: 'back' })
    assert.deepEqual(next.route, stack.pop())
    assert.deepEqual(next.trail, stack)
  }
  go({ event: 'tab', target: 'settings' })
  let random = seed
  for (let i = 0; i < 12; i++) {
    random = (Math.imul(random, 1664525) + 1013904223) >>> 0
    const tiles = screen(phone.current).rows.filter(r => r.kind === 'tile')
    if (stack.length && (!tiles.length || random % 3 === 0)) back()
    else push(link(tiles[random % tiles.length]))
  }
  while (stack.length) back()
  assert.equal(go({ event: 'back' }).changed, false)
  assert.equal(push({ event: 'open', target: 'connections' }).section, 'settings')
  const rows = () => screen(phone.current).rows
  state = await connect(world, view)
  push(link(rows().find(r => r.target === 'inspect')))
  const items = rows().map(({ kind, title }) => ({ kind, title }))
  for (const find of ['PoSt', 'no such tool', '']) {
    const result = step({ ...phone, event: 'search', items, find })
    assert.deepEqual(result.show, items.map(item => item.kind !== 'toolEntry' || item.title.toLowerCase().includes(find.toLowerCase())))
  }
  const tool = link(rows().find(r => r.kind === 'toolEntry' && r.title === 'post_note'))
  const opened = push(tool)
  assert.deepEqual(go(tool).trail, stack)
  const bookmark = opened.href.slice(1)
  assert.deepEqual(hash(bookmark).route, opened.route)
  assert.equal(web.back, `#inspect/${encodeURIComponent(opened.route.connection)}`)
  const grant = screen(web.route).rows.find(r => r.kind === 'grant' && r.action.botId === thread)
  assert.equal(grant.action.tool, tool.title)
  await act(grant, { mode: 'ask' })
  const call = rows().find(r => r.kind === 'call')
  const completed = await act(call, { text: JSON.stringify({ text: 'Trip' }) })
  const review = step({ event: 'completed', target: completed, current: web.route })
  assert.equal(review.href, '#approvals')
  const pending = state.mcp.requests.at(-1)
  assert.ok(screen(hash(review.href.slice(1)).route).rows.some(r => r.action.requestId === pending.id))
  back()
  const target = await act(rows().find(r => r.action.type === 'disconnect'), { confirmed: true })
  const done = go({ event: 'completed', target })
  assert.deepEqual(done.route, stack.pop())
  assert.deepEqual(done.trail, stack)
  await world.restart()
  state = await world.request('state')
  assert.ok(screen(hash(bookmark).route).rows.some(r => r.title === 'No longer available'))
  back()
  assert.equal(go({ event: 'tab', target: 'chat' }).thread, thread)
  // The phone receives the delayed completion only after leaving the tool page.
  assert.equal(go({ event: 'completed', target: completed }).changed, false)
  assert.equal(go({ event: 'tab', target: 'chat' }).route.page, 'inbox')
  push({ event: 'open', target: 'new' })
  const chat = go({ event: 'open', target: 'chat', key: thread })
  assert.deepEqual(chat.trail, [])
  assert.equal(go({ event: 'back' }).route.page, 'inbox')
}
