import type { Args } from '../types'
import { object } from './protocol'

// Only public DNS names over TLS. Workers' outbound fetch enforces network isolation.
export function endpoint(value: unknown) {
  const url = typeof value === 'string' ? URL.parse(value) : null
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.href.includes('#') ||
      !url.hostname.includes('.') || /(?:^|\.)(?:localhost|local|internal|\d+)\.?$/i.test(url.hostname) ||
      url.searchParams.has('access_token')) throw new Error('Invalid MCP endpoint')
  return url
}

export async function send(url: URL, options: RequestInit) {
  try {
    return await fetch(url, { ...options, redirect: 'manual', signal: AbortSignal.timeout(15000) })
  } catch {
    throw new Error('MCP network request failed')
  }
}

// Bound both JSON and SSE before decoding. Do not put remote text in errors.
export async function read(response: Response, id?: number): Promise<Args> {
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  const sse = mime === 'text/event-stream' && id !== undefined
  if (!response.body || (!sse && mime !== 'application/json')) throw new Error('Invalid MCP content type')
  const decoder = new TextDecoder()
  let buffer = '', size = 0
  try {
    for await (const chunk of response.body) {
      size += chunk.byteLength
      if (size > 2 * 1024 * 1024) break
      buffer += decoder.decode(chunk, { stream: true })
      if (!sse) continue
      const frames = buffer.split(/\r\n\r\n|\n\n|\r\r/)
      buffer = frames.pop()!
      for (const frame of frames) {
        const data = frame.split(/\r\n|\n|\r/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
        if (!data) continue
        const message = JSON.parse(data)
        if (object(message) && message.id === id && !('method' in message)) return message
      }
    }
    if (!sse && size <= 2 * 1024 * 1024) {
      const message = JSON.parse(buffer + decoder.decode())
      if (object(message)) return message
    }
  } catch { /* Parse and network errors can contain remote data. */ }
  throw new Error('Invalid or incomplete MCP response')
}

export const accept = 'application/json, text/event-stream'
