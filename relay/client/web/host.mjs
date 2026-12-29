import { load, syncDecision } from './view.mjs'
import wasm from 'relay:view'
import { clearDiagnostics, record, uuid } from './diagnostics.mjs'

const $ = (selector) => document.querySelector(selector)
const drafts = new Map()
const outbox = new Map()
const storageKey = 'relay.chat.v1'
const uncertain = 'Could not confirm this change. Check your connection and try again.'

// Keep the wire shape explicit: never persist other forms, server errors or arbitrary commands.
function chatAction({ type, threadId, botId, text, runId }) {
  if (type === 'run.retry' && typeof runId === 'string') return { type, runId }
  if (type === 'message.send' && [threadId, botId, text].every((v) => typeof v === 'string'))
    return { type, threadId, botId, text }
}

function saveChat() {
  try {
    const compose = []
    const recipients = []
    const pending = []
    for (const [key, value] of drafts) {
      if (key.startsWith('compose:') && value.text) compose.push([key, value.text, value.clientId])
      if (key.startsWith('recipient:')) recipients.push([key, value])
    }
    for (const { action, command, draftKey } of outbox.values())
      pending.push([chatAction(action), command.clientId, !!draftKey])
    if (compose.length || recipients.length || pending.length)
      sessionStorage.setItem(storageKey, JSON.stringify({ compose, recipients, pending }))
    else sessionStorage.removeItem(storageKey)
    return true
  } catch {
    // setItem is atomic. Keep the last durable snapshot and the newer text in memory.
    return false
  }
}

try {
  const saved = JSON.parse(sessionStorage.getItem(storageKey))
  if (saved) {
    for (const [key, text, clientId] of saved.compose)
      if (key.startsWith('compose:') && typeof text === 'string') drafts.set(key, { text, clientId })
    for (const [key, id] of saved.recipients)
      if (key.startsWith('recipient:') && typeof id === 'string') drafts.set(key, id)
    for (const [raw, clientId, composed] of saved.pending) {
      const action = chatAction(raw)
      if (!action || typeof clientId !== 'string' || !clientId) continue
      const draftKey =
        composed && action.type === 'message.send' ? `compose:${action.threadId}` : undefined
      const command = { ...action, clientId }
      if (draftKey && (!drafts.has(draftKey) || drafts.get(draftKey).clientId === clientId))
        drafts.set(draftKey, command)
      outbox.set(JSON.stringify(action), { action, command, draftKey, error: uncertain })
    }
  }
} catch {
  drafts.clear()
  outbox.clear()
}

let view,
  state,
  idle = false,
  page,
  thread = 'scout',
  busy = false,
  signedOut = false,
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

// Secrets live only in this form and the direct POST, never in drafts or the Blood view.
function setup(servers) {
  const node = $('#setup').content.firstElementChild.cloneNode(true)
  const { transport, auth, server, credential, label, endpoint } = node.elements
  if (servers.length) transport.add(new Option('Local process (stdio)', 'stdio'))
  for (const name of servers) server.add(new Option(name, name))
  node.onchange = (event) => {
    if (event.target !== transport && event.target !== auth) return
    const local = transport.value === 'stdio'
    const fieldset = node.querySelector('fieldset')
    fieldset.disabled = fieldset.hidden = local
    server.parentElement.hidden = !local
    credential.value = ''
    credential.required = ['headers', 'bearer'].includes(auth.value)
    credential.parentElement.hidden = auth.value === 'none'
    credential.previousElementSibling.textContent =
      {
        bearer: 'Bearer token',
        headers: 'Headers as a JSON object',
        oauth: 'OAuth client ID (optional)',
      }[auth.value] ?? ''
  }
  node.onsubmit = async (event) => {
    event.preventDefault()
    const method = { type: auth.value }
    const target =
      transport.value === 'stdio'
        ? { type: 'stdio', server: server.value }
        : { type: 'http', url: endpoint.value, auth: method }
    if (target.type === 'http') {
      if (method.type === 'oauth' && credential.value) method.clientId = credential.value
      if (method.type === 'bearer') method.token = credential.value
      if (method.type === 'headers') {
        try {
          const headers = JSON.parse(credential.value)
          if (
            !headers ||
            Array.isArray(headers) ||
            typeof headers !== 'object' ||
            Object.values(headers).some((value) => typeof value !== 'string')
          )
            throw Error()
          method.headers = headers
        } catch {
          $('#notice').textContent = 'Use a JSON object with text header values.'
          return
        }
      }
    }
    credential.value = ''
    if (await request({ type: 'connect', name: label.value.trim(), target }, true)) node.reset()
  }
  return node
}

function profile(bot) {
  const node = el('details', 'profile')
  const key = `profile:${bot.id}`
  const draft = drafts.get(key)
  node.open = !!draft
  const editor = el('form', 'setup')
  for (const name of ['name', 'instructions']) {
    const label = el('label', '', name[0].toUpperCase() + name.slice(1))
    const field = el(name === 'instructions' ? 'textarea' : 'input', '')
    field.name = name
    field.required = name === 'name'
    field.value = (draft ?? bot)[name] ?? ''
    label.append(field)
    editor.append(label)
  }
  editor.append($('#modelSettings').content.cloneNode(true))
  const { provider, model } = editor.elements
  const saved = bot.model ?? ''
  provider.value = draft?.provider ?? saved.match(/^(zen:|anthropic:)/)?.[0] ?? ''
  model.value = draft?.model ?? saved.slice(provider.value.length)
  function selectModels() {
    const id = provider.value.slice(0, -1) || 'chatgpt'
    const list = $(`#${id}-models`)
    model.setAttribute('list', list.id)
    model.required = !!provider.value
    model.maxLength = 128 - provider.value.length
    model.placeholder = model.required ? `e.g. ${list.options[0].value}` : 'Default model'
  }
  selectModels()
  editor.oninput = () => drafts.set(key, Object.fromEntries(new FormData(editor)))
  provider.onchange = () => {
    model.value = ''
    selectModels()
    editor.oninput()
  }
  editor.onsubmit = async (event) => {
    event.preventDefault()
    const sent = drafts.get(key)
    const { provider, model, ...fields } = Object.fromEntries(new FormData(editor))
    if (await request({ type: 'bot.update', botId: bot.id, ...fields, model: provider + model })) {
      if (drafts.get(key) !== sent) return
      drafts.delete(key)
      node.open = false
      $('#notice').textContent = 'Profile saved.'
    }
  }
  editor.append(el('button', 'primary', 'Save profile'))
  node.append(el('summary', '', bot.name), editor)
  return node
}

function form(row, bots) {
  const { kind, title, field, action } = row
  const key = kind === 'compose' ? `compose:${action.threadId}` : JSON.stringify(action)
  const node = el('form', kind)
  const add = action.type === 'pack.add' || action.type === 'expense.add'
  if (add) node.dataset.add = action.type
  const input = el(['compose', 'editor', 'call'].includes(kind) ? 'textarea' : 'input', '')
  input.placeholder = input.ariaLabel = title
  input.value = drafts.get(key)?.text ?? row.detail
  let cost
  input.oninput = () => {
    drafts.set(key, add
      ? { text: input.value, amount: cost?.value, intent: drafts.get(key)?.intent }
      : { text: input.value })
    if (kind === 'compose') {
      saveChat()
      if ($('#search').value) filter()
    }
  }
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
    const recipient = drafts.get(`recipient:${action.threadId}`)
    if (row.recipients.includes(recipient)) select.value = recipient
    select.onchange = () => {
      drafts.set(`recipient:${action.threadId}`, select.value)
      saveChat()
    }
    node.append(select)
  }
  node.append(input)
  if (kind === 'cost') {
    cost = el('input', '')
    Object.assign(cost, {
      type: 'number',
      value: drafts.get(key)?.amount ?? '',
      oninput: input.oninput,
      step: '0.01',
      min: '0.01',
      required: true,
      placeholder: '$0.00',
      ariaLabel: 'Amount',
    })
    node.append(cost)
  }
  const button = el('button', 'primary', kind === 'compose' ? '↑' : kind === 'editor' ? 'Save' : 'Add')
  if (kind === 'call') {
    button.textContent = title
    input.ariaLabel = `JSON arguments · ${title}`
    input.spellcheck = false
  }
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
    if (kind === 'call') {
      try {
        command.args = JSON.parse(input.value)
        if (!command.args || typeof command.args !== 'object' || Array.isArray(command.args))
          throw Error()
      } catch {
        $('#notice').textContent = 'Arguments must be a JSON object.'
        return
      }
    }
    if (kind === 'group') command.botIds = [...node.querySelectorAll(':checked')].map((x) => x.value)
    if (cost) command.cost = cost.valueAsNumber
    if (row.recipients.length > 1) command.botId = node.querySelector('select').value
    if (kind === 'compose') return send(command, key, input)
    if (add) {
      if (saving()) return
      const previous = drafts.get(key)?.intent
      command.clientId = previous && previous.label === command.label && previous.cost === command.cost
        ? previous.clientId
        : crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-')
      drafts.set(key, { text: input.value, amount: cost?.value, intent: command })
    }
    const sent = drafts.get(key)
    if (!(await request(command, kind === 'call'))) return
    const current = drafts.get(key)
    if (current?.intent === command) delete current.intent
    if (current === sent) {
      drafts.delete(key)
      // Adding the first item can move the form to a different row during render.
      if (add) $(`form[data-add="${action.type}"]`)?.reset()
      else if (kind !== 'editor') node.reset()
    }
  }
  return node
}

function widget(r, bots) {
  if (r.kind === 'profile') return profile(r.bot)
  if (r.kind === 'pending') {
    const { command, error, action, draftKey } = r.entry
    const bubble = el('div', 'mine pending', command.text ?? 'Retry run')
    bubble.append(el('small', '', error || 'Sending…'))
    if (error) {
      const retry = el('button', '', 'Retry send')
      retry.onclick = () => send(action, draftKey)
      const dismiss = el('button', '', 'Dismiss')
      dismiss.onclick = () => {
        outbox.delete(r.key)
        saveChat()
        renderOutbox()
      }
      bubble.append(retry, dismiss)
    }
    return bubble
  }
  if (r.kind === 'setup') return setup(r.recipients)
  if (r.field) return form(r, bots)
  const { kind, title, detail, action, target, selected } = r
  if (kind === 'connectChatGPT') {
    const link = el('a', 'link', title)
    link.href = '/connect'
    return link
  }
  if (kind === 'grant') {
    const label = el('label', kind, title)
    const menu = el('select', '')
    menu.dataset.focusKey = JSON.stringify(action)
    menu.add(new Option('Off', 'off'))
    menu.add(new Option('Ask every time', 'ask'))
    if (selected) menu.add(new Option('Run automatically', 'auto'))
    menu.value = detail
    menu.onchange = async () => {
      const mode = menu.value
      menu.value = detail
      await request({ ...action, mode }, true)
    }
    label.append(menu)
    return label
  }
  const link = kind === 'thread' || target
  const node = el(link ? 'a' : action.type ? 'button' : 'div', kind)
  if (link) node.href = kind === 'thread' ? '#chat/' + encodeURIComponent(r.key) : '#' + target
  if (target === 'inspect')
    node.href +=
      '/' + encodeURIComponent(r.key) + (kind === 'toolEntry' ? '/' + encodeURIComponent(title) : '')
  if (action.type)
    node.onclick = () => {
      if (action.type === 'message.send' || action.type === 'run.retry') return send(action)
      if (kind === 'fixture')
        return request({ ...action, name: 'Demo tools', target: { type: 'fixture' } }, true)
      if (action.type === 'disconnect' && !confirm('Disconnect this server and remove bot access?'))
        return
      return request(action, kind === 'mcp')
    }
  if (kind === 'thread') {
    node.dataset.focusKey = node.href
    node.ariaCurrent = String(selected)
  }
  if (kind === 'choice') {
    node.dataset.focusKey = JSON.stringify(action)
    node.ariaPressed = String(selected)
  }
  if (kind === 'check') {
    node.dataset.focusKey = JSON.stringify([action.type, action.itemId])
    node.role = 'checkbox'
    node.ariaChecked = String(selected)
  }
  if (kind === 'remove') {
    node.dataset.focusKey = JSON.stringify(action)
    node.ariaLabel = title
    node.textContent = '×'
    return node
  }
  if (kind === 'thread' || kind === 'message') node.append(avatar(title))
  if (kind === 'tile')
    node.append(el('span', 'glyph', { connections: '⌘', memory: '▤', approvals: '☑', trip: '◬', pack: '☑', expenses: '▤', notes: '▥' }[target]))
  const text = el('div', 'copy')
  if (kind !== 'mine') text.append(el('b', '', title))
  if (kind === 'message' && r.blocks) {
    for (const block of r.blocks) {
      if (block.language == null) text.append(el('span', '', block.text))
      else {
        const pre = el('pre', 'fence')
        if (block.language) pre.append(el('small', '', block.language))
        pre.append(el('code', '', block.text))
        text.append(pre)
      }
    }
  } else if (detail || kind === 'thread') text.append(el('span', '', detail))
  if (kind === 'thread') {
    node.threadId = r.key
    node.preview = detail
  }
  if ((kind === 'mine' || kind === 'message') && detail && !action.type && !link) {
    const copy = el('button', 'copyMessage', 'Copy')
    copy.ariaLabel = `Copy message from ${kind === 'mine' ? 'you' : title}`
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(detail)
        copy.textContent = 'Copied'
        setTimeout(() => (copy.textContent = 'Copy'), 1600)
      } catch {
        $('#notice').textContent = 'Clipboard unavailable. Select the message text to copy it.'
      }
    }
    text.append(copy)
  }
  node.append(text)
  return node
}

// Keep existing DOM nodes during polling so selection, focus and IME survive deltas.
function sync(parent, rows, bots) {
  const active = document.activeElement
  const focusKey = parent.contains(active) && active.dataset.focusKey
  rows.forEach((row, i) => {
    const needsBots = row.kind === 'group' || (row.field && row.recipients.length > 1)
    const token = JSON.stringify([row, needsBots ? bots.map(({ id, name }) => [id, name]) : null])
    const old = parent.children[i]
    if (old?.token === token) return
    const node = widget(row, bots)
    node.token = token
    if (old) old.replaceWith(node)
    else parent.append(node)
  })
  while (parent.children.length > rows.length) parent.lastChild.remove()
  // A row may move or disappear. Never transfer focus by its old list position.
  if (focusKey && !active.isConnected && document.activeElement === document.body)
    for (const control of parent.querySelectorAll('[data-focus-key]'))
      if (control.dataset.focusKey === focusKey) {
        control.focus({ preventScroll: true })
        break
      }
}

function filter() {
  const q = $('#find').value.toLowerCase()
  for (const tile of document.querySelectorAll('.tile,.manage'))
    tile.hidden = page === 'apps' && !!q && !tile.textContent.toLowerCase().includes(q)
  const query = $('#search').value.trim().normalize()
  // Match on the text we slice: lowercasing can change its length (e.g. İ).
  const pattern = query && new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu')
  function snippet(value) {
    const text = value.normalize()
    const position = text.search(pattern)
    if (position < 0) return
    const start = Math.max(0, position - 20)
    return start ? '…' + text.slice(start).replace(/^[\uDC00-\uDFFF]/, '') : text
  }
  const matches = new Map()
  if (pattern && state)
    for (const { threadId, text, attachment } of state.messages) {
      const match = snippet(text) ?? (attachment && snippet(attachment.name))
      if (match) matches.set(threadId, match)
    }
  for (const entry of $('#inbox').children) {
    const draft = drafts.get(`compose:${entry.threadId}`)?.text
    const draftMatch = pattern && draft && snippet(draft)
    const match = draftMatch ? `Draft: ${draftMatch}` : matches.get(entry.threadId)
    const preview = match ?? entry.preview
    const span = entry.querySelector('.copy span')
    if (span.textContent !== preview) span.textContent = preview
    entry.hidden = !!pattern && !match && !pattern.test(entry.querySelector('b').textContent.normalize())
  }
}

function render(trace) {
  if (!state) return
  let [route, id, tool] = location.hash.slice(1).split('/')
  if (route === 'apps' && id) route = id
  if (route === 'chat' && id) thread = decodeURIComponent(id)
  page = route || 'chat'
  const chat = page === 'chat' || page === 'inbox'
  const library = ['apps', 'trip', 'expenses', 'pack', 'notes', 'connections', 'inspect', 'memory', 'approvals'].includes(page)
  const start = performance.now()
  let screen
  idle = false
  try {
    screen = view({
      state,
      page,
      thread,
      connection: decodeURIComponent(id ?? ''),
      tool: decodeURIComponent(tool ?? ''),
    })
  } finally {
    record('Blood render', start, screen ? 'ok' : 'failed', trace)
  }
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
  $('#settings').textContent = screen.pending ? `Settings (${screen.pending})` : 'Settings'
  $('#back').href = library ? '#apps' : '#inbox'
  $('h1').textContent = screen.title
  $('#find').hidden = page !== 'apps'
  $('#profiles').hidden = page !== 'new'
  if (page === 'new')
    sync(
      $('#profiles div'),
      screen.bots.map((bot) => ({ kind: 'profile', bot })),
    )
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
  renderOutbox()
  if (follow) scroll.scrollTop = scroll.scrollHeight
  idle = screen.idle
}

function renderOutbox() {
  const visible = []
  if ($('.compose'))
    for (const [key, entry] of outbox) {
      const { threadId, runId } = entry.command
      if ((threadId ?? state.runs.find((r) => r.id === runId)?.threadId) === thread)
        visible.push({ kind: 'pending', key, entry })
    }
  sync($('#outbox'), visible)
  filter()
}

function finishSend(key, entry) {
  if (entry.trace && !entry.trace.run) {
    const message = state.messages.find((m) => m.clientId === entry.command.clientId)
    if (message) entry.trace.run = uuid(state.runs.find((r) => r.messageId === message.id)?.id)
  }
  outbox.delete(key)
  // A revision can confirm delivery after a lost POST response. Only remove
  // the draft we restored, never text typed while the request was in flight.
  if (drafts.get(entry.draftKey) === entry.command) {
    drafts.delete(entry.draftKey)
    if (thread === entry.command.threadId && $('.compose')) $('.compose textarea').value = ''
  }
  saveChat()
}

function saving() {
  if (busy) $('#notice').textContent = 'Another change is saving. Try again in a moment.'
  return busy
}

async function send(action, draftKey, input) {
  if (saving()) return
  const key = JSON.stringify(chatAction(action))
  const entry = outbox.get(key) ?? {
    action,
    draftKey,
    command: {
      ...action,
      clientId: crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-'),
    },
  }
  if (input) {
    entry.draftKey = draftKey
    input.value = ''
    drafts.delete(draftKey)
    input.focus()
  }
  entry.error = ''
  outbox.set(key, entry)
  saveChat()
  renderOutbox()
  if (action.type === 'message.send') $('#scroll').scrollTop = $('#scroll').scrollHeight
  const start = performance.now()
  entry.trace ??= { run: uuid(entry.command.runId) }
  const ok = await request(entry.command, false, entry.trace)
  if (!signedOut) record(action.type === 'run.retry' ? 'retry' : 'send', start, ok ? 'ok' : 'failed', entry.trace)
  if (outbox.get(key) !== entry) return
  if (ok) {
    finishSend(key, entry)
  } else {
    entry.error = $('#notice').textContent
    if (action.type === 'message.send' && action.threadId === thread && $('.compose'))
      $('#notice').textContent = ''
    if (draftKey && !drafts.has(draftKey)) {
      drafts.set(draftKey, entry.command)
      saveChat()
      if (thread === action.threadId && $('.compose')) $('.compose textarea').value = action.text
    }
  }
  renderOutbox()
}

function decide(input) {
  return syncDecision({ current: state?.revision, target: revision, signedOut,
    connected: socket?.readyState === 1, ...input })
}

async function request(command, mcp = false, trace = {}) {
  if (signedOut || (command && saving())) return false
  const action = command && chatAction(command)
  const responsePlan = (status, next) => decide({
    status, command: !!command, chat: !!action,
    pending: !!action && outbox.get(JSON.stringify(action))?.command === command,
    state: next,
    outbox: next && Array.from(outbox.values(), ({ command: { type, clientId, threadId, runId } }) =>
      ({ type, clientId, threadId, runId })),
  })
  if (command) busy = true
  const start = performance.now()
  let synced = false, unchanged = false
  try {
    const response = await fetch(
      mcp
        ? '/api/mcp'
        : command
          ? '/api/command'
          : '/api/state' + (state ? `?since=${state.revision}` : ''),
      {
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(mcp ? 90000 : 20000),
        ...(command && {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(command),
        }),
      },
    )
    if (signedOut) return false
    const plan = responsePlan(response.status)
    if (plan.signOut) {
      signedOut = true
      clearDiagnostics()
      socket?.close()
      state = null
      drafts.clear()
      outbox.clear()
      // Expiry is not a discard. The same tab can recover after owner sign-in.
      $('main').hidden = true
      for (const id of ['inbox', 'rows', 'composer', 'tools', 'outbox', 'profiles'])
        $('#' + id).replaceChildren()
      $('#syncError').textContent = ''
      $('#notice').textContent = 'Sign in and reload Relay.'
      return false
    }
    if (!command && response.ok) $('#syncError').textContent = ''
    if (response.status === 204) {
      if (!plan.accepted) throw Error(uncertain)
      unchanged = true
      return true
    }
    const next = await response.json()
    if (signedOut) return false
    if (!response.ok)
      throw Error(
        command?.type === 'connect'
          ? 'Could not connect. Check your server and authentication.'
          : next.error || 'Unable to sync',
      )
    if (command || !state) $('#notice').textContent = ''
    if (mcp) {
      if (next.authorizeUrl) {
        const url = new URL(next.authorizeUrl)
        if (url.protocol !== 'https:') throw Error('Expected a secure OAuth URL.')
        location.assign(url.href)
        return true
      }
      if (command.type === 'disconnect') location.hash = 'connections'
      if (command.type === 'call') location.hash = 'approvals'
      await request()
      return true
    }
    const decision = responsePlan(response.status, next)
    if (!decision.accepted) throw Error(uncertain)
    if (decision.apply) {
      if (!command && state) {
        const previous = new Map(state.runs.map((r) => [r.id, r]))
        const changed = next.runs.filter((r) => {
          const old = previous.get(r.id)
          return !old || old.status !== r.status || old.text !== r.text || old.retryClientId !== r.retryClientId
        })
        if (changed.length === 1) trace.run = uuid(changed[0].id)
      }
      const previous = state
      state = next
      try { render(trace) } catch (error) { state = previous; throw error }
      // Only the first full snapshot can retire restored retries. A stale GET
      // must never discard a retry queued against a more recent revision.
      if (!previous) {
        for (const [key, { command }] of outbox) {
          if (command.type === 'run.retry' && !state.runs.some(run => run.id === command.runId)) {
            outbox.delete(key)
            saveChat()
          }
        }
      }
    }
    if (decision.confirmed.length) {
      for (const [key, entry] of outbox)
        if (decision.confirmed.includes(entry.command.clientId)) finishSend(key, entry)
      renderOutbox()
    }
    synced = true
    return true
  } catch (error) {
    if (signedOut) return false
    if (!command) $('#syncError').textContent = 'Unable to refresh Relay. Retrying…'
    else if (responsePlan(0).accepted) return true
    else
      $('#notice').textContent =
        error instanceof TypeError || error instanceof SyntaxError || error.name === 'TimeoutError' || error.message === 'Unexpected workspace data'
          ? uncertain
          : error.message
    return false
  } finally {
    if (command) busy = false
    else if (!signedOut && !unchanged) record('sync', start, synced ? 'ok' : 'failed', trace)
  }
}

// Coalesce streaming revisions into at most one active GET and one catch-up.
let socket,
  timer,
  refreshing = false,
  revision = -1
async function refresh() {
  if (refreshing || signedOut) return
  clearTimeout(timer)
  refreshing = true
  const ok = await request()
  refreshing = false
  const plan = decide({ pollOK: ok })
  if (!plan.signOut) timer = setTimeout(refresh, plan.pollMs)
  return ok && !plan.signOut && !plan.refresh
}

function subscribe() {
  if (signedOut || !window.WebSocket) return
  try {
    const url = new URL('/api/events', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    socket = new WebSocket(url)
    socket.onmessage = ({ data }) => {
      try {
        const event = JSON.parse(data)
        if (!Number.isSafeInteger(event.revision)) throw Error()
        const plan = decide({ event: event.revision })
        revision = plan.target
        if (plan.refresh) refresh()
      } catch {
        socket.close()
      }
    }
    socket.onclose = () => {
      refresh()
      const plan = decide()
      if (!plan.signOut) setTimeout(subscribe, plan.reconnectMs)
    }
  } catch {
    // Some environments only support the polling transport.
  }
}

function canReload() {
  if (!idle || !state || signedOut || refreshing || decide().refresh || busy || outbox.size) return false
  if (document.hidden || $('dialog[open], input:focus, textarea:focus, select:focus, input:checked')) return false
  if ($('#search').value || $('#find').value || $('#syncError').textContent || $('#notice').textContent === uncertain) return false
  // Connection secrets and transport choices never enter the draft map.
  if ($('form [name="credential"]')) return false
  for (const [key, draft] of drafts) {
    if (key.startsWith('compose:') && !draft.text) continue
    if (key.startsWith('recipient:')) continue
    return false
  }
  return true
}

const release = $('meta[name="relay-release"]').content
let checking = false
async function checkRelease() {
  if (checking || document.hidden || signedOut) return
  checking = true
  try {
    const response = await fetch('/release.txt', {
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) return
    const next = await response.text()
    if (!/^[a-f0-9]{64}$/.test(next)) return
    // Fail closed without per-tab storage. A stale document must not retry the same navigation.
    const key = 'relay.reload'
    const last = JSON.parse(sessionStorage.getItem(key) || 'null')
    if (next === release) {
      if (last?.target === release) sessionStorage.removeItem(key)
      return
    }
    if (last?.target === next || last?.from === next || !canReload()) return
    // A missed socket event can hide an active run. Recheck local edits after the GET too.
    if (!(await refresh()) || !canReload() || !saveChat()) return
    sessionStorage.setItem(key, JSON.stringify({ from: release, target: next }))
    location.reload()
  } catch {
    // Offline, sign-in redirect, timeout or unavailable storage. Leave this tab untouched.
  } finally {
    checking = false
  }
}

$('#search').oninput = $('#find').oninput = filter
onhashchange = () => render()
const preferences = $('#preferences')
$('#settings').onclick = () => preferences.showModal()
$('#closeSettings').onclick = () => preferences.close()
preferences.onclick = event => {
  if (event.target.closest('a')) preferences.close()
}
preferences.onclose = () => { preferences.querySelector('details').open = false }
const authStart = performance.now()
fetch('/api/credential', { redirect: 'error', cache: 'no-store' })
  .then(async (response) => {
    if (!response.ok) return record('Provider account', authStart, response.status === 404 ? 'skipped' : 'failed')
    const { connected, zen, anthropic } = await response.json()
    record('Provider account', authStart, connected || zen || anthropic ? 'ok' : 'connect')
    $('#connection').hidden = false
  })
  .catch(() => {
    record('Provider account', authStart, 'failed')
  })
const loadStart = performance.now()
try {
  view = await load(wasm)
  record('Blood load', loadStart, 'ok')
  subscribe()
  refresh()
  window.addEventListener('online', refresh)
  setInterval(checkRelease, location.hostname === 'localhost' || location.hostname === '127.0.0.1' ? 2000 : 60000)
  document.addEventListener('visibilitychange', checkRelease)
} catch (error) {
  record('Blood load', loadStart, 'failed')
  $('#notice').textContent = error.message
}
