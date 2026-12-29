import type { ProviderInput, State } from '../contract'
import type { Args } from '../mcp/types'
import { zoomChildren } from './history'

const id = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[^:\\s]+$' }
const cursor = { type: 'string', pattern: '^(0|[1-9][0-9]{0,8}):(0|[1-9][0-9]{0,8})$' }
const tools = [
  {
    name: 'history_search', description: 'Find case-insensitive literal text in originals. Zoom a result id for full text.',
    properties: { query: { type: 'string', minLength: 1, maxLength: 256, pattern: '\\S' }, cursor }, required: ['query'],
  },
  {
    name: 'history_date', description: 'List originals on a UTC day (YYYY-MM-DD), or give only a message id for its exact UTC timestamp.',
    properties: { date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, id, cursor },
    minProperties: 1,
  },
  {
    name: 'history_zoom', description: 'Read an original message by id or expand an inclusive summary range firstRootId:lastRootId with replies.',
    properties: { id: { type: 'string', maxLength: 257, pattern: '^[^:\\s]{1,128}(:[^:\\s]{1,128})?$' }, cursor }, required: ['id'],
  },
]

export const historyTools: NonNullable<ProviderInput['tools']> = tools.map(({ name, description, ...schema }) => ({
  connectionId: 'relay:history', connection: 'History', name, readOnly: true,
  description: description + ' Repeat with the returned cursor to continue.',
  inputSchema: { type: 'object', additionalProperties: false, ...schema },
}))

type Message = State['messages'][number]

function timestamp({ createdAt }: Message) {
  return createdAt === undefined ? null : new Date(createdAt).toJSON()
}

export function retrieve(turns: State['messages'][], name: string, args: Args): string {
  const invalid = 'Invalid history arguments.'
  const unavailable = 'History unavailable.'
  const tool = tools.find(t => t.name === name)
  if (!tool || !args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(key => !Object.hasOwn(tool.properties, key))) return invalid
  const { query, date, id, cursor: page } = args
  if ('cursor' in args && (typeof page !== 'string' || !new RegExp(cursor.pattern).test(page))) return invalid
  const [start, offset] = typeof page === 'string' ? page.split(':').map(Number) : [0, 0]
  let messages: Message[]
  let search: RegExp | undefined
  if (name === 'history_zoom' || 'id' in args) {
    if (typeof id !== 'string' || !/^[^:\s]{1,128}(:[^:\s]{1,128})?$/u.test(id)) return invalid
    const [first, last] = id.split(':')
    if (name === 'history_date' && (last || 'date' in args || 'cursor' in args)) return invalid
    if (last) {
      const begin = turns.findIndex(turn => turn[0]?.id === first)
      const end = turns.findIndex(turn => turn[0]?.id === last)
      if (begin < 0 || end < begin) return unavailable
      const range = turns.slice(begin, end + 1)
      if (range.length > 4) return page ? invalid : zoomChildren(range)
      messages = range.flat()
    } else {
      const message = turns.flat().find(m => m.id === first)
      if (!message) return unavailable
      if (name === 'history_date') return timestamp(message) ?? unavailable
      messages = [message]
    }
  } else if (name === 'history_date') {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        new Date(date).toJSON()?.slice(0, 10) !== date) return invalid
    messages = turns.flat().filter(m => timestamp(m)?.startsWith(date))
  } else {
    if (typeof query !== 'string' || query.length > 512 || !query.trim() || [...query].length > 256) return invalid
    const literal = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu')
    search = literal
    messages = turns.flat().filter(m => literal.test(m.text))
  }

  if (page && (start >= messages.length || (offset && (name !== 'history_zoom' || offset >= messages[start].text.length)))) return invalid
  const results = []
  const encoder = new TextEncoder()
  const zoom = name === 'history_zoom'
  let remaining = 8100
  let i = start
  let position = offset
  while (i < messages.length && results.length < 12) {
    const message = messages[i]
    const { text, author, id } = message
    let from = zoom ? position : Math.max(0, (search?.exec(text)?.index ?? 0) - 120)
    if (from && /[\uDC00-\uDFFF]/.test(text[from]) && /[\uD800-\uDBFF]/.test(text[from - 1])) {
      if (zoom) return invalid
      from--
    }
    let end = Math.min(text.length, from + (zoom ? 1000 : 640))
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--
    const row = { id, role: author === 'user' ? 'user' : 'assistant', date: timestamp(message),
      offset: from, text: text.slice(from, end) }
    remaining -= encoder.encode(JSON.stringify(row)).length + 1
    if (remaining < 0) break
    results.push(row)
    if (zoom && end < text.length) position = end
    else {
      i++
      position = 0
    }
  }
  return JSON.stringify({ messages: results, cursor: i < messages.length ? `${i}:${position}` : undefined })
}
