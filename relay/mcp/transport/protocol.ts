import type { Args, Tool } from '../types'

export function object(value: unknown): value is Args {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export const initialize = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'Relay', version: '1.0.0' } },
}

export function version(result: Args): string {
  const value = result.protocolVersion
  if (typeof value !== 'string' || !['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'].includes(value)) {
    throw new Error('Unsupported MCP protocol version')
  }
  return value
}

export async function listTools(request: (method: string, params: Args) => Promise<Args>): Promise<Tool[]> {
  const tools: Tool[] = []
  const names = new Set<string>()
  const cursors = new Set<string>()
  let params: Args = {}
  while (true) {
    const { tools: page, nextCursor } = await request('tools/list', params)
    if (!Array.isArray(page)) throw new Error('Invalid MCP tools list')
    for (const item of page) {
      if (!object(item) || typeof item.name !== 'string' || !item.name.trim() || names.has(item.name) ||
          !object(item.inputSchema) || item.inputSchema.type !== 'object' ||
          (item.inputSchema.properties !== undefined && !object(item.inputSchema.properties)) ||
          (item.inputSchema.required !== undefined && (!Array.isArray(item.inputSchema.required) ||
            !item.inputSchema.required.every(key => typeof key === 'string')))) throw new Error('Invalid MCP tool definition')
      names.add(item.name)
      tools.push({ name: item.name, description: typeof item.description === 'string' ? item.description : '',
        inputSchema: item.inputSchema, readOnly: object(item.annotations) && item.annotations.readOnlyHint === true })
    }
    if (nextCursor === undefined) return tools
    if (typeof nextCursor !== 'string' || !nextCursor || cursors.has(nextCursor) || cursors.size >= 39) {
      throw new Error('Invalid or excessive MCP pagination')
    }
    cursors.add(nextCursor)
    params = { cursor: nextCursor }
  }
}

export function callResult(result: Args): string {
  if (result.isError) throw new Error('MCP tool reported failure')
  if (object(result.structuredContent)) return JSON.stringify(result.structuredContent)
  if (!Array.isArray(result.content)) throw new Error('Invalid MCP tool result')
  return result.content.map(item => {
    if (!object(item) || typeof item.type !== 'string') throw new Error('Invalid MCP content')
    if (item.type !== 'text') return `[${item.type}]`
    if (typeof item.text !== 'string') throw new Error('Invalid MCP text')
    return item.text
  }).join('\n')
}
