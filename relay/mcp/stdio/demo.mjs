// Offline MCP server for testing the same stdio path used by installed servers.
import { createInterface } from 'node:readline'

let initialized = false
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line)
  const reply = result => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
  if (method === 'initialize') {
    reply({ protocolVersion: params.protocolVersion, serverInfo: { name: 'demo', version: '1.0.0' }, capabilities: { tools: {} } })
  } else if (method === 'notifications/initialized') {
    initialized = true
  } else if (initialized && method === 'tools/list') {
    reply({ tools: [{ name: 'echo', description: 'Repeat the supplied text.', annotations: { readOnlyHint: true },
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] })
  } else if (initialized && method === 'tools/call' && params.name === 'echo' && typeof params.arguments.text === 'string') {
    reply({ content: [{ type: 'text', text: params.arguments.text }] })
  } else if (id !== undefined) {
    console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid request' } }))
  }
}
