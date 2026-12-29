import type { Args, Target, Transport } from '../types'
import { accept, endpoint, read, send } from './http'
import { begin, complete, credentials } from './oauth'
import { callResult, initialize, listTools, object, version } from './protocol'

type RequestTool = (method: string, params: Args) => Promise<Args>
const reserved = /^(?:host|connection|transfer-encoding|cookie|origin|referer|forwarded|upgrade|te|trailer|expect|x-forwarded-.*|cf-(?!access-client-(?:id|secret)$).*|sec-.*|proxy-.*|content-.*|mcp-.*)$/i

// One session per operation. Never replay a tool call after a lost response.
async function session<T>(target: Target, run: (request: RequestTool) => Promise<T>): Promise<T> {
  if (target.type !== 'http') throw new Error('Expected HTTP connection')
  const url = endpoint(target.url)
  const headers = new Headers({ accept, 'content-type': 'application/json' })
  const secrets: string[] = []
  const auth = target.auth
  if (auth.type === 'oauth' || auth.type === 'bearer') {
    const grant = auth.type === 'oauth' ? await credentials(auth, url) : null
    const token = auth.type === 'bearer' ? auth.token : grant?.access
    if (!token || !/^[!-~]+$/.test(token)) throw new Error('Invalid MCP bearer token')
    headers.set('authorization', `Bearer ${token}`)
    secrets.push(token)
    if (grant?.refresh) secrets.push(grant.refresh)
  } else if (auth.type === 'headers') {
    for (const [name, value] of Object.entries(auth.headers)) {
      if (!/^[a-z0-9_-]+$/i.test(name) || reserved.test(name) ||
          headers.has(name) || typeof value !== 'string' || !/^[ -~]+$/.test(value) || !value.trim()) {
        throw new Error('Invalid MCP custom header')
      }
      headers.set(name, value)
      secrets.push(value.trim())
      if (/^authorization$/i.test(name)) secrets.push(value.trim().replace(/^\S+\s+/, ''))
    }
  } else if (auth.type !== 'none') throw new Error('Invalid MCP authentication')

  let id = 0
  async function request(method: string, params: Args): Promise<Args> {
    const notification = method === 'notifications/initialized'
    const response = await send(url, { method: 'POST', headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: notification ? undefined : ++id, method, params }),
    })
    if (!response.ok) throw new Error(`MCP HTTP ${response.status}`)
    if (notification) {
      await response.body?.cancel()
      return {}
    }
    const message = await read(response, id)
    if (message.jsonrpc !== '2.0' || message.id !== id || 'method' in message || 'error' in message || !object(message.result)) {
      throw new Error('MCP request failed')
    }
    if (method === 'initialize') {
      const sessionId = response.headers.get('mcp-session-id')
      if (sessionId !== null) {
        if (!/^[!-~]+$/.test(sessionId)) throw new Error('Invalid MCP session')
        headers.set('mcp-session-id', sessionId)
        secrets.push(sessionId)
      }
    }
    return message.result
  }

  try {
    const info = await request(initialize.method, initialize.params)
    const protocol = version(info)
    if (protocol === '2024-11-05') throw new Error('Streamable HTTP required')
    headers.set('mcp-protocol-version', protocol)
    await request('notifications/initialized', {})
    if (!object(info.capabilities) || !object(info.capabilities.tools)) throw new Error('Server does not support MCP tools')
    const result = await run(request)
    // Reject echoes rather than modifying a tool name, schema, or result in place.
    const output = typeof result === 'string' ? result : JSON.stringify(result)
    if (secrets.some(secret => output.includes(secret) || output.includes(JSON.stringify(secret).slice(1, -1)))) {
      throw new Error('MCP server returned private credentials')
    }
    return result
  } finally {
    if (headers.has('mcp-session-id')) {
      // An unsupported DELETE must not change the outcome of a completed tool call.
      await send(url, { method: 'DELETE', headers }).then(response => response.body?.cancel()).catch(() => {})
    }
  }
}

export const httpTransport: Transport = {
  begin, complete,
  list: target => session(target, listTools),
  call: (target, tool, args, beforeDispatch) => session(target, async request => {
    beforeDispatch()
    return callResult(await request('tools/call', { name: tool, arguments: args }))
  }),
}
