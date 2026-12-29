import { load } from './view.mjs'

const $ = (selector) => document.querySelector(selector)
const drafts = new Map()
let view,
  state,
  page,
  thread = 'scout',
  busy = false,
  lastRoute
const el = (tag, cls, text = '') => {
  const node = document.createElement(tag)
  node.className = cls
  node.textContent = text
  return node
}

function avatar(name) {
  const icon = el('canvas', 'avatar')
  icon.width = icon.height = 12
  icon.ariaHidden = 'true'
  const ctx = icon.getContext('2d')
  const seed = [...name].reduce((h, c) => (h * 31 + c.codePointAt(0)) | 0, 0)
  for (let y = 1; y < 11; y++)
    for (let x = 1; x <= 5; x++) {
      if ((y < 3 || y > 9 || x < 3) && !((seed >> ((y * x) % 24)) & 1)) continue
      ctx.fillStyle = (y === 5 && x === 4) || (y === 8 && x === 5) ? '#161616' : '#dedede'
      ctx.fillRect(x, y, 1, 1)
      ctx.fillRect(11 - x, y, 1, 1)
    }
  return icon
}

function form(row, bots) {
  const { kind, title, field, action } = row
  const key = JSON.stringify(action)
  const node = el('form', kind)
  const input = el(['compose', 'editor'].includes(kind) ? 'textarea' : 'input', '')
  input.placeholder = input.ariaLabel = title
  input.value = drafts.get(key) ?? row.detail
  input.oninput = () => drafts.set(key, input.value)
  input.required = kind !== 'editor'
  if (kind === 'group')
    for (const bot of bots) {
      const label = el('label', '', bot.name)
      const checkbox = el('input', '')
      checkbox.type = 'checkbox'
      checkbox.value = bot.id
      label.prepend(checkbox)
      node.append(label)
    }
  if (row.recipients.length > 1) {
    const select = el('select', '')
    select.ariaLabel = 'Reply from'
    for (const id of row.recipients)
      select.add(new Option(bots.find((b) => b.id === id)?.name ?? id, id))
    node.append(select)
  }
  node.append(input)
  if (kind === 'cost') {
    const cost = el('input', '')
    Object.assign(cost, {
      type: 'number',
      step: '0.01',
      min: '0.01',
      required: true,
      placeholder: '$0.00',
      ariaLabel: 'Amount',
    })
    node.append(cost)
  }
  const button = el('button', 'primary', kind === 'compose' ? '↑' : kind === 'editor' ? 'Save' : 'Add')
  if (kind === 'compose') {
    button.ariaLabel = 'Send'
    input.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault()
        node.requestSubmit()
      }
    }
  }
  node.append(button)
  node.onsubmit = async (e) => {
    e.preventDefault()
    if (input.required && !input.value.trim()) return
    const command = { ...action, [field]: input.value }
    if (kind === 'group') command.botIds = [...node.querySelectorAll(':checked')].map((x) => x.value)
    if (kind === 'cost') command.cost = node.querySelector('[type=number]').valueAsNumber
    if (row.recipients.length > 1) command.botId = node.querySelector('select').value
    const sent = input.value
    if ((await request(command)) && drafts.get(key) === sent) {
      drafts.delete(key)
      if (kind !== 'editor') node.reset()
      if (kind === 'compose') input.focus()
    }
  }
  return node
}

function widget(r, bots) {
  if (r.field) return form(r, bots)
  const { kind, title, detail, action, target, selected } = r
  const link = kind === 'thread' || target
  const node = el(link ? 'a' : action.type ? 'button' : 'div', kind)
  if (link) node.href = kind === 'thread' ? '#chat/' + encodeURIComponent(r.key) : '#' + target
  if (action.type) node.onclick = () => request(action)
  if (kind === 'thread') node.ariaCurrent = String(selected)
  if (kind === 'choice') node.ariaPressed = String(selected)
  if (kind === 'check') {
    node.role = 'checkbox'
    node.ariaChecked = String(selected)
  }
  if (kind === 'remove') {
    node.ariaLabel = title
    node.textContent = '×'
    return node
  }
  if (kind === 'thread' || kind === 'message') node.append(avatar(title))
  if (kind === 'tile')
    node.append(el('span', 'glyph', { trip: '◬', pack: '☑', expenses: '▤', notes: '▥' }[target]))
  const text = el('div', 'copy')
  if (kind !== 'mine') text.append(el('b', '', title))
  if (detail) text.append(el('span', '', detail))
  node.append(text)
  return node
}

// Keep existing DOM nodes during polling so selection, focus and IME survive deltas.
function sync(parent, rows, bots) {
  rows.forEach((row, i) => {
    const token = JSON.stringify([row, row.field ? bots : null])
    const old = parent.children[i]
    if (old?.token === token) return
    const node = widget(row, bots)
    node.token = token
    if (old) old.replaceWith(node)
    else parent.append(node)
  })
  while (parent.children.length > rows.length) parent.lastChild.remove()
}

function filter() {
  const q = $('#find').value.toLowerCase()
  for (const tile of document.querySelectorAll('.tile,.hero'))
    tile.hidden =
      page === 'apps' &&
      !!q &&
      (tile.classList.contains('hero') || !tile.textContent.toLowerCase().includes(q))
  for (const entry of $('#inbox').children)
    entry.hidden = !entry.textContent.toLowerCase().includes($('#search').value.toLowerCase())
}

function render() {
  if (!state) return
  let [route, id] = location.hash.slice(1).split('/')
  if (route === 'apps' && id) route = id
  if (route === 'chat' && id) thread = decodeURIComponent(id)
  page = route || 'chat'
  const chat = page === 'chat' || page === 'inbox'
  const library = ['apps', 'trip', 'expenses', 'pack', 'notes'].includes(page)
  const screen = view({ state, page, thread })
  const scroll = $('#scroll')
  const changed = lastRoute !== location.hash
  const follow = chat && (changed || scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 48)
  if (changed) {
    $('#find').value = ''
    scroll.scrollTop = 0
  }
  lastRoute = location.hash
  $('main').hidden = false
  $('main').className = (library ? 'library ' : '') + page
  $('#apps').ariaCurrent = String(library)
  $('#messages').ariaCurrent = String(chat)
  $('#messages').href = '#chat/' + encodeURIComponent(thread)
  $('#approvals').textContent = 'Approvals' + (screen.pending ? ` (${screen.pending})` : '')
  $('#back').href = library ? '#apps' : '#inbox'
  $('h1').textContent = screen.title
  $('#find').hidden = page !== 'apps'
  sync($('#inbox'), screen.inbox, screen.bots)
  sync(
    $('#rows'),
    screen.rows.filter((r) => !['tool', 'compose'].includes(r.kind)),
    screen.bots,
  )
  sync(
    $('#tools'),
    screen.rows.filter((r) => r.kind === 'tool'),
    screen.bots,
  )
  sync(
    $('#composer'),
    screen.rows.filter((r) => r.kind === 'compose'),
    screen.bots,
  )
  $('#rows').role = chat ? 'log' : 'region'
  filter()
  if (follow) scroll.scrollTop = scroll.scrollHeight
}

async function request(command) {
  if (command && busy) return false
  if (command) busy = true
  try {
    const response = await fetch(
      command ? '/api/command' : '/api/state' + (state ? `?since=${state.revision}` : ''),
      {
        cache: 'no-store',
        redirect: 'error',
        ...(command && {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(command),
        }),
      },
    )
    if (response.status === 401 || (!command && response.status === 403)) {
      state = null
      drafts.clear()
      $('main').hidden = true
      for (const id of ['inbox', 'rows', 'composer', 'tools']) $('#' + id).replaceChildren()
      throw Error('Sign in and reload Relay.')
    }
    if (response.status === 204) return true
    const next = await response.json()
    if (!response.ok) throw Error(next.error || 'Unable to sync')
    if (command || !state) $('#notice').textContent = ''
    if (!state || next.revision > state.revision) {
      state = next
      render()
    }
    return true
  } catch (error) {
    $('#notice').textContent = error.message
    return false
  } finally {
    if (command) busy = false
  }
}
$('#search').oninput = $('#find').oninput = filter
onhashchange = render
fetch('/api/credential', { redirect: 'error', cache: 'no-store' })
  .then(async response => {
    if (!response.ok) return
    const { connected } = await response.json()
    $('#connection').textContent = connected ? 'ChatGPT settings ↗' : 'Connect ChatGPT ↗'
    $('#connection').hidden = false
  })
  .catch(() => { /* The local demo has no credential service. */ })
try {
  view = await load(await (await fetch('/view.wasm')).arrayBuffer())
  for (;;) {
    await request()
    await new Promise((resolve) => setTimeout(resolve, 1200))
  }
} catch (error) {
  $('#notice').textContent = error.message
}
