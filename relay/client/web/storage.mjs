import { chatAction, clientStep } from './view.mjs'

export const storageKey = 'relay.chat.v1'

export function snapshot(drafts, outbox) {
  return {
    entries: Array.from(drafts, ([key, value]) => ({ key,
      text: typeof value === 'string' ? value : value.text ?? '', clientId: value.clientId ?? '' })),
    outbox: Array.from(outbox.values(), entry => entry.command),
    composed: Array.from(outbox.values()).filter(entry => entry.draftKey).map(entry => entry.command.clientId),
  }
}

export function restoreSnapshot(host, drafts, outbox) {
  try {
    const saved = JSON.parse(host.sessionStorage.getItem(storageKey))
    if (!saved) return
    // Decode v1 tuples individually so a bad field cannot hide unrelated drafts.
    const tuples = rows => Array.isArray(rows) ? rows.filter(Array.isArray) : []
    const entries = [], pending = [], composed = []
    for (const [key, text, id] of [...tuples(saved.compose), ...tuples(saved.recipients)]) {
      if (typeof key === 'string' && typeof text === 'string')
        entries.push({ key, text, clientId: typeof id === 'string' ? id : '' })
    }
    for (const [raw, clientId, typed] of tuples(saved.pending)) {
      const action = chatAction(raw ?? {})
      if (!action || typeof clientId !== 'string') continue
      pending.push({ ...action, clientId })
      if (typed) composed.push(clientId)
    }
    const plan = clientStep('drafts', { event: 'restore', composed, entries, outbox: pending })
    for (const { key, text, clientId } of plan.entries)
      drafts.set(key, key.startsWith('recipient:') ? text : { text, clientId })
    for (const item of plan.outbox) {
      const action = chatAction(item)
      const draftKey = composed.includes(item.clientId) && action.threadId ? `compose:${action.threadId}` : undefined
      outbox.set(item.clientId, { action, command: { ...action, clientId: item.clientId }, draftKey, error: plan.error })
    }
  } catch {
    drafts.clear()
    outbox.clear()
  }
}

// Stage the enqueue before touching the live composer. Reused receipts are
// already durable, so a failed draft update must not prevent their retry.
export function saveEnqueue(current, plan, host) {
  const saved = saveSnapshot({
    ...current, outbox: plan.outbox,
    entries: current.entries.filter(entry => !plan.clear.includes(entry.key)),
    composed: plan.clear.length ? [...current.composed, plan.send] : current.composed,
  }, host)
  return saved || !plan.append
}

export function saveSnapshot(current, host) {
  try {
    const plan = clientStep('drafts', { event: 'save', ...current })
    if (plan.storage === 'write') {
      const compose = [], recipients = []
      for (const { key, text, clientId } of plan.entries) {
        if (key.startsWith('recipient:')) recipients.push([key, text])
        else compose.push([key, text, clientId || null])
      }
      const pending = plan.outbox.map(item => [chatAction(item), item.clientId, current.composed.includes(item.clientId)])
      host.sessionStorage.setItem(storageKey, JSON.stringify({ compose, recipients, pending }))
    } else if (plan.storage === 'remove') host.sessionStorage.removeItem(storageKey)
    else return plan.storage === 'none'
    return true
  } catch {
    // setItem is atomic. Keep the last durable snapshot and the newer text in memory.
    return false
  }
}
