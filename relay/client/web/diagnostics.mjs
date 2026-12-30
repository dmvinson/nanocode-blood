import { clientStep, diagnosticHint } from './view.mjs'

let limit
const local = []
const dialog = document.querySelector('dialog[aria-labelledby="diagnosticTitle"]')
const trigger = document.querySelector('#diagnostics')
const list = document.querySelector('#events')
const status = document.querySelector('#diagnosticStatus')
const refresh = document.querySelector('#refreshDiagnostics')
const filter = document.querySelector('#diagnosticRun')
let pending

export function uuid(value) {
  if (typeof value === 'string' && /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(value))
    return value
}

// A shared run reference lets a later state revision identify a lost send response.
export function record(stage, start, outcome, trace) {
  limit ??= clientStep?.('debug', { event: 'refresh' }).limit
  local.unshift({ at: Date.now(), stage, outcome, ms: Math.round(performance.now() - start), trace })
  if (local.length > limit) local.pop()
}

function show(server, selected = '') {
  list.replaceChildren()
  filter.replaceChildren(new Option('All events', ''))
  const now = Date.now()
  const events = local.map(({ trace, ...event }) => ({ ...event, run: trace?.run, source: 'Browser' }))
  const tags = []
  for (const event of server.slice(0, limit)) {
    if (typeof event?.stage !== 'string' || typeof event.outcome !== 'string') continue
    const { at, stage, outcome, ms, run, attempt } = event
    if (!Number.isSafeInteger(at)) continue
    tags.push({ stage, outcome })
    events.push({ at, stage, outcome, ms, run: uuid(run), attempt: uuid(attempt), source: 'Server' })
  }
  const { indices } = clientStep('debug', { event: 'display', dates: events.map(e => e.at), now,
    local: local.length, server: tags })
  for (const index of indices) {
    const { at, stage, outcome, ms, run, attempt, source } = events[index]
    if (run && !filter.namedItem(run)) {
      const option = new Option(`${new Date(at).toLocaleTimeString()} · Run ${run.slice(0, 8)}`, run)
      option.id = run
      filter.add(option)
    }
    const row = document.createElement('div')
    row.dataset.run = run ?? ''
    const title = document.createElement('b')
    const label = stage === 'firstDelta' ? 'First delta' : stage[0].toUpperCase() + stage.slice(1)
    title.textContent = `${label} · ${outcome}`
    row.append(title, `${source} · ${new Date(at).toLocaleTimeString()}`)
    if (Number.isFinite(ms) && ms >= 0) row.append(` · ${Math.round(ms)} ms`)
    for (const [label, id] of [['Run', run], ['Attempt', attempt]]) {
      if (!id) continue
      const code = document.createElement('code')
      code.textContent = `${label} ${id.slice(0, 8)}`
      code.title = id
      row.append(code)
    }
    // A failed module load cannot supply its own recovery hint.
    const advice = diagnosticHint
      ? diagnosticHint(stage, outcome)
      : stage === 'Blood load' && 'Reload Relay to restart the view.'
    if (advice) {
      const note = document.createElement('div')
      note.className = 'hint'
      note.textContent = advice
      row.append(note)
    }
    list.append(row)
  }
  if (!list.childElementCount) list.textContent = 'No recent events.'
  filter.hidden = false
  filter.disabled = filter.length < 2
  if (selected && filter.namedItem(selected)) filter.value = selected
  filter.onchange()
}

filter.onchange = () => {
  const runs = Array.from(list.children, row => row.dataset.run)
  const visible = new Set(clientStep('debug', { event: 'filter', runs, selected: filter.value }).indices)
  for (const [i, row] of Array.from(list.children).entries()) row.hidden = !visible.has(i)
  list.scrollTop = 0
}

async function load() {
  if (!clientStep) {
    status.textContent = 'Reload Relay to restart the view.'
    return
  }
  const controller = new AbortController()
  pending = controller
  refresh.disabled = true
  status.textContent = 'Loading server events…'
  const selected = filter.value
  show([], selected)
  try {
    const { path, timeout } = clientStep('debug', { event: 'refresh' })
    const response = await fetch(path, {
      cache: 'no-store', redirect: 'error', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]),
    })
    const { effect } = clientStep('debug', { event: 'response', status: response.status, cancelled: controller.signal.aborted })
    if (effect === 'ignore') return
    if (effect === 'clear') {
      local.length = 0
      list.replaceChildren()
      filter.replaceChildren()
      filter.hidden = true
      status.textContent = 'Sign in and reload Relay to see diagnostics.'
      return
    }
    if (effect !== 'show') throw Error()
    const { events } = await response.json()
    if (!Array.isArray(events)) throw Error()
    if (controller.signal.aborted) return
    status.textContent = events.length ? '' : 'No recent server events.'
    show(events, selected)
  } catch {
    if (!controller.signal.aborted) status.textContent = 'Server events unavailable. Check your connection and refresh.'
  } finally {
    if (!controller.signal.aborted) refresh.disabled = false
  }
}

export function clearDiagnostics() {
  local.length = 0
  dialog.close()
  trigger.hidden = true
}

trigger.onclick = () => {
  dialog.showModal()
  load()
}
refresh.onclick = load
document.querySelector('#closeDiagnostics').onclick = () => dialog.close()
dialog.onclose = () => {
  pending?.abort()
  list.replaceChildren()
  filter.replaceChildren()
  status.textContent = ''
}
