// Synthetic HTTP peers only. Relay still builds the requests, parses the streams,
// checks grants and resumes the model from its persisted continuation.
export const accounts = ['zen', 'anthropic', 'chatgpt']
export const models = ['zen:glm-5.3', 'anthropic:claude-sonnet-5-5', 'gpt-6.3-astra']
export const endpoints = ['https://opencode.ai/inference/openai/v1/chat/completions', 'https://api.anthropic.com/v1/messages', 'https://api.openai.com/v1/responses']

// Miniflare may coalesce chunks across its HTTP bridge. Split inside the Worker
// so the real SSE reader sees the scheduled byte boundaries on every replay.
export function installStreamSplits(seed) {
  const outbound = globalThis.fetch.bind(globalThis)
  globalThis.fetch = async (...args) => {
    const response = await outbound(...args)
    if (!response.headers.has('x-sim-split')) return response
    const split = Number(response.headers.get('x-sim-split'))
    const bytes = new Uint8Array(await response.arrayBuffer())
    return new Response(new ReadableStream({ start(controller) {
      for (let i = 0; i < bytes.length;) {
        const size = [bytes.length, 1, 1 + ((seed + i) % 17), bytes[i] === 13 ? 1 : Math.max(1, bytes.indexOf(13, i) - i)][split]
        controller.enqueue(bytes.subarray(i, i + size))
        i += size
      }
      controller.close()
    } }), response)
  }
}

export function frames(provider, id, name, args, text) {
  if (provider === 0) {
    const choice = (delta, finish_reason) => ({ choices: [{ delta, finish_reason }] })
    return name ? [choice({ tool_calls: [{ index: 0, id, function: { name, arguments: args.slice(0, 4) } }] }),
      choice({ tool_calls: [{ index: 0, function: { arguments: args.slice(4) } }] }), choice({}, 'tool_calls')]
      : [choice({ content: text }), choice({}, 'stop')]
  }
  if (provider === 1) return [
    { type: 'message_start' },
    { type: 'content_block_start', index: 0, content_block: name ? { type: 'tool_use', id, name, input: {} } : { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: name ? { type: 'input_json_delta', partial_json: args } : { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: name ? 'tool_use' : 'end_turn' } },
    { type: 'message_stop' },
  ]
  return [name ? { type: 'response.function_call_arguments.delta', delta: args } : { type: 'response.output_text.delta', delta: text },
    { type: 'response.completed', response: { output: name ? [{ type: 'function_call', namespace: 'relay', call_id: id, name, arguments: args }] : [] } }]
}

const url = 'https://notes.test/mcp'
const note = { name: 'post_note', description: 'Post a note', annotations: { readOnlyHint: false },
  inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } }

export function syntheticUpstream(account = 'chatgpt') {
  const provider = accounts.indexOf(account)
  if (provider < 0) throw new Error('Unknown simulation account')
  const model = models[provider]
  const key = `fake-${account}`
  const calls = []
  const server = { type: 'connect', name: 'Notes', target: { type: 'http', url, auth: { type: 'bearer', token: 'fake-notes' } } }
  const env = account === 'chatgpt' ? { CREDENTIALS: { getByName: () => ({ accessToken: async () => key }) } } : {}

  async function fetch(input, init) {
    const req = new Request(input, init)
    req.signal.throwIfAborted()
    if (req.method !== 'POST' || ![url, endpoints[provider]].includes(req.url)) throw new Error('Unexpected outbound request')
    const body = await req.json()
    if (req.url === url) {
      const { method, id, params } = body
      if (req.headers.get('authorization') !== 'Bearer fake-notes') return new Response(null, { status: 401 })
      calls.push(method)
      const reply = result => Response.json({ jsonrpc: '2.0', id, result })
      if (method === 'initialize') return reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} },
        serverInfo: { name: 'Notes', version: '1' } })
      if (method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (method === 'tools/list') return reply({ tools: [note] })
      if (method === 'tools/call' && params.name === note.name && JSON.stringify(params.arguments) === '{"text":"Trip"}') {
        return reply({ content: [{ type: 'text', text: 'Posted Trip.' }] })
      }
      throw new Error('Unexpected MCP request')
    }

    calls.push('model')
    const authorized = account === 'anthropic' ? req.headers.get('x-api-key') === key : req.headers.get('authorization') === `Bearer ${key}`
    if (!authorized) return new Response(null, { status: 401 })
    if (body.model !== model.split(':').at(-1) || !body.stream) throw new Error('Unexpected model request')
    const last = (body.input ?? body.messages).at(-1)
    const result = last.type === 'function_call_output' ? last.output : last.role === 'tool' ? last.content
      : last.content?.[0]?.type === 'tool_result' ? last.content[0].content : undefined
    const tools = account === 'chatgpt' ? body.tools?.[0].tools : body.tools
    const alias = tools?.map(t => t.function ?? t).find(t => t.description.startsWith('Notes / post_note:'))?.name
    const events = frames(provider, 'post', result === undefined && alias, '{"text":"Trip"}', result ?? 'Tool unavailable.')
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } })
  }
  return { model, key, env, server, calls, fetch }
}
