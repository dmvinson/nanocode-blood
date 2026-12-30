import { clientStep } from './view.mjs'

export const storageKey = 'relay.chat.v1'

export function snapshot(drafts, outbox) {
  // Maps stay host-side when the snapshot is serialized for Blood.
  const files = new Map(), receipts = new Map()
  for (const [key, draft] of drafts)
    if (key.startsWith('compose:') && draft.attachment) files.set(key.slice(8), draft.attachment)
  for (const [id, entry] of outbox)
    if (entry.attachment) receipts.set(id, entry.attachment)
  return {
    files: [...files.keys()], media: { files, receipts },
    entries: Array.from(drafts, ([key, value]) => ({ key,
      text: typeof value === 'string' ? value : value.text ?? '', clientId: value.clientId ?? '' })),
    outbox: Array.from(outbox.values(), entry => entry.attachment ? { ...entry.command, attached: true } : entry.command),
    composed: Array.from(outbox.values()).filter(entry => entry.draftKey).map(entry => entry.command.clientId),
  }
}

export function restoreSnapshot(host, drafts, outbox) {
  try {
    const saved = JSON.parse(host.sessionStorage.getItem(storageKey))
    if (!saved) return
    // Decode v1 tuples individually so a bad field cannot hide unrelated drafts.
    const tuples = rows => Array.isArray(rows) ? rows.filter(Array.isArray) : []
    const entries = [], pending = [], composed = [], receipts = new Map()
    const valid = file => file && typeof file.name === 'string' && file.name.trim() && file.name.length <= 255 &&
      ['text/plain', 'image/jpeg'].includes(file.type) && typeof file.data === 'string' && file.data.length > 0 &&
      file.data.length <= 174764 && /^[A-Za-z0-9+/]+={0,2}$/.test(file.data) && file.data.length % 4 === 0
    const files = new Map(tuples(saved.files).filter(([room, file]) => typeof room === 'string' && room && valid(file)))
    for (const [key, text, id] of [...tuples(saved.compose), ...tuples(saved.recipients)]) {
      if (typeof key === 'string' && typeof text === 'string')
        entries.push({ key, text, clientId: typeof id === 'string' ? id : '' })
    }
    for (const [raw, clientId, typed, file] of tuples(saved.pending)) {
      // Blood keeps the first valid receipt. Never replace its bytes with a later duplicate.
      if (typeof clientId !== 'string' || receipts.has(clientId)) continue
      const { type, threadId, botId, text, runId } = raw ?? {}
      if (type === 'run.retry' && typeof runId === 'string' && file == null) {
        pending.push({ type, runId, clientId })
      } else if (type === 'message.send' && [threadId, botId, text].every(v => typeof v === 'string')) {
        if (file != null && !valid(file)) continue
        pending.push({ type, threadId, botId, text, clientId, attached: !!file })
      } else continue
      if (file != null) receipts.set(clientId, file)
      if (typed === true && !file) composed.push(clientId)
    }
    const plan = clientStep('drafts', { event: 'restore', tab: true, composed, entries, outbox: pending, files: [...files.keys()] })
    for (const { key, text, clientId } of plan.entries)
      drafts.set(key, key.startsWith('recipient:') ? text : { text, clientId })
    for (const room of plan.files) {
      const key = `compose:${room}`
      drafts.set(key, { ...drafts.get(key), attachment: files.get(room) })
    }
    for (const { command, draftKey, attached } of plan.pending ?? []) {
      outbox.set(command.clientId, { command, draftKey,
        attachment: attached ? receipts.get(command.clientId) : undefined, error: plan.error })
    }
  } catch {
    drafts.clear()
    outbox.clear()
  }
}

// Stage the enqueue before touching the live composer. Reused receipts are
// already durable, so a failed draft update must not prevent their retry.
export function saveEnqueue(current, plan, host) {
  const files = new Map(current.media?.files), receipts = new Map(current.media?.receipts)
  if (plan.transfer) {
    receipts.set(plan.send, files.get(plan.transfer))
    files.delete(plan.transfer)
  }
  const saved = saveSnapshot({
    ...current, outbox: plan.outbox,
    files: [...files.keys()], media: { files, receipts },
    entries: current.entries.filter(entry => !plan.clear.includes(entry.key)),
    composed: plan.draftKey ? [...current.composed, plan.send] : current.composed,
  }, host)
  return saved || !plan.append
}

export function saveSnapshot(current, host) {
  try {
    const plan = clientStep('drafts', { event: 'save', tab: true, ...current })
    if (plan.storage === 'write') {
      const compose = [], recipients = []
      for (const { key, text, clientId } of plan.entries) {
        if (key.startsWith('recipient:')) recipients.push([key, text])
        else compose.push([key, text, clientId || null])
      }
      const files = plan.files.map(room => [room, current.media.files.get(room)])
      const pending = (plan.pending ?? []).map(({ command, draftKey, attached }) => {
        const { clientId, ...action } = command
        const row = [action, clientId, !!draftKey]
        if (attached) {
          const file = current.media.receipts.get(clientId)
          if (!file) throw Error('Missing pending attachment')
          row.push(file)
        }
        return row
      })
      host.sessionStorage.setItem(storageKey, JSON.stringify({ compose, recipients, pending, files }))
    } else if (plan.storage === 'remove') host.sessionStorage.removeItem(storageKey)
    else return plan.storage === 'none'
    return true
  } catch {
    // setItem is atomic. Keep the last durable snapshot and the newer text in memory.
    return false
  }
}
