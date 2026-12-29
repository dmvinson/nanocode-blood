const stages = new Set([
  'auth', 'send', 'retry', 'reassign', 'cancel', 'dispatch', 'claim', 'provider', 'firstDelta',
  'progress', 'tool', 'approval', 'resume', 'publish', 'notification', 'mcp', 'sync', 'socket',
])
const outcomes = new Set([
  'ok', 'failed', 'partial', 'skipped', 'queued', 'started', 'recovered', 'replay', 'stale',
  'connect', 'pending', 'rejected', 'invalidated', 'running', 'completed', 'uncertain', 'waiting', 'cancelled',
])
const limit = 128
const local = []
const dialog = document.querySelector('dialog[aria-labelledby="diagnosticTitle"]')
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
  local.unshift({ at: Date.now(), stage, outcome, ms: Math.round(performance.now() - start), trace })
  if (local.length > limit) local.pop()
}

function hint(stage, outcome) {
  if (outcome === 'connect' || (stage === 'Provider account' && outcome === 'failed')) return 'Check provider sign-in in Settings.'
  if (stage === 'notification' && outcome === 'skipped') return 'No push sent. Check device registration and push configuration.'
  if (stage === 'notification' && outcome !== 'ok') return 'Check push credentials and device registration.'
  if (stage === 'tool' && outcome === 'uncertain') return 'Check the remote service before retrying this action.'
  if (stage === 'progress' && outcome === 'uncertain') return 'A streaming update was not confirmed. Check the final reply.'
  if (outcome === 'waiting' || (stage === 'approval' && outcome === 'pending')) return 'Check Approvals.'
  if (!['failed', 'uncertain', 'partial'].includes(outcome)) return
  if (stage === 'auth') return 'Check sign-in and reload Relay.'
  if (stage === 'sync' || stage === 'socket') return 'Check your connection. Relay retries automatically.'
  if (stage === 'Blood render' || stage === 'Blood load') return 'Reload Relay to restart the view.'
  if (stage === 'send' || stage === 'retry') return 'Check the conversation before retrying.'
  return 'Check the run in Messages and review any pending approvals.'
}

function show(server, selected = '') {
  list.replaceChildren()
  filter.replaceChildren(new Option('All events', ''))
  const now = Date.now()
  const events = local.map(({ trace, ...event }) => ({ ...event, run: trace?.run, source: 'Browser' }))
  for (const event of server.slice(0, limit)) {
    if (!stages.has(event?.stage) || !outcomes.has(event.outcome)) continue
    const { at, stage, outcome, ms, run, attempt } = event
    if (!Number.isSafeInteger(at)) continue
    events.push({ at, stage, outcome, ms, run: uuid(run), attempt: uuid(attempt), source: 'Server' })
  }
  for (const { at, stage, outcome, ms, run, attempt, source } of events.sort((a, b) => b.at - a.at)) {
    if (at < now - 86400000 || at > now + 60000) continue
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
    const advice = hint(stage, outcome)
    if (advice) {
      const note = document.createElement('div')
      note.className = 'hint'
      note.textContent = advice
      row.append(note)
    }
    list.append(row)
  }
  if (!list.childElementCount) list.textContent = 'No recent events.'
  filter.hidden = filter.length < 2
  if (selected && filter.namedItem(selected)) filter.value = selected
  filter.onchange()
}

filter.onchange = () => {
  for (const row of list.children) row.hidden = !!filter.value && row.dataset.run !== filter.value
  list.scrollTop = 0
}

async function load() {
  const controller = new AbortController()
  pending = controller
  refresh.disabled = true
  status.textContent = 'Loading server events…'
  const selected = filter.value
  show([], selected)
  try {
    const response = await fetch('/api/diagnostics', {
      cache: 'no-store', redirect: 'error', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    })
    if (response.status === 401 || response.status === 403) {
      if (!controller.signal.aborted) {
        local.length = 0
        list.replaceChildren()
        filter.replaceChildren()
        filter.hidden = true
        status.textContent = 'Sign in and reload Relay to see diagnostics.'
      }
      return
    }
    if (!response.ok) throw Error()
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
  document.querySelector('#diagnostics').hidden = true
}

document.querySelector('#diagnostics').onclick = () => {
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
