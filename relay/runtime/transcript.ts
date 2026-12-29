import type { State } from '../contract'

type Stored = Omit<State, 'messages' | 'runs'> & { messageCount: number; runCount: number }

// Workspace mutates runs in place. Keep their pre-edit values only for the
// lifetime of this read/modify/write, never in the owner view or state row.
const snapshots = new WeakMap<State, { messageCount: number; runs: string[] }>()

export function loadState(kv: SyncKvStorage): State | undefined {
  const stored = kv.get<State | Stored>('state')
  if (!stored || 'messages' in stored) return stored

  // Use two scans rather than a separate SQLite lookup for every record.
  // Positions, not UUIDs, completion times or lexicographic key order, define
  // transcript order (message:10 sorts before message:2).
  const { messageCount, runCount, ...records } = stored
  const messages: State['messages'] = new Array(messageCount)
  const runs: State['runs'] = new Array(runCount)
  for (const [key, message] of kv.list<State['messages'][number]>({ prefix: 'message:' })) messages[Number(key.slice(8))] = message
  for (const [key, run] of kv.list<State['runs'][number]>({ prefix: 'run:' })) runs[Number(key.slice(4))] = run
  const state = { ...records, messages, runs }
  snapshots.set(state, { messageCount, runs: runs.map(run => JSON.stringify(run)) })
  return state
}

export function saveState(kv: SyncKvStorage, state: State): void {
  const { messages, runs, ...records } = state
  // New and legacy inline states have no snapshot: copy all rows on first save.
  const before = snapshots.get(state)
  for (let i = before?.messageCount ?? 0; i < messages.length; i++) kv.put(`message:${i}`, messages[i])
  const values = runs.map((run, i) => {
    const value = JSON.stringify(run)
    if (value !== before?.runs[i]) kv.put(`run:${i}`, run)
    return value
  })
  kv.put('state', { ...records, messageCount: messages.length, runCount: runs.length } satisfies Stored)
  snapshots.set(state, { messageCount: messages.length, runs: values })
}
