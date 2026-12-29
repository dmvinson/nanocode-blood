import type { AppCommand, Launcher, Plugin, State } from '../contract.ts'
import { historyFor, visibleTurns } from '../runtime/history.ts'
import module from './dist/plugins.wasm'

// Presentation only. The installed Blood view owns routes, live values and actions.
export const launcher: Launcher = { version: 1, tiles: [
  { target: 'connections', title: 'Connections' },
  { target: 'memory', title: 'Saved facts' },
  { target: 'approvals', title: 'Approvals' },
] }

export const demoLauncher: Launcher = { version: 1, tiles: [
  { target: 'trip', title: 'Trip planner' },
  { target: 'pack', title: 'Pack list' },
  { target: 'expenses', title: 'Expenses' },
  { target: 'notes', title: 'Field notes' },
] }

export const plugins: Plugin[] = [
  { id: 'executor', version: '1.0.0', access: ['things.tasks.read'], commands: ['executor.read'], events: ['message.created'] },
  { id: 'messages', version: '1.0.0', access: ['threads', 'bots'], commands: ['bot.create', 'bot.update', 'group.create', 'message.send', 'run.cancel', 'run.reassign', 'run.retry'], events: ['message.created'] },
  { id: 'pack', version: '1.0.0', access: ['pack'], commands: ['pack.create', 'pack.add', 'pack.remove', 'pack.toggle'], events: ['pack.changed'] },
  { id: 'trip', version: '1.0.0', access: ['camps', 'expenses', 'notes'], commands: ['trip.select'], events: ['trip.selected'] },
  { id: 'expenses', version: '1.0.0', access: ['expenses'], commands: ['expense.add', 'expense.remove'], events: ['expenses.changed'] },
  { id: 'notes', version: '1.0.0', access: ['notes'], commands: ['note.edit'], events: ['note.changed'] },
  { id: 'memory', version: '1.0.0', access: ['memories'], commands: ['memory.add', 'memory.share', 'memory.revoke'], events: ['memory.changed'] },
  { id: 'approvals', version: '1.0.0', access: ['notes', 'approvals'], commands: ['send.propose', 'approval.decide', 'send.simulate'], events: ['approval.changed'] },
]

type Records = Omit<State, 'revision' | 'messages' | 'runs'>
type Recall = { type: 'recall'; name: string; botId: string }
type Recalled = { text: string; grantId?: string }
const CREATES_IDS = new Set(['pack.add', 'pack.create', 'expense.add'])

function dispatch(state: State, command: AppCommand | Recall): Records | Recalled[] {
  const { revision, messages, runs, ...records } = state
  // Match provider String.trim() before Blood validates byte lengths and merges labels.
  if (command.type === 'pack.add') command = { ...command, label: command.label.trim() }
  if (command.type === 'pack.create' && command.items !== undefined) {
    if (!Array.isArray(command.items)) throw new Error('Invalid packing list')
    command = { ...command, items: command.items.map(item => item.trim()) }
    // Older saved lists may still have Unicode whitespace around labels.
    records.pack = records.pack.map(item => ({ ...item, label: item.label.trim() }))
  }
  const { type, ...args } = command
  const input = new TextEncoder().encode(JSON.stringify({ records, command: {
    name: '', botIds: [], itemId: '', campId: '', text: '', botId: '', memoryId: '',
    approvalId: '', label: '', cost: 0, expenseId: '', ...args, kind: type,
    uid: CREATES_IDS.has(type) ? crypto.randomUUID() : '',
  } }))
  // A fresh instance owns all scratch memory for this synchronous call.
  const wasm = new WebAssembly.Instance(module).exports as {
    memory: WebAssembly.Memory
    blood_alloc(size: number, align: number): number
    relay_dispatch(ptr: number, length: number, out: number, capacity: number): number
  }
  const ptr = wasm.blood_alloc(input.length, 16)
  // A tailored list expands up to 100 labels into records with IDs and check states.
  const capacity = input.length * 2 + (type === 'pack.create' ? 10240 : 2048)
  const out = wasm.blood_alloc(capacity, 16)
  new Uint8Array(wasm.memory.buffer, ptr, input.length).set(input)
  const length = wasm.relay_dispatch(ptr, input.length, out, capacity)
  if (length <= 0) throw new Error('Invalid plugin input or output')
  const result = JSON.parse(new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, out, length)))
  if (typeof result === 'string') throw new Error(result)
  return result
}

export function applyCommand(state: State, command: AppCommand): void {
  if (command.type === 'note.edit' && typeof command.text !== 'string') throw new Error('Missing note')
  if (command.type === 'bot.update' && (typeof command.instructions !== 'string' || typeof command.model !== 'string')) throw new Error('Missing bot settings')
  const result = dispatch(state, command)
  if (Array.isArray(result)) throw new Error('Unknown command')
  Object.assign(state, result)
}

export function botContext(state: State, threadId: string, botId: string) {
  const member = state.threads.some(t => t.id === threadId && t.botIds.includes(botId))
  const facts = member ? dispatch(state, { type: 'recall', name: threadId, botId }) : []
  if (!Array.isArray(facts)) throw new Error('Invalid memory result')
  const grants = new Set(facts.flatMap(f => f.grantId ? [f.grantId] : []))
  // A reply may paraphrase any supplied fact. Require every grant at read time.
  const canRead = (message: State['messages'][number]) => member && message.threadId === threadId &&
    (!message.memoryIds || message.memoryIds.every(id => grants.has(id)))
  return { member, memories: facts.map(f => f.text), grants, canRead }
}

export function contextFor(state: State, threadId: string, botId: string): string[] {
  return botContext(state, threadId, botId).memories
}

export function searchFor(state: State, threadId: string, botId: string, query: string): string[] {
  const { memories: lines, canRead } = botContext(state, threadId, botId)
  for (const message of state.messages) {
    if (canRead(message)) lines.push(message.text)
  }
  const needle = query.trim().toLowerCase()
  return lines.filter(line => line.toLowerCase().includes(needle))
}

export function summaryFor(state: State, threadId: string, botId: string): string {
  const { memories, canRead } = botContext(state, threadId, botId)
  const history = historyFor(state, visibleTurns(state, canRead))
  return [...memories, ...history.map(m => m.text)].join('\n')
}

export function initialState(fixtures: boolean): State {
  const bots = [{ id: 'scout', name: 'Scout' }, { id: 'writer', name: 'Writer' }]
  const state: State = {
    revision: 0, bots, messages: [], runs: [], pack: [], approvals: [],
    threads: bots.map(bot => ({ ...bot, botIds: [bot.id] })),
    camps: [], campId: '', note: '', expenses: [], memories: [],
  }
  if (!fixtures) return state

  state.threads.push({ id: 'big-sur', name: 'Big Sur', botIds: ['scout', 'writer'] })
  state.camps = [
    { id: 'pfeiffer', name: 'Pfeiffer Big Sur', cost: 90 },
    { id: 'kirk', name: 'Kirk Creek', cost: 70 },
    { id: 'fernwood', name: 'Fernwood', cost: 150 },
  ]
  state.expenses = [
    { id: 'camp', label: '', cost: 0 }, { id: 'food', label: 'Groceries', cost: 60 },
    { id: 'gas', label: 'Gas', cost: 40 },
  ]
  state.memories = [
    { id: 'shortlist', botId: 'scout', text: `Big Sur shortlist: ${state.camps.map(c => c.name).join(', ')}.`, sharedWith: [] },
    { id: 'budget', botId: 'scout', text: 'My private trip budget is $275.', sharedWith: [] },
  ]
  applyCommand(state, { type: 'trip.select', campId: 'pfeiffer' })
  return state
}
