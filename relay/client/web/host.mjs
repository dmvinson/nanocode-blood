import { load, syncDecision, clientStep } from './view.mjs'
import { composerMedia } from './media.mjs'
import { saveEnqueue, saveSnapshot, restoreSnapshot, snapshot } from './storage.mjs'
import wasm from 'relay:view'
import { clearDiagnostics, record, uuid } from './diagnostics.mjs'

const $ = (selector) => document.querySelector(selector)
const drafts = new Map()
const outbox = new Map()

function draftState() {
  return { signedOut, ...snapshot(drafts, outbox) }
}

function saveChat() {
  return saveSnapshot(draftState(), window)
}

let view,
  state,
  idle = false,
  page,
  thread = '',
  busy = false,
  signedOut = false,
  chatGPTConnected = false,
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
    const plan = clientStep('accounts', { event: 'setup', transport: transport.value, auth: auth.value })
    const fieldset = node.querySelector('fieldset')
    fieldset.disabled = fieldset.hidden = plan.local
    server.parentElement.hidden = !plan.local
    credential.value = ''
    credential.required = plan.required
    credential.parentElement.hidden = !plan.label
    credential.previousElementSibling.textContent = plan.label
  }
  node.onsubmit = async (event) => {
    event.preventDefault()
    let headers
    if (auth.value === 'headers') {
      try { headers = JSON.parse(credential.value) } catch { /* Invalid shape below. */ }
    }
    const plan = clientStep('accounts', { event: 'setup', transport: transport.value, auth: auth.value,
      present: !!credential.value, object: !!headers && typeof headers === 'object' && !Array.isArray(headers),
      textValues: Object.values(headers ?? {}).every(value => typeof value === 'string') })
    if (plan.effect !== 'connect') {
      $('#notice').textContent = plan.message
      return
    }
    const method = { type: auth.value }
    if (plan.field) method[plan.field] = plan.field === 'headers' ? headers : credential.value
    const target = plan.local ? { type: plan.target, server: server.value }
      : { type: plan.target, url: endpoint.value, auth: method }
    credential.value = ''
    if (await request({ type: plan.effect, name: label.value.trim(), target }, true)) {
      node.reset()
      node.onchange({ target: transport })
    }
  }
  return node
}

function profile(bot) {
  const node = el('details', 'profile')
  const key = `profile:${bot.id}`
  node.id = key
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
  modelFields(editor, draft ?? clientStep('forms', { event: 'model', model: bot.model ?? '' }), node)
  editor.oninput = () => drafts.set(key, Object.fromEntries(new FormData(editor)))
  editor.onsubmit = async (event) => {
    event.preventDefault()
    const sent = drafts.get(key)
    const { name, ...fields } = Object.fromEntries(new FormData(editor))
    const result = clientStep('forms', { event: 'submit', kind: 'profile', busy,
      action: { botId: bot.id }, text: name, ...fields })
    if (result.notice) $('#notice').textContent = result.notice
    if (!result.command) return
    const accepted = await request(result.command)
    const done = clientStep('forms', { event: 'complete', kind: 'profile', accepted, unchanged: drafts.get(key) === sent })
    if (done.clear) {
      drafts.delete(key)
      document.getElementById(key)?.removeAttribute('open')
      $('#notice').textContent = done.notice
    }
  }
  const save = el('button', 'primary', 'Save profile')
  save.dataset.command = 'bot.update'
  editor.append(save)
  node.append(el('summary', '', bot.name), editor)
  return node
}

function modelFields(editor, saved, profile) {
  editor.append($('#modelSettings').content.cloneNode(true))
  const { provider, model } = editor.elements
  const row = editor.querySelector('.modelRow')
  const dialog = editor.querySelector('.modelPicker')
  const search = dialog.querySelector('input')
  const list = dialog.querySelector('.choices')
  let listing = '', pending
  provider.value = saved.provider
  model.value = saved.model
  function choose(id) {
    model.value = id
    dialog.close()
    renderModels()
    editor.oninput()
  }
  function renderModels() {
    const fields = clientStep('forms', { event: 'model', provider: provider.value, model: model.value,
      query: search.value, listing, loading: !!pending })
    row.querySelector('span').textContent = fields.title
    dialog.querySelector('strong').textContent = provider.selectedOptions[0].text
    list.replaceChildren()
    if (fields.follow) {
      const follow = el('button', 'follow', 'Follow default')
      follow.type = 'button'
      follow.append(el('small', '', fields.follow))
      follow.ariaPressed = String(model.value === '')
      follow.onclick = () => choose('')
      list.append(follow)
    }
    list.append(el('p', '', fields.source))
    for (const choice of fields.choices ?? []) {
      const button = el('button', '', choice.title)
      button.type = 'button'
      button.ariaPressed = String(choice.id === model.value)
      button.onclick = () => choose(choice.id)
      list.append(button)
    }
    if (fields.notice) list.append(el('p', '', fields.notice))
    search.onkeydown = event => {
      if (event.key !== 'Enter' || event.isComposing) return
      event.preventDefault()
      if (fields.submitID != null) choose(fields.submitID)
    }
    return fields
  }
  renderModels()
  if (profile) profile.ontoggle = () => {
    if (profile.open && renderModels().resolveTitle) discover()
  }
  row.onclick = () => {
    search.value = ''
    dialog.showModal()
    discover()
  }
  async function discover() {
    pending?.abort()
    listing = ''
    const request = pending = new AbortController()
    const { modelsPath } = renderModels()
    let data = ''
    try {
      const response = await fetch(modelsPath, { cache: 'no-store', redirect: 'error', signal: request.signal })
      if (response.ok) data = await response.text()
    } catch { /* Blood shows offline suggestions. */ }
    if (pending !== request || !dialog.isConnected) return
    pending = undefined
    listing = data
    renderModels()
  }
  dialog.onclose = () => { if (!dialog.open) { pending?.abort(); pending = undefined } }
  dialog.querySelector('button').onclick = () => dialog.close()
  search.oninput = event => {
    event.stopPropagation()
    renderModels()
  }
  provider.onchange = () => {
    pending?.abort()
    pending = undefined
    listing = ''
    model.value = ''
    search.value = ''
    renderModels()
    editor.oninput()
  }
  editor.onreset = () => queueMicrotask(() => { model.value = ''; renderModels() })
}

function form(row, bots) {
  const { kind, title, action, recipients, editorKey: key } = row
  const node = el('form', kind)
  node.id = key
  const ids = kind === 'group' ? bots.map(bot => bot.id) : []
  let members = clientStep('forms', { event: 'select', bots: ids, members: drafts.get(key)?.members }).members
  node.onreset = () => { members = [] }
  const input = el(['compose', 'editor', 'call'].includes(kind) ? 'textarea' : 'input', '')
  input.placeholder = input.ariaLabel = title
  input.value = drafts.get(key)?.text ?? row.detail
  let cost
  node.oninput = () => {
    drafts.set(key, { text: input.value, amount: cost?.value, intent: drafts.get(key)?.intent, members,
      provider: node.elements.provider?.value, model: node.elements.model?.value,
      attachment: drafts.get(key)?.attachment })
    if (kind === 'compose') {
      saveChat()
      filter()
    }
  }
  input.required = kind !== 'editor'
  if (kind === 'group')
    for (const bot of bots) {
      const label = el('label', '', bot.name)
      const checkbox = el('input', '')
      checkbox.type = 'checkbox'
      checkbox.value = bot.id
      checkbox.checked = members.includes(bot.id)
      checkbox.oninput = () => {
        members = clientStep('forms', { event: 'select', bots: ids, members, toggle: bot.id }).members
      }
      label.prepend(checkbox)
      node.append(label)
    }
  if (row.recipients.length > 1) {
    const select = el('select', '')
    select.ariaLabel = 'Reply from'
    for (const id of row.recipients)
      select.add(new Option(bots.find((b) => b.id === id)?.name ?? id, id))
    const recipient = drafts.get(`recipient:${action.threadId}`)
    select.value = clientStep('forms', { event: 'select', recipients, recipient }).recipient
    select.onchange = () => {
      drafts.set(`recipient:${action.threadId}`, clientStep('forms', { event: 'select', recipients, recipient: select.value }).recipient)
      saveChat()
    }
    node.append(select)
  }
  node.append(input)
  if (action.type === 'bot.create') {
    node.classList.add('setup')
    modelFields(node, drafts.get(key) ?? clientStep('forms', { event: 'model' }))
  }
  if (kind === 'cost') {
    cost = el('input', '')
    Object.assign(cost, {
      type: 'number',
      value: drafts.get(key)?.amount ?? '',
      step: '0.01',
      min: '0.01',
      required: true,
      placeholder: '$0.00',
      ariaLabel: 'Amount',
    })
    node.append(cost)
  }
  const button = el('button', 'primary', kind === 'compose' ? '↑' : kind === 'editor' ? 'Save' : 'Add')
  button.dataset.command = action.type
  if (kind === 'call') {
    button.textContent = title
    input.ariaLabel = `JSON arguments · ${title}`
    input.spellcheck = false
  }
  if (kind === 'compose') {
    button.ariaLabel = 'Send'
    composerMedia(node, input, button, () => drafts.get(key), attachment => {
      drafts.set(key, { text: input.value, attachment })
      if (!saveChat()) return 'Draft not saved. Enable browser storage or free up space.'
    })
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
    if (button.disabled) return
    const { command, effect, notice } = clientStep('forms', { event: 'submit', kind, action, busy,
      attachment: !!drafts.get(key)?.attachment,
      text: input.value, amount: cost?.value, members, bots: ids, recipients,
      provider: node.elements.provider?.value, model: node.elements.model?.value,
      recipient: recipients.length > 1 ? node.querySelector('select').value : undefined, previous: drafts.get(key)?.intent,
      clientId: crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-') })
    if (notice) $('#notice').textContent = notice
    if (!command) return
    if (effect === 'send') return send(command, input)
    if (command.clientId)
      drafts.set(key, { text: input.value, amount: cost?.value, intent: command })
    const sent = drafts.get(key)
    const known = page === 'new' ? state.threads.map(room => room.id) : []
    const accepted = await request(command, effect === 'mcp')
    const current = drafts.get(key)
    const done = clientStep('forms', { event: 'complete', kind, action, accepted, unchanged: current === sent,
      page, known, rooms: page === 'new' ? state.threads.map(room => room.id) : [],
      clientId: command.clientId, currentId: current?.intent?.clientId })
    if (done.retire) delete current.intent
    if (done.clear) {
      drafts.delete(key)
      // Sync can move or replace the submitting form before it returns.
      if (done.reset) document.getElementById(key)?.reset()
    }
    if (done.open) location.hash = clientStep('navigation', { event: 'open', target: 'chat', key: done.open }).href
  }
  return node
}

function widget(r, bots) {
  if (r.kind === 'profile') return profile(r.bot)
  if (r.kind === 'pending') {
    const { command, error } = r.entry
    const bubble = command.text ? widget({ kind: 'mine', detail: command.text, action: {} }, bots)
      : el('div', 'mine', command.text ?? 'Retry run')
    bubble.classList.add('pending')
    if (r.entry.attachment) bubble.append(el('small', '', r.entry.attachment.name))
    bubble.append(el('small', '', error || 'Sending…'))
    if (error) {
      const retry = el('button', '', 'Retry send')
      retry.onclick = () => send(command, undefined, command.clientId)
      const dismiss = el('button', '', 'Dismiss')
      dismiss.onclick = () => {
        const plan = clientStep('drafts', { event: 'discard', ...draftState(), clientId: r.key })
        for (const key of plan.remove) outbox.delete(key)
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
    menu.dataset.command = action.type
    menu.dataset.focusKey = JSON.stringify(action)
    menu.add(new Option('Off', 'off'))
    menu.add(new Option('Ask every time', 'ask'))
    if (selected) menu.add(new Option('Run automatically', 'auto'))
    menu.value = detail
    menu.onchange = async () => {
      const mode = menu.value
      menu.value = detail
      await submitAction(mode)
    }
    label.append(menu)
    return label
  }
  const link = kind === 'thread' || target
  const node = el(link ? 'a' : action.type ? 'button' : 'div', kind)
  if (link) node.href = clientStep('navigation', { event: 'link', kind, target, key: r.key, title }).href
  function submitAction(mode, confirmed = false) {
    const { effect, command, notice } = clientStep('forms', { event: 'submit', kind, action, selected, mode, confirmed, busy })
    if (effect === 'confirm') {
      if (confirm('Disconnect this server and remove bot access?')) return submitAction(mode, true)
      return
    }
    if (effect === 'send') return send(command)
    if (command) return request(command, effect === 'mcp')
    if (notice) $('#notice').textContent = notice
  }
  if (action.type) {
    node.dataset.command = action.type
    node.onclick = () => submitAction()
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
        await navigator.clipboard.writeText(clientStep('messages', { event: 'copy', text: detail }).value)
        const result = clientStep('messages', { event: 'clipboard', ok: true })
        copy.textContent = result.value
        setTimeout(() => (copy.textContent = 'Copy'), result.delay)
      } catch {
        $('#notice').textContent = clientStep('messages', { event: 'clipboard', ok: false }).value
      }
    }
    text.append(copy)
    if (page === 'chat') {
      for (const [event, label] of [['quote', 'Quote'], ['edit', 'Edit as new']]) {
        const button = el('button', 'copyMessage', label)
        button.onclick = () => {
          const input = $('.compose textarea')
          input.value = clientStep('messages', { event, text: detail, draft: input.value }).value
          input.dispatchEvent(new Event('input', { bubbles: true }))
          input.focus()
        }
        text.append(button)
      }
      if (navigator.share) {
        const share = el('button', 'copyMessage', 'Share')
        share.onclick = async () => {
          try {
            await navigator.share({ text: clientStep('messages', { event: 'share', text: detail }).value })
          } catch (error) {
            if (error.name !== 'AbortError') $('#notice').textContent = 'Sharing unavailable. Copy the message instead.'
          }
        }
        text.append(share)
      }
    }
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
    old?.cancelMedia?.('leave')
    const node = widget(row, bots)
    node.token = token
    if (old) old.replaceWith(node)
    else parent.append(node)
  })
  while (parent.children.length > rows.length) {
    parent.lastChild.cancelMedia?.('leave')
    parent.lastChild.remove()
  }
  // A row may move or disappear. Never transfer focus by its old list position.
  if (focusKey && !active.isConnected && document.activeElement === document.body)
    for (const control of parent.querySelectorAll('[data-focus-key]'))
      if (control.dataset.focusKey === focusKey) {
        control.focus({ preventScroll: true })
        break
      }
}

function filter() {
  if (!view) return
  const tiles = [...document.querySelectorAll('.tile,.manage')]
  const entries = [...$('#inbox').children]
  const query = $('#search').value.normalize()
  const { show, visible, snippets } = clientStep('navigation', {
    event: 'search', current: { page }, query, find: $('#find').value,
    items: tiles.map(tile => ({ kind: tile.className,
      title: Array.from(tile.querySelector('.copy').children, part => part.textContent).join(' ').normalize() })),
    rooms: entries.map(entry => ({
      key: entry.threadId, title: entry.querySelector('b').textContent.normalize(),
      draft: drafts.get(`compose:${entry.threadId}`)?.text?.normalize(),
    })),
    messages: query && state ? state.messages.map(({ threadId, text, attachment }) => ({
      threadId, text: text.normalize(), file: attachment?.name.normalize(),
    })) : [],
  })
  tiles.forEach((tile, i) => { tile.hidden = !show[i] })
  for (const [i, entry] of entries.entries()) {
    const draft = drafts.get(`compose:${entry.threadId}`)?.text
    const preview = snippets[i] || (draft ? `Draft: ${draft}` : entry.preview)
    const span = entry.querySelector('.copy span')
    if (span.textContent !== preview) span.textContent = preview
    entry.hidden = !visible[i]
  }
}

function render(trace) {
  if (!state) return
  const hash = location.hash.slice(1)
  const nav = clientStep('navigation', { event: 'hash', target: hash, previous: lastRoute, thread })
  page = nav.route.page
  thread = nav.thread
  const chat = nav.section === 'chat'
  const library = nav.section === 'apps'
  const start = performance.now()
  let screen
  idle = false
  try {
    screen = view({ state, thread, chatGPTConnected, ...nav.route })
    thread = screen.inbox.find(room => room.selected)?.key ?? ''
  } finally {
    record('Blood render', start, screen ? 'ok' : 'failed', trace)
  }
  const scroll = $('#scroll')
  const changed = nav.changed
  const follow = chat && (changed || scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 48)
  if (nav.clearFind) $('#find').value = ''
  if (changed) scroll.scrollTop = 0
  lastRoute = hash
  const chatHref = thread === nav.thread ? nav.href : clientStep('navigation', { event: 'open', target: 'chat', thread }).href
  if (nav.showSettings) {
    history.replaceState(null, '', chatHref)
    lastRoute = location.hash.slice(1)
    preferences.showModal()
  }
  $('main').hidden = false
  $('main').className = (library ? 'library ' : '') + page
  $('main').classList.toggle('firstBot', !screen.bots.length)
  $('#apps').ariaCurrent = String(library)
  $('#messages').ariaCurrent = String(chat)
  $('#messages').href = chatHref
  $('#approvals').textContent = 'Approvals' + (screen.pending ? ` (${screen.pending})` : '')
  $('#settings').textContent = screen.pending ? `Settings (${screen.pending})` : 'Settings'
  $('#back').href = nav.back
  $('h1').textContent = screen.title
  $('#find').hidden = page !== 'apps'
  $('#profiles').hidden = page !== 'new' || !screen.bots.length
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
        visible.push({ kind: 'pending', key, entry: { ...entry, attachment: entry.attachment && { name: entry.attachment.name } } })
    }
  sync($('#outbox'), visible)
  filter()
}

function settleDrafts({ confirmed, missing }) {
  const plan = clientStep('drafts', { event: 'settle', ...draftState(), confirmed, missing })
  if (!plan.remove.length) return
  for (const key of plan.remove) {
    const { trace } = outbox.get(key)
    if (trace && !trace.run) {
      trace.run = uuid(clientStep('debug', { event: 'correlate', clientId: key, messages: state.messages, after: state.runs }).run)
    }
    outbox.delete(key)
  }
  for (const key of plan.clear) {
    drafts.delete(key)
    if (key === `compose:${thread}` && $('.compose')) $('.compose textarea').value = ''
  }
  saveChat()
  renderOutbox()
}

function saving() {
  const plan = clientStep('transport', { event: 'begin', command: true, signedOut, busy })
  if (plan.notice) $('#notice').textContent = plan.notice
  return plan.effect === 'stop'
}

async function send(action, input, retryId) {
  if (saving()) return
  const clientId = retryId ?? crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-')
  const current = draftState()
  const queued = clientStep('drafts', { event: 'enqueue', ...current,
    intent: { ...action, clientId, attached: !!input && current.media.files.has(action.threadId) }, retry: !!retryId, composing: !!input })
  const { send: key, clear } = queued
  if (!key) return
  if (!saveEnqueue(current, queued, window)) {
    $('#notice').textContent = queued.storageFailure
    return
  }
  const entry = outbox.get(key) ?? { command: queued.command, attachment: current.media.files.get(queued.transfer) }
  if (queued.draftKey) entry.draftKey = queued.draftKey
  for (const cleared of clear) {
    input.value = ''
    drafts.delete(cleared)
    input.form.refreshMedia()
    input.focus()
  }
  entry.error = ''
  outbox.set(key, entry)
  renderOutbox()
  if (action.type === 'message.send') $('#scroll').scrollTop = $('#scroll').scrollHeight
  const start = performance.now()
  entry.trace ??= { run: uuid(entry.command.runId) }
  const ok = await request({ ...queued.command, attachment: entry.attachment }, false, entry.trace)
  if (!signedOut) record(action.type === 'run.retry' ? 'retry' : 'send', start, ok ? 'ok' : 'failed', entry.trace)
  const visible = action.threadId === thread && !!$('.compose')
  const plan = clientStep('drafts', { event: 'complete', ...draftState(), clientId: key,
    accepted: ok, visible, error: $('#notice').textContent })
  if (!plan.error) return
  entry.error = plan.error
  if (plan.hideNotice) $('#notice').textContent = ''
  for (const { key, text, clientId } of plan.entries) {
    drafts.set(key, { text, clientId })
    saveChat()
    if (visible) $('.compose textarea').value = text
  }
  renderOutbox()
}

function decide(input) {
  return syncDecision({ current: state?.revision, target: revision, signedOut,
    connected: socket?.readyState === 1, ...input })
}

function feedback(plan) {
  if (['clearAll', 'clear', 'notice'].includes(plan.feedback)) $('#notice').textContent = plan.notice
  if (['clearAll', 'syncError', 'recover'].includes(plan.feedback)) $('#syncError').textContent = plan.notice
}

async function request(command, mcp = false, trace = {}) {
  const input = { command: !!command, op: command?.type, client: !!command?.clientId, mcp, current: state?.revision }
  const begin = clientStep('transport', { event: 'begin', ...input, signedOut, busy })
  feedback(begin)
  if (begin.effect !== 'request') return false
  input.chat = begin.chat
  const responsePlan = (status, next) => decide({
    status, command: !!command, chat: begin.chat,
    clientId: begin.chat ? command.clientId : undefined,
    state: next,
    outbox: (next || begin.chat) ? Array.from(outbox.values(), ({ command: { type, clientId, threadId, runId } }) =>
      ({ type, clientId, threadId, runId })) : undefined,
  })
  if (begin.exclusive) busy = true
  const start = performance.now()
  let synced = false, unchanged = false
  try {
    const response = await fetch(
      begin.path,
      {
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(begin.ms),
        ...(command && {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(command),
        }),
      },
    )
    const status = response.status
    let decision = responsePlan(status)
    let plan = clientStep('transport', { event: 'response', ...input, signedOut, status, plan: decision })
    let next, url
    if (plan.effect === 'snapshot' || plan.effect === 'decode') {
      next = await response.json()
      if (plan.effect === 'snapshot') decision = responsePlan(status, next)
      else {
        decision = responsePlan(status)
        if (response.ok && next?.authorizeUrl) url = new URL(next.authorizeUrl)
      }
      plan = clientStep('transport', { event: 'response', ...input, signedOut, status, plan: decision,
        body: true, redirect: !!url, protocol: url?.protocol, message: next?.error })
    }
    if (plan.effect === 'signOut') {
      signedOut = true
      setAlerts(false)
      $('.compose')?.cancelMedia()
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
      $('#notice').textContent = plan.notice
      return false
    }
    feedback(plan)
    unchanged = plan.unchanged
    if (plan.effect === 'redirect') {
      location.assign(url.href)
      return true
    }
    if (plan.effect === 'refresh') {
      const { href } = clientStep('navigation', { event: 'completed', target: command.type })
      if (href) location.hash = href
      await request()
      return true
    }
    if (plan.effect === 'apply') {
      if (!command && state) {
        trace.run = uuid(clientStep('debug', { event: 'correlate', before: state.runs, after: next.runs }).run)
      }
      const previous = state
      state = next
      try { render(trace) } catch (error) { state = previous; throw error }
      if (previous && alerts.checked && !alerts.disabled) {
        const unavailable = () => alertStep('registrationError')
        try {
          const alert = alertStep('snapshot', { allowed: Notification.permission === 'granted', focused: document.hasFocus(),
            before: previous.runs, after: next.runs })
          if (alert.effect === 'notify') {
            const notification = new Notification('Relay', { body: alert.message, tag: 'relay-completion' })
            notification.onerror = unavailable
            notification.onclick = () => { window.focus(); notification.close() }
          }
        } catch { unavailable() }
      }
    } else if (plan.effect !== 'accept') return false
    settleDrafts(decision)
    synced = true
    return true
  } catch (error) {
    const plan = clientStep('transport', { event: 'failure', ...input, signedOut, plan: responsePlan(0),
      message: error.message, errorName: error.name })
    feedback(plan)
    return plan.effect === 'accept'
  } finally {
    if (begin.exclusive) busy = false
    else if (!signedOut && !unchanged) record('sync', start, synced ? 'ok' : 'failed', trace)
  }
}

// Coalesce streaming revisions into at most one active GET and one catch-up.
let socket,
  timer,
  refreshing = false,
  revision = -1
async function refresh() {
  if (clientStep('transport', { event: 'refresh', refreshing, signedOut }).effect !== 'refresh') return false
  clearTimeout(timer)
  refreshing = true
  const ok = await request()
  refreshing = false
  const plan = clientStep('transport', { event: 'poll', ok, plan: decide({ pollOK: ok }) })
  if (plan.effect === 'schedule') timer = setTimeout(refresh, plan.ms)
  return plan.ready
}

function subscribe() {
  const start = clientStep('transport', { event: 'subscribe', signedOut, available: !!window.WebSocket, protocol: location.protocol })
  if (start.effect !== 'connect') return
  try {
    const url = new URL(start.path, location.href)
    url.protocol = start.route + ':'
    socket = new WebSocket(url)
    socket.onmessage = ({ data }) => {
      try {
        const event = JSON.parse(data)
        const plan = clientStep('transport', { event: 'hint', revision: event.revision, plan: decide({ event: event.revision }) })
        if (plan.effect !== 'hint') return socket.close()
        revision = plan.target
        if (plan.wake) refresh()
      } catch {
        socket.close()
      }
    }
    socket.onclose = () => {
      const plan = clientStep('transport', { event: 'close', plan: decide() })
      if (plan.wake) refresh()
      if (plan.effect === 'schedule') setTimeout(subscribe, plan.ms)
    }
  } catch {
    // Some environments only support the polling transport.
  }
}

const release = $('meta[name="relay-release"]').content
let checking = false
async function checkRelease() {
  const start = clientStep('transport', { event: 'check', checking, hidden: document.hidden, signedOut })
  if (start.effect !== 'check') return
  checking = true
  try {
    const response = await fetch(start.path, {
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(start.timeout),
    })
    const next = await response.text()
    // Fail closed without per-tab storage. A stale document must not retry the same navigation.
    const key = 'relay.reload'
    const last = JSON.parse(sessionStorage.getItem(key) || 'null')
    const evaluate = (refreshed, ok) => clientStep('transport', { event: 'release', release, next, status: response.status,
      lastTarget: last?.target, lastFrom: last?.from, refreshed, ok, idle, current: state?.revision,
      signedOut, refreshing, plan: decide(), busy, pending: !!outbox.size, hidden: document.hidden,
      editing: !!$('dialog[open], input:focus, textarea:focus, select:focus, input:checked, .media[data-active]'),
      searching: !!($('#search').value || $('#find').value), syncError: !!$('#syncError').textContent,
      notice: $('#notice').textContent, credential: !!$('form [name="credential"]'),
      drafts: Array.from(drafts, ([key, draft]) => ({ key, text: !!draft.text })) })
    const plan = evaluate(false)
    if (plan.effect === 'clear') sessionStorage.removeItem(key)
    if (plan.effect !== 'refresh') return
    // A missed socket event can hide an active run. Recheck local edits after the GET too.
    if (evaluate(true, await refresh()).effect !== 'save') return
    if (clientStep('transport', { event: 'saved', ok: saveChat() }).effect !== 'reload') return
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
const alerts = $('#completionAlerts')
const alertHint = 'While this tab is open in the background. No task or reply text.'
function alertStep(event, facts) {
  const plan = clientStep('media', { event, tab: true, enabled: alerts.checked, expired: signedOut, ...facts })
  if (plan.effect === 'enable' || plan.effect === 'disconnect') setAlerts(plan.effect === 'enable', plan.message || alertHint)
  return plan
}
function setAlerts(enabled, hint = alertHint) {
  alerts.checked = enabled
  $('#alertStatus').textContent = hint
  try { sessionStorage.setItem('relay.completionAlerts', String(enabled)) } catch { /* This page only. */ }
}
function restoreAlerts() {
  if (!window.isSecureContext || typeof window.Notification?.requestPermission !== 'function') return
  $('#alertSetting').hidden = false
  $('#alertStatus').textContent = alertHint
  try {
    const plan = clientStep('media', { event: 'restore', tab: true, allowed: Notification.permission === 'granted',
      enabled: sessionStorage.getItem('relay.completionAlerts') === 'true' })
    alerts.checked = plan.effect === 'enable'
  } catch { alerts.checked = false }
  alerts.onchange = async () => {
    if (alertStep(alerts.checked ? 'enable' : 'disable').effect !== 'authorize') return
    alerts.disabled = true
    try {
      const allowed = await Notification.requestPermission() === 'granted'
      alertStep('authorization', { allowed })
    } catch {
      alertStep('authorization', { failed: true })
    } finally { alerts.disabled = false }
  }
}
$('#settings').onclick = () => {
  if (alerts.checked) alertStep('settings', { allowed: Notification.permission === 'granted' })
  preferences.showModal()
}
$('#closeSettings').onclick = () => preferences.close()
preferences.onclick = event => {
  if (event.target.closest('a')) preferences.close()
}
preferences.onclose = () => { preferences.querySelector('details').open = false }
preferences.addEventListener('toggle', () => {
  if (preferences.open && !signedOut && $('#connection').hidden) checkAccounts()
})
// Both Worker and standalone deployments use Access over HTTPS. The HTTP demo has no session.
$('#signOut').hidden = location.protocol !== 'https:'
$('#signOut').onclick = () => {
  if (!confirm('Sign out of all apps in this Cloudflare Access session? Unsent Relay drafts in this tab will be lost.')) return
  const plan = clientStep('accounts', { event: 'workspace', action: 'logout' })
  if (plan.effect !== 'discard') return
  $('.compose')?.cancelMedia()
  setAlerts(false)
  drafts.clear()
  outbox.clear()
  if (!saveChat()) alert('Couldn’t clear saved drafts. Close this tab after signing out.')
  signedOut = true
  socket?.close()
  clearDiagnostics()
  location.replace(plan.path)
}
async function checkAccounts() {
  const authStart = performance.now()
  try {
    const { path, method } = clientStep('accounts', { event: 'credential', action: 'check' })
    const response = await fetch(path, { method, redirect: 'error', cache: 'no-store' })
    const { connected, zen, anthropic } = response.ok ? await response.json() : {}
    const plan = clientStep('accounts', { event: 'settings', status: response.status, connected, zen, anthropic,
      present: typeof connected === 'boolean', previous: chatGPTConnected, signedOut })
    record('Provider account', authStart, plan.outcome)
    $('#connection').hidden = plan.effect !== 'show'
    if (plan.render) {
      chatGPTConnected = plan.connected
      render()
    }
  } catch {
    record('Provider account', authStart, 'failed')
  }
}
const loadStart = performance.now()
try {
  view = await load(wasm)
  restoreAlerts()
  restoreSnapshot(window, drafts, outbox)
  checkAccounts()
  record('Blood load', loadStart, 'ok')
  subscribe()
  refresh()
  window.addEventListener('online', refresh)
  window.addEventListener('pagehide', () => $('.compose')?.cancelMedia('leave'))
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) $('.compose')?.cancelMedia('leave')
    else if (!signedOut) checkAccounts()
  })
  setInterval(checkRelease, clientStep('transport', { event: 'check', hostname: location.hostname }).ms)
  document.addEventListener('visibilitychange', checkRelease)
} catch (error) {
  record('Blood load', loadStart, 'failed')
  $('#notice').textContent = error.message
}
