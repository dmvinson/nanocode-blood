import { load, syncDecision, clientStep } from './view.mjs'
import { watchRelease } from './release.mjs'
import { composerMedia } from './media.mjs'
import { saveEnqueue, saveSnapshot, restoreSnapshot, snapshot } from './storage.mjs'
import wasm from 'relay:view'
import { clearDiagnostics, record, uuid } from './diagnostics.mjs'
import { header, icon } from './chrome.mjs'

const $ = (selector) => document.querySelector(selector)
header()
const special = { accounts: $('#connection'), notifications: $('#alertSetting'), diagnostics: $('#diagnostics'), signout: $('#signOut') }
for (const [name, control] of Object.entries(special)) {
  control.prepend(icon(name))
  if (name === 'accounts' || name === 'diagnostics') control.append(icon('go'))
}
$('#back').prepend(icon('back'))
$('#closeDiagnostics').prepend(icon('back'))
$('#toggleSearch').append(icon('search'))
$('#openCreate').append(icon('plus'))
$('#edit').append(icon('more'))
$('#choices a').prepend(avatar('Scout'))
$('#choices a:last-child').prepend(icon('people'))
let memoryBot = '', editing = '', requesting = ''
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
function el(tag, cls, text = '') {
  const node = document.createElement(tag)
  node.className = cls
  node.textContent = text
  return node
}

function avatar(name, picture) {
  name = ['Scout', 'Ranger', 'Camp', 'Orbit', 'Moss', 'Vector'][Number(picture) - 1] ?? name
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
      node.closest('details')?.removeAttribute('open')
    }
  }
  return node
}

function identity(editor, input, bot, members) {
  const draft = drafts.get(editor.id)
  const portrait = el('div', 'portrait')
  const preview = el('div', 'stack')
  const fields = el('div', 'identityInput')
  input.autocomplete = 'off'
  input.maxLength = 80
  input.name = 'name'
  fields.append(input)
  portrait.append(preview, fields)
  editor.append(portrait)
  if (members) return () => {
    const selected = members()
    preview.replaceChildren(...selected.slice(0, 3).map(b => avatar(b.name, b.avatar)))
    if (!selected.length) preview.append(icon('people'))
  }
  input.placeholder = 'Name your bot'
  const faces = el('div', 'faces')
  const picture = el('input', '')
  picture.type = 'hidden'
  picture.name = 'avatar'
  picture.defaultValue = draft?.avatar ?? (bot ? bot.avatar : '1') ?? ''
  for (let i = 1; i <= 6; i++) {
    const face = el('button', '')
    face.type = 'button'
    face.ariaLabel = `Avatar ${i}`
    face.append(avatar('', i))
    face.onclick = () => { picture.value = String(i); editor.oninput() }
    faces.append(face)
  }
  fields.append(faces, picture)
  modelFields(editor, draft ?? clientStep('forms', { event: 'model', model: bot?.model ?? '' }))
  const instructions = el('textarea', '')
  instructions.name = 'instructions'
  instructions.ariaLabel = 'Instructions'
  instructions.placeholder = 'What should this bot do?'
  instructions.maxLength = 8000
  instructions.value = draft?.instructions ?? bot?.instructions ?? ''
  editor.append(instructions)
  return () => {
    preview.replaceChildren(avatar(input.value.trim(), picture.value))
    Array.from(faces.children).forEach((face, i) => { face.ariaPressed = String(i + 1 === Number(picture.value)) })
  }
}

function modelFields(editor, saved) {
  editor.append($('#modelSettings').content.cloneNode(true))
  const { provider, model } = editor.elements
  const row = editor.querySelector('.modelRow')
  row.append(icon('down'))
  const dialog = editor.querySelector('.modelPicker')
  const search = dialog.querySelector('input')
  const list = dialog.querySelector('.choices')
  let listing = '', pending, original
  provider.value = saved.provider
  model.value = saved.model
  function choose(id) {
    model.value = id
    original = undefined
    dialog.close()
    renderModels()
    editor.oninput()
  }
  function renderModels() {
    const fields = clientStep('forms', { event: 'model', provider: provider.value, model: model.value,
      query: search.value, listing, loading: !!pending })
    const option = provider.selectedOptions[0]
    row.querySelector('span').textContent = `${option.text} · ${fields.title}`
    dialog.querySelector('small').textContent = option.dataset.billing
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
  if (renderModels().resolveTitle) discover()
  row.onclick = () => {
    original = { provider: provider.value, model: model.value, listing }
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
  dialog.onclose = () => {
    if (dialog.open) return
    pending?.abort()
    pending = undefined
    if (original) {
      provider.value = original.provider
      model.value = original.model
      listing = original.listing
      renderModels()
    }
  }
  dialog.querySelector('button').onclick = () => dialog.close()
  provider.oninput = event => event.stopPropagation()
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
    discover()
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
  const input = el(['compose', 'call'].includes(kind) ? 'textarea' : 'input', '')
  input.placeholder = input.ariaLabel = title
  input.value = drafts.get(key)?.text ?? row.bot?.name ?? row.detail
  const fields = () => ({ text: input.value, members,
    provider: node.elements.provider?.value, model: node.elements.model?.value,
    instructions: node.elements.instructions?.value, avatar: node.elements.avatar?.value })
  const button = el('button', 'primary', 'Add')
  button.dataset.command = action.type
  let update
  node.oninput = () => {
    drafts.set(key, { ...fields(), attachment: drafts.get(key)?.attachment })
    update?.()
    if (kind === 'compose') {
      saveChat()
      filter()
    }
  }
  input.required = true
  if (kind === 'group' || kind === 'profile' || action.type === 'bot.create') {
    node.classList.add('editor')
    button.textContent = kind === 'group' ? 'Create group' : row.bot ? 'Save changes' : 'Create bot'
    const preview = identity(node, input, row.bot, kind === 'group' && (() => bots.filter(bot => members.includes(bot.id))))
    update = () => {
      preview()
      button.disabled = !clientStep('forms', { event: 'ready', kind, action, ...fields(), bots: ids }).ready
    }
    update()
  }
  if (kind === 'group') {
    const list = el('div', 'members')
    for (const bot of bots) {
      const label = el('label', '', bot.name)
      const checkbox = el('input', '')
      checkbox.type = 'checkbox'
      checkbox.name = 'member'
      checkbox.value = bot.id
      checkbox.checked = members.includes(bot.id)
      checkbox.oninput = () => {
        members = clientStep('forms', { event: 'select', bots: ids, members, toggle: bot.id }).members
      }
      label.prepend(avatar(bot.name, bot.avatar))
      label.append(checkbox, icon('check'))
      list.append(label)
    }
    node.append(list)
  }
  if (row.recipients.length > 1) {
    const select = el('select', '')
    select.ariaLabel = 'Reply from'
    for (const id of row.recipients)
      select.add(new Option(`To ${bots.find((b) => b.id === id)?.name ?? id}`, id))
    const recipient = drafts.get(`recipient:${action.threadId}`)
    select.value = clientStep('forms', { event: 'select', recipients, recipient }).recipient
    select.onchange = () => {
      drafts.set(`recipient:${action.threadId}`, clientStep('forms', { event: 'select', recipients, recipient: select.value }).recipient)
      saveChat()
    }
    node.append(select)
  }
  if (!update) node.append(input)
  if (kind === 'call') {
    button.textContent = title
    input.ariaLabel = `JSON arguments · ${title}`
    input.spellcheck = false
  }
  if (kind === 'compose') {
    input.placeholder = row.requesting ? 'Describe your app…' : 'Message'
    input.rows = 1
    button.replaceChildren(icon('up'))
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
      ...fields(), bots: ids, recipients,
      recipient: recipients.length > 1 ? node.querySelector('select').value : undefined })
    if (notice) $('#notice').textContent = notice
    if (!command) return
    if (effect === 'send') {
      requesting = ''
      input.placeholder = 'Message'
      return send(command, input)
    }
    const sent = drafts.get(key)
    const rooms = () => ['new', 'group'].includes(page) ? state.threads.map(room => room.id) : []
    const known = rooms()
    const accepted = await request(command, effect === 'mcp')
    const current = drafts.get(key)
    const done = clientStep('forms', { event: 'complete', kind, action, accepted, unchanged: current === sent,
      page, known, rooms: rooms() })
    if (done.clear) {
      drafts.delete(key)
      if (kind === 'profile' && editing === row.bot.id) {
        editing = ''
        render()
      }
      // Sync can move or replace the submitting form before it returns.
      if (done.reset) document.getElementById(key)?.reset()
    }
    if (done.open) location.hash = clientStep('navigation', { event: 'open', target: 'chat', key: done.open }).href
  }
  return node
}

function disclosure(title, content) {
  const details = el('details', 'disclosure')
  details.append(el('summary', '', title), content)
  return details
}

function widget(r, bots) {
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
  if (r.kind === 'setup') {
    const details = disclosure('Add connection', setup(r.recipients))
    const summary = details.querySelector('summary')
    summary.className = 'action'
    summary.prepend(icon('plus'))
    return details
  }
  if (r.field) return form(r, bots)
  const { kind, title, detail, action, target, selected } = r
  if (Object.hasOwn(special, target)) return special[target]
  if (kind === 'heading') return el('h3', 'heading', title)
  if (kind === 'botPicker') {
    const label = el('label', 'item', 'Bot')
    const menu = el('select', '')
    menu.id = 'memoryBot'
    for (const bot of bots) menu.add(new Option(bot.name, bot.id))
    menu.value = r.key
    menu.onchange = () => { memoryBot = menu.value; render(); $('#memoryBot').focus() }
    label.prepend(icon('accounts'))
    label.append(menu)
    return label
  }
  if (kind === 'memoryEntry') {
    const item = el('div', 'item memoryEntry')
    item.append(el('span', '', detail), el('small', '', title))
    if (r.controls.length) {
      const more = el('button', 'more')
      more.ariaLabel = 'Manage memory'
      more.append(icon('more'))
      const menu = el('div', 'menu')
      menu.popover = 'auto'
      more.popoverTargetElement = menu
      for (const control of r.controls) menu.append(widget(control, bots))
      menu.onclick = () => menu.hidePopover()
      item.append(more, menu)
    }
    return item
  }
  if (kind === 'details' || kind === 'decisions') {
    const group = el('div', kind)
    for (const item of r.items) group.append(widget(item, bots))
    return kind === 'details' ? disclosure(title, group) : group
  }
  if (kind === 'connectChatGPT') {
    const link = el('a', 'link', title)
    link.href = '/connect'
    return link
  }
  if (kind === 'grant') {
    const label = el('label', 'grant item', title)
    const menu = el('select', '')
    menu.dataset.command = action.type
    menu.dataset.focusKey = JSON.stringify(action)
    menu.add(new Option('Off', 'off'))
    menu.add(new Option('Ask first', 'ask'))
    if (selected) menu.add(new Option('Allow', 'auto'))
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
  if (target === 'request') {
    const empty = el('div', 'emptyApps', detail)
    node.append(icon('chat'), title)
    node.onclick = () => { requesting = node.hash }
    empty.append(node)
    return empty
  }
  if (['tile', 'manage', 'toolEntry'].includes(kind)) {
    node.classList.add('item')
    if (kind !== 'toolEntry') node.append(icon(kind === 'tile' ? target : 'connections'))
    if (target === 'approvals') node.id = 'approvals'
    node.append(el('span', 'caption', title))
    if (detail) node.append(el('span', kind === 'tile' ? 'number' : 'value', detail))
    node.append(icon('go'))
    return node
  }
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
  if (kind === 'mcp') {
    node.classList.add('action')
    if (action.approve) node.classList.add('primary')
    if (action.type === 'disconnect') node.classList.add('danger')
    if (action.type === 'disconnect' || action.type === 'refresh') node.append(icon(action.type === 'refresh' ? 'refresh' : 'signout'))
  }
  if (kind === 'thread') {
    node.dataset.focusKey = node.href
    node.ariaCurrent = String(selected)
  }
  if (kind === 'thread' || kind === 'message') node.append(avatar(r.author ?? title, r.picture))
  const text = el('div', 'copy')
  if (kind !== 'mine' && (kind !== 'message' || r.showAuthor)) text.append(el('b', '', r.author ?? title))
  if (r.status) {
    const status = el('div', 'status', r.status)
    if (r.inline) status.append(widget(r.inline, bots))
    text.append(status)
  }
  if (r.summary) text.append(el('span', '', r.summary))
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
  } else if (r.summary && detail) text.append(disclosure('Details', el('span', '', detail)))
  else if (detail || kind === 'thread') text.append(el('span', '', detail))
  if (kind === 'thread') {
    node.threadId = r.key
    node.preview = detail
  }
  if ((kind === 'mine' || kind === 'message') && detail && !action.type && !link) {
    const actions = el('details', 'messageActions')
    const toggle = el('summary', '')
    toggle.ariaLabel = 'Message actions'
    toggle.append(icon('more'))
    actions.append(toggle)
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
    actions.append(copy)
    if (page === 'chat' || page === 'inbox') {
      for (const [event, label] of [['quote', 'Quote'], ['edit', 'Edit as new']]) {
        const button = el('button', 'copyMessage', label)
        button.onclick = () => {
          const input = $('.compose textarea')
          input.value = clientStep('messages', { event, text: detail, draft: input.value }).value
          input.dispatchEvent(new Event('input', { bubbles: true }))
          input.focus()
        }
        actions.append(button)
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
        actions.append(share)
      }
    }
    text.append(actions)
  }
  node.append(text)
  return node
}

// Keep existing DOM nodes during polling so selection, focus and IME survive deltas.
function sync(parent, rows, bots) {
  const active = document.activeElement
  const focusKey = parent.contains(active) && active.dataset.focusKey
  rows.forEach((row, i) => {
    const needsBots = row.kind === 'group' || row.kind === 'botPicker' || (row.field && row.recipients.length > 1)
    const token = JSON.stringify([row, needsBots ? bots.map(({ id, name, avatar }) => [id, name, avatar]) : null])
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
  const tiles = [...document.querySelectorAll('.toolEntry')]
  const entries = [...$('#inbox').children]
  const query = $('#search').value.normalize()
  const { show, visible, snippets } = clientStep('navigation', {
    event: 'search', current: { page }, query, find: $('#find').value,
    items: tiles.map(tile => ({ kind: 'toolEntry', title: tile.textContent.normalize() })),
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

// Group adjacent controls from the projection without changing which actions are offered.
function presentation(rows, bots) {
  if (page === 'memory' && rows[0]?.field) {
    const list = [{ kind: 'botPicker', key: rows[0].action.botId }, rows[0]]
    if (rows.length > 1) list.push({ kind: 'heading', title: 'Memories' })
    for (const row of rows.slice(1)) {
      if (row.kind === 'message') list.push({ ...row, kind: 'memoryEntry', controls: [] })
      else list.at(-1).controls.push(row)
    }
    return list
  }
  if (page === 'inspect') {
    const info = rows.find(r => r.kind === 'info' && r.summary)
    if (!info) return rows
    const items = [{ ...info, summary: '' }, ...rows.filter(r => r.kind === 'code')]
    return rows.filter(r => r.kind !== 'code').map(r => r === info ? { kind: 'details', title: info.summary, items } : r)
  }
  const list = []
  for (const row of rows) {
    if (row.kind === 'mcp' && row.action.requestId) {
      if (list.at(-1)?.kind !== 'decisions' || list.at(-1).key !== row.key)
        list.push({ kind: 'decisions', key: row.key, items: [] })
      list.at(-1).items.push(row)
    } else if (row.kind === 'button' && ['run.cancel', 'run.retry'].includes(row.action.type) &&
      list.at(-1)?.kind === 'message' && row.action.runId === list.at(-1).key) {
      list.at(-1).inline = row
    } else list.push(row)
  }
  if (page === 'chat' || page === 'inbox') {
    const authors = new Map(state.messages.map(m => [m.id, m.author]))
    const runs = new Map(state.runs.map(run => [run.id, run]))
    for (const row of list) {
      if (row.kind !== 'message') continue
      const run = runs.get(row.key)
      const bot = bots.get(run?.botId ?? authors.get(row.key))
      row.author = bot?.name ?? row.title
      row.picture = bot?.avatar
      row.showAuthor = !bots.has(thread) || bot?.id !== thread
      if (run) row.status = ({ queued: 'Thinking…', running: 'Thinking…', waiting: 'Waiting for approval',
        failed: 'Couldn’t reply.', cancelled: 'Stopped' })[run.status] ?? run.status
    }
  }
  return list
}

function render(trace) {
  if (!state) return
  const hash = location.hash.slice(1)
  const nav = clientStep('navigation', { event: 'hash', target: hash, previous: lastRoute, thread })
  page = nav.route.page
  thread = nav.thread
  if (nav.changed) editing = ''
  if (requesting !== location.hash) requesting = ''
  const chat = page === 'chat' || page === 'inbox'
  const start = performance.now()
  let screen
  idle = false
  try {
    screen = view({ state, thread, chatGPTConnected, botId: memoryBot, ...nav.route })
    thread = screen.inbox.find(room => room.selected)?.key ?? ''
  } finally {
    record('Blood render', start, screen ? 'ok' : 'failed', trace)
  }
  const scroll = $('#scroll')
  const bots = new Map(screen.bots.map(bot => [bot.id, bot]))
  const profile = bots.get(editing)
  const split = chat && !profile && screen.bots.length > 0
  const editor = profile || page === 'new' || page === 'group'
  const changed = nav.changed || !!profile !== $('main').classList.contains('editing')
  const follow = split && (changed || scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 48)
  if (nav.clearFind) $('#find').value = ''
  if (changed) {
    scroll.scrollTop = $('section').scrollTop = 0
    $('#choices').hidePopover()
    $('dialog[aria-labelledby="diagnosticTitle"]').close()
  }
  lastRoute = hash
  $('main').hidden = false
  $('main').className = page
  $('main').classList.toggle('split', split)
  $('main').classList.toggle('editing', !!profile)
  $('main').classList.toggle('editorPage', !!editor)
  $('main').classList.toggle('requesting', !!requesting)
  $('#apps').ariaCurrent = String(nav.section === 'apps')
  $('#messages').ariaCurrent = String(nav.section === 'chat')
  $('#settings').ariaCurrent = String(nav.section === 'settings')
  $('#settings').ariaLabel = screen.pending ? `Settings (${screen.pending} pending)` : 'Settings'
  $('#back').href = requesting ? '#apps' : nav.back
  $('#back').hidden = page === 'settings' || page === 'apps' || (chat && !split && !profile)
  const parent = nav.route.tool ? state.mcp?.connections?.find(c => c.id === nav.route.connection)?.name ?? 'Tools' : 'Connections'
  $('#back span').textContent = editor ? 'Messages' : chat ? '' : page === 'inspect' ? parent : 'Settings'
  $('#back').ariaLabel = $('#back span').textContent || 'Back'
  $('#edit').hidden = !split
  $('#edit').onclick = () => {
    editing = $('.compose select')?.value ?? screen.inbox.find(r => r.selected)?.recipients[0]
    render()
  }
  $('h1').textContent = profile ? 'Edit bot' : screen.title
  $('#find').hidden = page !== 'inspect' || !!nav.route.tool
  for (const room of screen.inbox) room.picture = bots.get(room.key)?.avatar
  sync($('#inbox'), screen.inbox, screen.bots)
  const rows = profile ? [{ kind: 'profile', title: 'Bot name', field: 'name', bot: profile,
    action: { type: 'bot.update', botId: profile.id }, editorKey: `profile:${profile.id}`, recipients: [] }] : screen.rows
  const compose = rows.filter(r => r.kind === 'compose')
  if (compose.length) compose[0].requesting = !!requesting
  sync($('#rows'), presentation(rows.filter(r => r.kind !== 'compose'), bots), screen.bots)
  sync($('#composer'), compose, screen.bots)
  $('#rows').role = split ? 'log' : 'region'
  renderOutbox()
  if (changed && requesting) $('.compose textarea')?.focus()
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
      for (const id of ['inbox', 'rows', 'composer', 'outbox'])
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

$('#search').oninput = $('#find').oninput = filter
$('#toggleSearch').onclick = () => {
  const search = $('#search')
  search.hidden = !search.hidden
  $('#toggleSearch').ariaExpanded = String(!search.hidden)
  if (search.hidden) {
    search.value = ''
    filter()
    $('#toggleSearch').focus()
  } else search.focus()
}
$('#search').onkeydown = event => {
  if (event.key === 'Escape' && !event.isComposing) $('#toggleSearch').click()
}
$('#back').onclick = event => {
  if (!editing) return
  event.preventDefault()
  editing = ''
  render()
  $('#edit').focus()
}
$('#messages').onclick = () => {
  if (editing) { editing = ''; render() }
}
onhashchange = () => render()
const alerts = $('#completionAlerts')
const alertStatus = $('#alertStatus')
const alertHint = 'Keep this tab open for notifications.'
function alertStep(event, facts) {
  const plan = clientStep('media', { event, tab: true, enabled: alerts.checked, expired: signedOut, ...facts })
  if (plan.effect === 'enable' || plan.effect === 'disconnect') setAlerts(plan.effect === 'enable', plan.message)
  return plan
}
function setAlerts(enabled, hint) {
  alerts.checked = enabled
  alertStatus.textContent = hint || (enabled ? alertHint : '')
  try { sessionStorage.setItem('relay.completionAlerts', String(enabled)) } catch { /* This page only. */ }
}
function restoreAlerts() {
  if (!window.isSecureContext || typeof window.Notification?.requestPermission !== 'function') return
  $('#alertSetting').hidden = false
  try {
    const plan = clientStep('media', { event: 'restore', tab: true, allowed: Notification.permission === 'granted',
      enabled: sessionStorage.getItem('relay.completionAlerts') === 'true' })
    alerts.checked = plan.effect === 'enable'
    if (alerts.checked) alertStatus.textContent = alertHint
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
  if (!signedOut && special.accounts.hidden) checkAccounts()
}
// Cloudflare Access sessions require HTTPS.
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
    special.accounts.hidden = plan.effect !== 'show'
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
  watchRelease(window, () => ({ idle, current: state?.revision, signedOut, refreshing,
    plan: decide(), busy, drafts, outbox }), refresh, saveChat)
} catch (error) {
  record('Blood load', loadStart, 'failed')
  $('#notice').textContent = error.message
}
